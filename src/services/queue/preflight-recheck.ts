// Automatic release pre-flight re-check (to-do `preflight-auto-recheck`). No Hono imports.
//
// Re-checks every QUEUED job (debounced) whenever an input of the release pre-flight changes:
//   - plate type on the bed (manual or camera-detected)
//   - AMS and external-spool trays (present, material, colour, filament id)
//   - installed nozzle diameter
//   - printer model (`get_version` `ota.product`)
//   - printer coming into sight (first fresh report after a bridge start, reconnect, or after a stale report gap)
//   - what is left on the spools in the slots as the copy of the app's spools says (a booking, a weighing, an
//     assignment: `spoolChanges`), for the low-filament warning
// Also checks newly queued `pending` jobs while the printer is in sight so a person never has to tap
// "run pre-flight again" after an admin upload or requeue.
//
// Only runs while the printer is in sight (`queue.printerView()?.connected === true` and `reportIsFresh`), so a
// printer that is switched off or silently unreachable never revokes existing releases. It also waits until the
// printer's model is known (the answer to `get_version`), since without it every job is blocked and every released
// job would go back on hold. It waits, too, while the inputs are in flux (`inFlux`: an AMS slot being read, or a
// slot command of the control under way – during a read the AMS reports the slot without its filament for about
// 20 s, which would take a release back for nothing); the next report after that decides. Existing queue rules
// (`setPreflight`) apply unchanged: a blocked job or a released job whose filament mapping shifted goes back on hold,
// a released one with its hold reason (`preflight_blocked`, `mapping_changed`); a passing check never releases a job
// by itself.

import { nodeTimers, type Timers } from '../../adapters/printer/connection.ts';
import type { Logger } from '../../lib/log.ts';
import type { PrinterSnapshot } from '../../shared/printer.ts';
import { preflightInputFingerprint, preflightKnowsPrinterModel } from '../preflight/index.ts';
import { REPORT_STALE_MS, reportIsFresh } from '../printer/control.ts';
import type { PrinterService } from '../printer/snapshot.ts';
import type { PrinterStateStore } from '../printer/state.ts';
import { releasePreflightCheck } from './intake.ts';
import type { QueueService } from './service.ts';

/** How long the re-checker waits after an input change so bursts (e.g. `pushall` + `get_version`) coalesce. */
export const RECHECK_DEBOUNCE_MS = 500;

export type PreflightRecheckerOptions = {
  queue: QueueService;
  /** The live printer snapshot (includes `plate` from the queue). */
  printer: PrinterService;
  /** Optional state store, subscribed so non-status messages like `get_version` (printer model) trigger promptly. */
  store?: Pick<PrinterStateStore, 'subscribe'> | null;
  /**
   * Optional: tells of a change of the slot assignment or the spool copy (`printer.spools()`), which no printer
   * report brings.
   */
  spoolChanges?: ((listener: () => void) => () => void) | null;
  log: Logger;
  timers?: Timers;
  /** Wall clock in milliseconds, compared with `connection.last_report_at` via `reportIsFresh`. */
  nowMs?: () => number;
  debounceMs?: number;
  /**
   * The inputs are in flux for a while (an AMS slot being read, a slot write or re-read of the control): no check
   * is run or scheduled until it is over.
   */
  inFlux?: () => boolean;
};

export type PreflightRechecker = {
  /** Inspects the current printer and queue state and schedules a re-check if warranted. */
  poke(): void;
  /** Resolves once no debounced re-check is waiting. */
  settled(): Promise<void>;
  /** Unsubscribes and cancels any pending timer. */
  close(): void;
};

type RecheckMode = 'all' | 'pending';

export function createPreflightRechecker({
  queue,
  printer,
  store = null,
  spoolChanges = null,
  log,
  timers = nodeTimers,
  nowMs = () => Date.now(),
  debounceMs = RECHECK_DEBOUNCE_MS,
  inFlux = () => false,
}: PreflightRecheckerOptions): PreflightRechecker {
  let closed = false;
  let rechecking = false;
  let dirty = false;
  let failing = false;
  let waitingForModel = false;
  let timer: unknown = null;
  let pendingMode: RecheckMode | null = null;
  let scheduledFingerprint: string | null = null;
  /** Fingerprint of the last completed check while continuously in sight; `null` until checked or after leaving sight. */
  let lastCheckedFingerprint: string | null = null;
  /** Tracks continuous sight across reports so a silent gap longer than `REPORT_STALE_MS` counts as back in sight. */
  let lastSeenConnection: { since: string | null; reportMs: number } | null = null;
  let waiters: (() => void)[] = [];

  const flushWaiters = () => {
    const ready = waiters;
    waiters = [];
    for (const resolve of ready) resolve();
  };

  function clearPending(): void {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    pendingMode = null;
    scheduledFingerprint = null;
  }

  function isInSight(snapshot: PrinterSnapshot): boolean {
    return queue.printerView()?.connected === true && reportIsFresh(snapshot.connection, nowMs());
  }

  /** In sight with a known printer model; otherwise forgets the tracked state, as after leaving sight. */
  function isReady(snapshot: PrinterSnapshot): boolean {
    const inSight = isInSight(snapshot);
    if (inSight && preflightKnowsPrinterModel(snapshot)) {
      waitingForModel = false;
      return true;
    }
    if (inSight && !waitingForModel) log.info('Automatic pre-flight re-check waits for the printer model');
    waitingForModel = inSight;
    lastCheckedFingerprint = null;
    lastSeenConnection = null;
    return false;
  }

  function hasPendingQueuedJob(): boolean {
    return queue.openJobs().some((job) => job.status === 'QUEUED' && job.preflight === 'pending');
  }

  function schedule(mode: RecheckMode, fingerprint: string): void {
    // Keep an existing timer running when the same mode and fingerprint are already scheduled (1 s status reports
    // without input changes never push the timer back); reset when inputs changed to coalesce bursts.
    if (timer !== null) {
      if (pendingMode === 'all' && mode === 'pending') return;
      if (pendingMode === mode && scheduledFingerprint === fingerprint) return;
      timers.clearTimeout(timer);
    }
    pendingMode = mode;
    scheduledFingerprint = fingerprint;
    timer = timers.setTimeout(() => {
      const runMode = pendingMode ?? mode;
      timer = null;
      pendingMode = null;
      scheduledFingerprint = null;
      execute(runMode);
      if (timer === null) flushWaiters();
    }, debounceMs);
  }

  function execute(mode: RecheckMode): void {
    if (closed) return;
    let snapshot: PrinterSnapshot;
    try {
      snapshot = printer.snapshot();
    } catch (error) {
      if (!failing)
        log.error('Automatic pre-flight re-check could not read printer snapshot', { err: error });
      failing = true;
      return;
    }
    if (!isReady(snapshot)) return;
    // Began meanwhile: the next report after it schedules again.
    if (inFlux()) return;

    const fingerprint = preflightInputFingerprint(snapshot, printer.spoolIds(), printer.spools());
    // A `pending` run checks only some jobs: inputs that changed since it was scheduled need every job checked.
    const runMode = fingerprint === lastCheckedFingerprint ? mode : 'all';
    const reportMs = Date.parse(snapshot.connection.last_report_at ?? '');
    lastSeenConnection = { since: snapshot.connection.since, reportMs };

    rechecking = true;
    try {
      const before = new Map(
        queue
          .openJobs()
          .filter((job) => job.status === 'QUEUED')
          .map((job) => [job.id, { preflight: job.preflight, onHold: job.onHold }]),
      );
      const check = releasePreflightCheck(printer);
      const checked = queue.recheckQueued(check, { onlyPending: runMode === 'pending' });
      lastCheckedFingerprint = fingerprint;
      failing = false;

      if (checked.length > 0) {
        const changed = checked.filter((job) => {
          const prev = before.get(job.id);
          return !prev || prev.preflight !== job.preflight || prev.onHold !== job.onHold;
        });
        const putOnHold = changed.filter((job) => before.get(job.id)?.onHold === false && job.onHold).length;
        if (changed.length > 0) {
          log.info('Re-checked pre-flight of queued jobs', {
            checked: checked.length,
            changed: changed.length,
            put_on_hold: putOnHold,
          });
        } else {
          log.debug('Re-checked pre-flight of queued jobs', { checked: checked.length, changed: 0 });
        }
      }
    } catch (error) {
      if (!failing) log.error('Automatic pre-flight re-check failed', { err: error });
      failing = true;
    } finally {
      rechecking = false;
      if (dirty && !closed) {
        dirty = false;
        inspect();
      }
    }
  }

  function inspect(): void {
    if (closed) return;
    if (rechecking) {
      dirty = true;
      return;
    }
    try {
      const snapshot = printer.snapshot();
      if (!isReady(snapshot)) {
        if (timer !== null) {
          clearPending();
          flushWaiters();
        }
        return;
      }

      const reportMs = Date.parse(snapshot.connection.last_report_at ?? '');
      if (lastSeenConnection !== null) {
        const reconnected = snapshot.connection.since !== lastSeenConnection.since;
        const silentGap =
          Number.isFinite(reportMs) && reportMs - lastSeenConnection.reportMs > REPORT_STALE_MS;
        if (reconnected || silentGap) lastCheckedFingerprint = null;
      }
      lastSeenConnection = { since: snapshot.connection.since, reportMs };

      if (inFlux()) {
        // Decided by the first report after it: nothing scheduled now may run in the middle of it.
        if (timer !== null) {
          clearPending();
          flushWaiters();
        }
        return;
      }

      const fingerprint = preflightInputFingerprint(snapshot, printer.spoolIds(), printer.spools());
      if (fingerprint !== lastCheckedFingerprint) {
        schedule('all', fingerprint);
        return;
      }

      if (!hasPendingQueuedJob()) {
        // Inputs match the last completed check (or reverted to it before debounce fired) and no job is pending.
        if (timer !== null) {
          clearPending();
          flushWaiters();
        }
        return;
      }

      if (timer !== null && pendingMode === 'all') clearPending();
      schedule('pending', fingerprint);
    } catch (error) {
      if (!failing) log.error('Automatic pre-flight re-check failed', { err: error });
      failing = true;
    }
  }

  const unsubscribeQueue = queue.subscribe(inspect);
  const unsubscribeStore = store ? store.subscribe(inspect) : null;
  const unsubscribeSpools = spoolChanges ? spoolChanges(inspect) : null;
  inspect();

  return {
    poke: inspect,
    settled: () =>
      new Promise<void>((resolve) => {
        if (timer === null) resolve();
        else waiters.push(resolve);
      }),
    close() {
      closed = true;
      unsubscribeQueue();
      unsubscribeStore?.();
      unsubscribeSpools?.();
      clearPending();
      flushWaiters();
    },
  };
}
