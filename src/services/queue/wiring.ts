// Connects printer state updates (MQTT / replay state store, or the clock-driven simulation) to
// `queue.printerObserved(...)`, so the queue tracks active prints, foreign prints and connection drops.
// Pure conversion functions + small lifecycle helpers; no Hono imports.

import { nodeTimers, type Timers } from '../../adapters/printer/connection.ts';
import type { Logger } from '../../lib/log.ts';
import type { PrinterReading, PrinterStateName } from '../../shared/printer.ts';
import { REPORT_STALE_MS } from '../printer/control.ts';
import type { PrinterStatus } from '../printer/model.ts';
import { classifyMessage } from '../printer/report.ts';
import type { PrinterStateSource } from '../printer/source.ts';
import type { PrinterEvent, PrinterState, PrinterStateStore } from '../printer/state.ts';
import type { PrinterObservation } from './machine.ts';
import type { PrintErrorLook } from './print-error.ts';
import type { QueueService } from './service.ts';

const GCODE_STATE_OF: Record<PrinterStateName, string | null> = {
  idle: 'IDLE',
  preparing: 'PREPARE',
  printing: 'RUNNING',
  paused: 'PAUSE',
  finished: 'FINISH',
  failed: 'FAILED',
  unknown: null,
};

/**
 * Identifies a print across status reports (`printRef` in `docs/QUEUE.md`).
 * Spike B confirmed on the P2S that `task_id` is echoed from `project_file` throughout the print and kept on
 * `FINISH` and `FAILED`. Without a real `task_id` (absent or `"0"`, as for a print started at the printer's screen)
 * the print has no name: `subtask_name` is a file name, and the same file printed again at the screen during an
 * outage would look like the same print – no proof that nothing was printed meanwhile.
 */
export function printRefOf(status: PrinterStatus): string | null {
  const taskId = status.job?.task_id ?? null;
  return taskId !== null && taskId !== '0' ? taskId : null;
}

/**
 * Turns one `PrinterEvent` and the resulting `PrinterState` into a `PrinterObservation` for the queue, or `null`
 * when the event carries no status update.
 *
 * On `connected`, waits for the first `push_status` report before reporting `connected: true`: emitting an empty
 * `gcodeState: null` before the first report would look like an unrecognised state and needlessly drop a `clear`
 * plate to `unknown` on a brief reconnect.
 */
export function observationFromPrinterEvent(
  event: PrinterEvent,
  state: PrinterState,
  atMs: number,
): (PrinterObservation & PrintErrorLook) | null {
  if (event.type === 'disconnected') {
    return { at: atMs, connected: false, gcodeState: null, printRef: null };
  }
  if (event.type !== 'message') return null;
  if (!state.connection.reachable || state.status === null) return null;
  if (classifyMessage(event.payload).kind !== 'status') return null;

  return {
    at: atMs,
    connected: true,
    gcodeState: state.status.gcode_state,
    printRef: printRefOf(state.status),
    printError: state.status.print_error,
    hmsCodes: state.status.hms.map((entry) => entry.code),
  };
}

/**
 * How the simulation's own prints are named: they have no `task_id`, so name and start time stand in for one. A
 * print that the control mock started is named by its `task_id` instead (`printRefOf` of the mock).
 */
export function simulatedPrintRef(reading: PrinterReading): string | null {
  return reading.job ? `${reading.job.name ?? ''}|${reading.job.started_at ?? ''}` : null;
}

/** Turns a `PrinterReading` (used for the clock-driven simulation) into a `PrinterObservation`. */
export function observationFromReading(
  reading: PrinterReading,
  atMs: number,
  printRefOf: (reading: PrinterReading) => string | null = simulatedPrintRef,
): PrinterObservation & PrintErrorLook {
  if (!reading.connection.reachable) {
    return { at: atMs, connected: false, gcodeState: null, printRef: null };
  }
  return {
    at: atMs,
    connected: true,
    gcodeState: GCODE_STATE_OF[reading.state],
    printRef: printRefOf(reading),
    printError: reading.print_error ?? null,
    hmsCodes: (reading.hms ?? []).map((entry) => entry.code),
  };
}

/** The handler of printer events that `wirePrinterStoreToQueue` returns; `stop` ends its watch for silence. */
export type PrinterWiring = ((event: PrinterEvent) => void) & { stop(): void };

/** Whether a message is a status report whose own `print` object names `gcode_state` (a full one, like the answer
 * to `pushall`), as opposed to a partial report that only carries what changed. */
function namesGcodeState(payload: unknown): boolean {
  const message = classifyMessage(payload);
  return message.kind === 'status' && Object.hasOwn(message.report, 'gcode_state');
}

/**
 * Wraps `store.handle` so every MQTT or replay event updates the printer state store and then notifies the queue.
 *
 * The store merges reports and keeps the last values across a lost connection. After a (re)connect the queue
 * therefore hears of the printer only once a status report of this connection has named `gcode_state` itself (in
 * practice the answer to `pushall`): a partial first report would otherwise pass the state and print of before the
 * outage off as fresh. An error of the queue is logged and the bridge keeps running: one bad report must not stop
 * the printer connection.
 *
 * A printer that has sent no status report for `silentAfterMs` (`REPORT_STALE_MS`, 10 s; the P2S reports about
 * once a second) is out of sight for the queue exactly as after a lost connection: the queue hears
 * `connected: false`, and again of the printer only from a report that names `gcode_state` itself. A half-open
 * connection, which MQTT's keepalive finds only after about 90 s, so neither starts a job nor lets a person
 * confirm the plate, and the gap counts towards the rule for coming back in sight (`MAX_UNSEEN_MS`, docs/QUEUE.md).
 */
export function wirePrinterStoreToQueue(
  store: PrinterStateStore,
  queue: QueueService,
  options: { log: Logger; monotonicMs?: () => number; timers?: Timers; silentAfterMs?: number },
): PrinterWiring {
  const { log } = options;
  const monotonicMs = options.monotonicMs ?? (() => Math.floor(performance.now()));
  const timers = options.timers ?? nodeTimers;
  const silentAfterMs = options.silentAfterMs ?? REPORT_STALE_MS;
  /** Runs out when no status report reached the queue for `silentAfterMs` while it saw the printer connected. */
  let silenceTimer: unknown = null;
  /** When the queue was told that the printer went quiet; `null` while it is not. */
  let quietSince: number | null = null;
  let stopped = false;

  const endSilenceWatch = (): void => {
    if (silenceTimer !== null) timers.clearTimeout(silenceTimer);
    silenceTimer = null;
  };
  /** A report reached the queue: the printer is in sight for another `silentAfterMs`. */
  const watchForSilence = (): void => {
    endSilenceWatch();
    if (quietSince !== null) {
      log.info('The printer reports again', { quiet_ms: monotonicMs() - quietSince });
      quietSince = null;
    }
    if (stopped) return;
    silenceTimer = timers.setTimeout(wentQuiet, silentAfterMs);
    (silenceTimer as { unref?: () => void } | null)?.unref?.();
  };
  /** No report for `silentAfterMs`: out of sight for the queue, as after a lost connection. */
  const wentQuiet = (): void => {
    silenceTimer = null;
    if (stopped) return;
    fresh = false;
    if (quietSince === null) {
      quietSince = monotonicMs();
      log.warn('The printer has sent no status report for a while: the queue treats it as out of sight', {
        silent_ms: silentAfterMs,
      });
    }
    try {
      queue.printerObserved({ at: quietSince, connected: false, gcodeState: null, printRef: null });
      failing = false;
    } catch (error) {
      if (!failing) log.error('The queue could not take a printer report', { err: error });
      failing = true;
      // Not taken (the database locked, say): try again after another `silentAfterMs`, or the queue would keep the
      // printer in sight for the whole silence and accept a confirmation of the plate.
      silenceTimer = timers.setTimeout(wentQuiet, silentAfterMs);
      (silenceTimer as { unref?: () => void } | null)?.unref?.();
    }
  };
  /** A status report of the current connection has named `gcode_state`. */
  let fresh = false;
  /** The last call of the queue failed: the next failure is not logged again. */
  let failing = false;
  /** The `device.plate.cur_id` of the last fresh report, kept across reconnects; `undefined` until the first one
   * after the bridge started. */
  let lastSeenPlateId: string | null | undefined = undefined;

  const handle = (event: PrinterEvent): void => {
    store.handle(event);
    if (event.type !== 'message') {
      fresh = false;
    } else if (namesGcodeState(event.payload)) {
      fresh = true;
    }
    if (event.type === 'message' && !fresh) return;

    const state = store.state();
    const observation = observationFromPrinterEvent(event, state, monotonicMs());
    if (!observation) return;
    if (observation.connected) {
      watchForSilence();
    } else {
      // A lost connection: the wiring waits for the next connection and its first full report anyway.
      endSilenceWatch();
      quietSince = null;
    }
    try {
      queue.printerObserved(observation);
      // The plate type follows only a fresh detection of the printer's camera that names a known plate: a
      // `cur_id` that differs from the one of the fresh report before. The first `cur_id` after the bridge
      // started is the baseline, never a detection itself (it can be the plate of an earlier print, also when
      // the plate type is unset); it is kept across reconnects, so a `cur_id` that changed during an outage
      // counts as detected meanwhile. An unchanged `cur_id` is no detection, also not during stage 11 at a print
      // start (identifying the build plate): until its camera has answered, the P2S still reports the plate of
      // the previous print, and a report cannot tell that stale value from a confirmation of the same plate
      // (to-do `plate-type-stage11-stale-cur-id`). An unread marker (`"00000"`, e.g. Cool Plate SuperTack)
      // keeps a manual selection. Never changes `plate.state`.
      if (state.status && observation.connected) {
        const plateId = state.status.detected_plate_id;
        const detectedType = state.status.detected_plate_type;
        const plateIdChanged = lastSeenPlateId !== undefined && plateId !== lastSeenPlateId;
        if (detectedType !== null && plateIdChanged) {
          const currentPlateType = queue.plate().type;
          if (currentPlateType !== detectedType) {
            queue.setPlateType(detectedType);
            log.info('Updated build plate type from printer detection', {
              plate_id: plateId,
              from: currentPlateType,
              to: detectedType,
            });
          }
        }
        lastSeenPlateId = plateId;
      }
      failing = false;
    } catch (error) {
      if (!failing) log.error('The queue could not take a printer report', { err: error });
      failing = true;
    }
  };
  return Object.assign(handle, {
    stop: () => {
      stopped = true;
      endSilenceWatch();
    },
  });
}

/**
 * Periodically feeds a pull-only `PrinterStateSource` (the simulation) into `queue.printerObserved`.
 * Observes immediately once so the initial state is visible right away.
 */
export function watchSourceForQueue(
  source: PrinterStateSource,
  queue: QueueService,
  options: {
    intervalMs?: number;
    monotonicMs?: () => number;
    /** How a reading names its print; the control mock names its own prints by their `task_id`. */
    printRefOf?: (reading: PrinterReading) => string | null;
  } = {},
): { stop(): void } {
  const intervalMs = options.intervalMs ?? 1_000;
  const monotonicMs = options.monotonicMs ?? (() => Math.floor(performance.now()));
  const tick = () =>
    queue.printerObserved(observationFromReading(source.current(), monotonicMs(), options.printRefOf));

  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

/** Whether a status report itself carries the stick's free space (`ipcam` or `device.cam`, as the model reads it). */
function carriesStickSpace(report: Record<string, unknown>): boolean {
  const holders = [report.ipcam, (report.device as Record<string, unknown> | undefined)?.cam];
  return holders.some(
    (holder) => typeof holder === 'object' && holder !== null && Object.hasOwn(holder, 'tl_external_free_kb'),
  );
}

/**
 * When the last report that carried the USB stick's free space arrived. The store merges reports and keeps the
 * free space of an older one; the FTPS adapter trusts it only while this time is recent (`FREE_SPACE_MAX_AGE_MS`).
 */
export function trackStickSpaceReports(store: PrinterStateStore): () => Date | null {
  let at: Date | null = null;
  store.subscribe((update) => {
    if (!update.isStatusReport || update.event.type !== 'message') return;
    const message = classifyMessage(update.event.payload);
    if (message.kind === 'status' && carriesStickSpace(message.report)) at = new Date(update.event.at);
  });
  return () => at;
}
