// The progress of a request's running job for the app (AP-47, contract 1 of the bridge → app channel,
// `docs/BRIDGE_APP_CHANNEL.md` of the main repository, section 6): `PUT /api/bridge/requests/{request_id}/progress`.
// No Hono. docs/ARCHITECTURE.md, "Progress snapshots".
//
// While a job that points to a request is active (`UPLOADING`, `STARTING`, `PRINTING`, `PAUSED`), each look of the
// queue at the printer may send a snapshot:
//   - at once when its `state` changes (`preparing`, `printing`, `paused`), and the end state once when the job
//     ends (`finished`, `failed`, `cancelled`);
//   - otherwise at most every 30 s (the contract's limit), and only when a value changed;
//   - with values unchanged once every 90 s while the printer reports, so that a paused print does not go stale in
//     the app, which calls a snapshot older than 120 s stale.
// A snapshot is never queued and never sent again: it is a direct call, not an outbox entry, and one that failed is
// dropped – the next one goes at its time, so only the newest ever travels. Nothing is sent before the outbox's gate
// is open (the app's `hello` lists contract 1); a snapshot that finds it closed asks for it and is dropped. After a
// `404` (the app has no such 3D request) the job sends no further snapshot; after a `401` or `403` none goes for
// 15 minutes. The snapshot never names the printer: the job, its state and four numbers.

import { AppRequestError, type AppDelivery } from '../../adapters/app/client.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import { CHANNEL_LIMITS, type ProgressBody, type ProgressState } from '../../shared/channel.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import { isFinal } from '../queue/machine.ts';
import type { QueueService } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';

export type ProgressReporterDeps = {
  queue: Pick<QueueService, 'subscribe' | 'activeJob' | 'job'>;
  /** The printer as it reads now. */
  reading: () => PrinterReading;
  delivery: Pick<AppDelivery, 'putProgress'>;
  /** The outbox's gate: whether the app speaks contract 1, and a way to have its `hello` asked. */
  gate: { open(): boolean; ask(): void };
  log: Logger;
  now?: () => Date;
  /** At most one snapshot per request this often, besides a change of state. Default the contract's 30 s. */
  intervalMs?: number;
  /** Unchanged values go again after this long while the printer reports. Default 90 s, below the app's 120 s. */
  keepAliveMs?: number;
  /** No snapshot for this long after a `401` or `403`. Default 15 min, as the outbox. */
  pauseMs?: number;
  /** A report older than this is no live value. Default 60 s. */
  freshMs?: number;
};

export type ProgressReporter = {
  /** Follows the queue from now on. */
  start(): void;
  /** Stops following and cuts off a snapshot under way. */
  stop(): Promise<void>;
};

/** The job whose snapshots go out, and what went last. */
type Followed = { jobId: number; requestId: number; last: ProgressBody | null; sentAt: number | null };

function stateOf(job: JobRecord, reading: PrinterReading): ProgressState {
  switch (job.status) {
    case 'COMPLETED':
      return 'finished';
    case 'FAILED':
      return 'failed';
    case 'CANCELLED':
      return 'cancelled';
    case 'PAUSED':
      return 'paused';
    case 'PRINTING':
      return reading.state === 'preparing' ? 'preparing' : 'printing';
    default:
      // Uploading or starting: the printer prepares.
      return 'preparing';
  }
}

/** The snapshot of a job as the printer reads now; values only of a print the printer has shown, else `null`. */
export function snapshotOf(job: JobRecord, reading: PrinterReading, at: number): ProgressBody {
  const state = stateOf(job, reading);
  // Before the printer showed the print, its reading still names the one before.
  const shown = job.startedAt !== null ? reading.job : null;
  const finished = state === 'finished';
  const percent = finished ? 100 : (shown?.progress_percent ?? null);
  const totalLayers = shown?.layer_total ?? null;
  const layer = finished && totalLayers !== null ? totalLayers : (shown?.layer_current ?? null);
  const remaining = finished
    ? 0
    : state === 'failed' || state === 'cancelled'
      ? null
      : (shown?.remaining_minutes ?? null);
  const capturedAt = Math.floor(at / 1000) * 1000;
  return {
    job_id: job.id,
    state,
    percent,
    layer,
    total_layers: totalLayers,
    remaining_minutes: remaining,
    expected_end_at: remaining === null ? null : isoNow(new Date(capturedAt + remaining * 60_000)),
    captured_at: isoNow(new Date(capturedAt)),
  };
}

const sameValues = (a: ProgressBody, b: ProgressBody) =>
  a.state === b.state &&
  a.percent === b.percent &&
  a.layer === b.layer &&
  a.total_layers === b.total_layers &&
  a.remaining_minutes === b.remaining_minutes;

export function createProgressReporter(deps: ProgressReporterDeps): ProgressReporter {
  const { queue, delivery, gate, log } = deps;
  const now = deps.now ?? (() => new Date());
  const intervalMs = deps.intervalMs ?? CHANNEL_LIMITS.progressIntervalSeconds * 1000;
  const keepAliveMs = deps.keepAliveMs ?? (CHANNEL_LIMITS.progressStaleSeconds - 30) * 1000;
  const pauseMs = deps.pauseMs ?? 900_000;
  const freshMs = deps.freshMs ?? 60_000;
  const abort = new AbortController();

  let unsubscribe: (() => void) | null = null;
  let stopped = false;
  let followed: Followed | null = null;
  /** Jobs the app answered `404` (or `ended`) for: no further snapshot. */
  const silenced = new Set<number>();
  let pausedUntil = 0;
  let sending: Promise<void> | null = null;
  /** A look came while a snapshot was under way: one more look afterwards. */
  let again = false;
  /** The failure of the current row of failures, so that it is logged once. */
  let failingWith: string | null = null;

  const fresh = (reading: PrinterReading, at: number) =>
    reading.connection.reachable &&
    reading.connection.last_report_at !== null &&
    at - Date.parse(reading.connection.last_report_at) <= freshMs;

  function jobOrNull(id: number): JobRecord | null {
    try {
      return queue.job(id);
    } catch {
      // Deleted meanwhile.
      return null;
    }
  }

  function look(): void {
    if (stopped) return;
    if (sending) {
      again = true;
      return;
    }
    const at = now().getTime();
    const active = queue.activeJob();
    // The followed job has ended, or another one runs: its end state goes once, at once.
    if (followed && active?.id !== followed.jobId) {
      const ended = followed;
      followed = null;
      const job = jobOrNull(ended.jobId);
      if (job && isFinal(job.status) && !silenced.has(job.id)) {
        send(ended, snapshotOf(job, deps.reading(), at), at);
        if (sending) {
          again = true;
          return;
        }
      }
    }
    if (!active || active.requestId === null || silenced.has(active.id)) return;
    followed ??= { jobId: active.id, requestId: active.requestId, last: null, sentAt: null };
    const reading = deps.reading();
    const body = snapshotOf(active, reading, at);
    const last = followed.last;
    const since = followed.sentAt === null ? Infinity : at - followed.sentAt;
    const live = fresh(reading, at);
    const due =
      last === null ||
      last.state !== body.state ||
      (live && !sameValues(last, body) && since >= intervalMs) ||
      (live && since >= keepAliveMs);
    if (due) send(followed, body, at);
  }

  function send(target: Followed, body: ProgressBody, at: number): void {
    // It counts as sent for the pace whatever comes of it: a snapshot is never repeated.
    target.last = body;
    target.sentAt = at;
    if (at < pausedUntil) return;
    if (!gate.open()) {
      gate.ask();
      return;
    }
    sending = delivery
      .putProgress(target.requestId, body, { signal: abort.signal })
      .then(
        (answer) => {
          if (failingWith) log.info('The progress reaches the app again', { after: failingWith });
          failingWith = null;
          if (!answer.stored && answer.reason === 'ended') silenced.add(target.jobId);
        },
        (error: unknown) => failed(target, error),
      )
      .finally(() => {
        sending = null;
        if (again) {
          again = false;
          look();
        }
      });
  }

  function failed(target: Followed, error: unknown): void {
    const failure = error instanceof AppRequestError ? error.failure : 'network';
    const status = error instanceof AppRequestError ? error.status : null;
    if (failure === 'aborted') return;
    if (failure === 'not_found') {
      silenced.add(target.jobId);
      log.info('The app has no 3D request for this job; it sends no further progress', {
        job: target.jobId,
        request: target.requestId,
      });
      return;
    }
    if (failure === 'unauthorized' || failure === 'forbidden') pausedUntil = now().getTime() + pauseMs;
    if (failingWith !== failure) {
      log.warn('A progress snapshot could not go to the app; it is dropped', {
        job: target.jobId,
        failure,
        status,
      });
    }
    failingWith = failure;
  }

  return {
    start() {
      if (unsubscribe || stopped) return;
      unsubscribe = queue.subscribe(look);
      look();
    },

    async stop() {
      stopped = true;
      unsubscribe?.();
      unsubscribe = null;
      abort.abort();
      await sending;
    },
  };
}
