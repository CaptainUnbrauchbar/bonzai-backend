// The queue runner (AP-24): turns the queue's decision "start job N" into a print, exactly once. No Hono imports.
//
// One run: the queue's `decide` names a released job, the printer is in sight (connected, a report within
// `REPORT_STALE_MS`), `beginStart` takes the job (UPLOADING), the FTPS adapter puts its file on the USB stick,
// and `control.startPrint` runs the pre-flight of phase `start` and sends `project_file` – with the queue's
// `startSent` as the hook right before the send, so that the plate is occupied from then on. The rules of the start
// are the control's and the queue's; this module only puts them in order (docs/QUEUE.md, "The queue runner").
//
// When it looks: after every change of the queue (a release, a move, a confirmed plate, a look at the printer – the
// queue tells its subscribers), and once at the start of the bridge. Calls are debounced, and one run at a time:
// a call during a run makes one more run afterwards, never a second one at once.
//
// A busy control (a command waiting for its confirmation, a plate scan, a slot write) is no failure: before it takes
// a job the runner looks again every `RUNNER_BUSY_POLL_MS` while the control is busy; after the upload it waits for
// the control (the file stays on the stick, nothing is uploaded twice) up to `RUNNER_BUSY_LIMIT_MS`, then puts the
// job back on hold (`start_refused`). `control.startPrint` is called in the same tick as the last look at `busy()`,
// so the busy refusal cannot come in between. Reports since a reconnect that have not yet carried what a start reads
// (`control.startAwaitsReports()`: the slots, the stick, the state – the merged report would still show those of
// before the outage) count the same way: no job is taken, an uploaded one waits within the same limit, and a start
// the control refuses for them (`ReportsAwaitedError`, nothing sent) is waited out and tried again, never held.
//
// A start that failed before the send puts the job back on hold (`startAborted`). When that write fails too (the
// database), the job would stay UPLOADING and block the queue: the runner tries it again – `RUNNER_ABORT_TRIES`
// times within the run, the waits doubling from `RUNNER_ABORT_RETRY_MS` – and after that once per
// `RUNNER_ABORT_RETRY_MAX_MS` until it goes through, the job ends otherwise (a cancel) or the bridge restarts (the
// job then ends FAILED `bridge_restarted`, as before). Only the hold is tried again, never the start.
//
// What it never does: start a job the queue did not name, start from a stale look at the printer, try a failed
// start again by itself, or consider the plate clear again. It logs codes only (no host, access code or message).

import type { Timers } from '../../adapters/printer/connection.ts';
import { nodeTimers } from '../../adapters/printer/connection.ts';
import {
  remoteFileNameForJob,
  type PrinterActivity,
  type PrinterFileUploader,
  type StickSpaceInfo,
} from '../../adapters/printer/ftps.ts';
import { AppError, conflict } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import type { PrinterControlResult } from '../../shared/control.ts';
import type { PreflightResult } from '../../shared/preflight.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import { newTaskId } from '../printer/commands.ts';
import {
  DEFAULT_START_TIMEOUT_MS,
  reportIsFresh,
  ReportsAwaitedError,
  startInputForJob,
  StartRefusedError,
  type PrinterControlService,
} from '../printer/control.ts';
import type { SpoolRemainingInfo } from '../preflight/mapping.ts';
import type { JobFileStore } from './files.ts';
import type { HoldReason } from './machine.ts';
import type { QueueService } from './service.ts';
import type { JobRecord } from './store.ts';

/** How long the runner waits after a call before it looks, so that a burst of changes makes one run. */
export const RUNNER_DEBOUNCE_MS = 200;
/** How often the runner looks at a busy control again (a slot write, a plate scan, another command). */
export const RUNNER_BUSY_POLL_MS = 1_000;
/** How long a job whose file is on the stick waits for a busy control before it goes back on hold. */
export const RUNNER_BUSY_LIMIT_MS = 120_000;
/** How often the runner tries to put a job back on hold within the run of its failed start (`startAborted`). */
export const RUNNER_ABORT_TRIES = 6;
/** The first wait before such a try again; each further wait is twice as long (0.5 + 1 + 2 + 4 + 8 s). */
export const RUNNER_ABORT_RETRY_MS = 500;
/** After the tries of the run: how often a job left UPLOADING is tried again, until its hold goes through. */
export const RUNNER_ABORT_RETRY_MAX_MS = 60_000;

/** What the runner sees of the printer. */
export type PrinterLook = {
  reading: PrinterReading;
  /** When the report that carried the stick's free space arrived; `null` when none did. */
  stickReportedAt: Date | null;
};

export type QueueRunnerOptions = {
  queue: QueueService;
  control: PrinterControlService;
  uploader: PrinterFileUploader;
  files: Pick<JobFileStore, 'resolvePath'>;
  printer: () => PrinterLook;
  /**
   * What is left on the spools in the slots, for the start's pre-flight (its low-filament warning, never a reason
   * to refuse): the release pre-flight's source, `PrinterService.spools()`; none unless given.
   */
  spools?: () => readonly SpoolRemainingInfo[];
  log: Logger;
  /** `false` (`QUEUE_AUTOSTART=false`): the runner starts no job; it still stops after a cancel. */
  autostart?: boolean;
  timers?: Timers;
  /** Wall clock in milliseconds, compared with the times of the reports. */
  nowMs?: () => number;
  debounceMs?: number;
  /** The time limit of a start: the control's, counted from the send. */
  startTimeoutMs?: number;
  /** How often to look at a busy control again. */
  busyPollMs?: number;
  /** How long an uploaded job waits for a busy control before it goes back on hold. */
  busyLimitMs?: number;
  /** How often `startAborted` is tried within the run of the failed start. */
  abortTries?: number;
  /** The first wait before `startAborted` is tried again; the waits double. */
  abortRetryMs?: number;
  /** After the tries of the run: the wait between two more tries. */
  abortRetryMaxMs?: number;
  taskId?: () => string;
};

export type QueueRunner = {
  /** Look again soon. */
  poke(): void;
  /**
   * A person cancels a job. One that is printing or paused – or starting, once the printer shows it, or at once
   * while no report since a reconnect has named the print state – gets the
   * `stop` command, report-confirmed; it ends CANCELLED when the printer has stopped. Errors of the stop reach
   * the caller; the cancel stays noted, and cancelling again sends the stop again.
   */
  cancel(id: number): Promise<JobRecord>;
  /** The printer's stop (`POST /api/printer/stop`): a job of the queue it stops ends CANCELLED, not FAILED. */
  stopPrinter(): Promise<PrinterControlResult>;
  /** Resolves once no run is under way and none is waiting. */
  settled(): Promise<void>;
  /** Looks no more; resolves once a run under way has ended (an upload is not cut off). */
  close(): Promise<void>;
};

const SHOWS_PRINT = new Set(['preparing', 'printing', 'paused']);

/** Why a start waits: another command sequence of the control, or the reports since a reconnect. */
type HoldCause = 'control_busy' | 'reports_awaited';

/** What a failed start keeps on the job when it goes back on hold. */
type AbortDetails = { remoteName?: string | null; preflight?: PreflightResult };

/** What the log may say about an error: its code, never its message (it may name the printer's address). */
function errorFields(error: unknown): Record<string, string | number> {
  if (error instanceof AppError) return { code: error.code, status: error.status };
  const code = (error as { code?: unknown } | null)?.code;
  return { err_code: typeof code === 'string' ? code : 'UNKNOWN' };
}

export function createQueueRunner({
  queue,
  control,
  uploader,
  files,
  printer,
  spools = () => [],
  log,
  autostart = true,
  timers = nodeTimers,
  nowMs = () => Date.now(),
  debounceMs = RUNNER_DEBOUNCE_MS,
  startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  busyPollMs = RUNNER_BUSY_POLL_MS,
  busyLimitMs = RUNNER_BUSY_LIMIT_MS,
  abortTries = RUNNER_ABORT_TRIES,
  abortRetryMs = RUNNER_ABORT_RETRY_MS,
  abortRetryMaxMs = RUNNER_ABORT_RETRY_MAX_MS,
  taskId = newTaskId,
}: QueueRunnerOptions): QueueRunner {
  let closed = false;
  let running = false;
  /** A call came during the run: look once more afterwards. */
  let again = false;
  let debounce: unknown = null;
  /** Until when the start of the job may go unseen; set at the send (or, after a restart, when the printer is seen). */
  let deadline: { jobId: number; at: number } | null = null;
  let deadlineTimer: unknown = null;
  /** The stop that is under way (the runner's or a person's): another call joins it, it sends no second one. */
  let stopInFlight: Promise<PrinterControlResult> | null = null;
  /** The job the runner sent a stop for by itself: once per job. */
  let autoStopped: number | null = null;
  let waiters: (() => void)[] = [];
  /** The look again at a busy control, before a job is taken. */
  let busyTimer: unknown = null;
  /** Ends the wait of an uploaded job for a busy control early (a change of the queue, the close). */
  let wakeWait: (() => void) | null = null;
  /** Ends the wait before `startAborted` is tried again early: only the close. */
  let wakeRetry: (() => void) | null = null;
  /** A job whose start failed before the send and whose hold could not be written: it is tried again later. */
  let stranded: {
    jobId: number;
    reason: HoldReason;
    details: AbortDetails;
    nextAt: number;
  } | null = null;
  let strandedTimer: unknown = null;

  const idle = () => !running && debounce === null;
  const flushWaiters = () => {
    const ready = waiters;
    waiters = [];
    for (const resolve of ready) resolve();
  };

  function poke(): void {
    if (closed) return;
    // A cancel during the wait for a busy control is seen at once.
    wakeWait?.();
    if (running) {
      again = true;
      return;
    }
    if (debounce !== null) return;
    debounce = timers.setTimeout(() => {
      debounce = null;
      void run();
    }, debounceMs);
  }

  async function run(): Promise<void> {
    if (closed) return flushWaiters();
    running = true;
    try {
      await look();
    } catch (error) {
      // Errors of the upload and the printer are handled in `start`; what is left is the queue's or a mistake here.
      log.error('The queue runner failed', { err: error });
    } finally {
      running = false;
      if (again && !closed) {
        again = false;
        poke();
      }
      if (idle()) flushWaiters();
    }
  }

  /** Why the control holds a start back now: a command sequence under way, or reports still awaited; else `null`. */
  function holdCause(): HoldCause | null {
    if (control.busy()) return 'control_busy';
    if (control.startAwaitsReports()) return 'reports_awaited';
    return null;
  }

  /** The control would refuse a start now, though not for good: the runner waits. */
  const controlHolds = (): boolean => holdCause() !== null;

  /** The printer is in sight: the queue has seen it connected, and its last report is fresh. */
  function printerInSight(reading: PrinterReading): boolean {
    return queue.printerView()?.connected === true && reportIsFresh(reading.connection, nowMs());
  }

  function armDeadline(at: number, jobId: number): void {
    deadline = { jobId, at };
    if (deadlineTimer !== null) timers.clearTimeout(deadlineTimer);
    deadlineTimer = timers.setTimeout(
      () => {
        deadlineTimer = null;
        poke();
      },
      Math.max(0, at - nowMs()) + 1,
    );
  }

  function clearDeadline(): void {
    deadline = null;
    if (deadlineTimer !== null) timers.clearTimeout(deadlineTimer);
    deadlineTimer = null;
  }

  async function look(): Promise<void> {
    const active = queue.activeJob();
    if (stranded !== null && active?.id !== stranded.jobId) clearStranded();
    if (active?.status === 'UPLOADING') return retryStranded(active);
    if (active) return watchActive(active);
    clearDeadline();
    if (!autostart) return;

    const decision = queue.decision();
    if (decision.action !== 'start') return;
    const { reading } = printer();
    if (!printerInSight(reading)) {
      log.debug('The queue runner waits: no fresh report of the printer');
      return;
    }
    if (control.busy()) {
      // A slot write or a plate scan is under way: the job stays as it is, and the runner looks again soon.
      log.debug('The queue runner waits: the printer control is busy');
      lookAgainSoon();
      return;
    }
    if (control.startAwaitsReports()) {
      // Just (re)connected: the reports of this connection have not yet carried the slots, the stick or the state.
      log.debug('The queue runner waits: no report since the connect has carried what a start reads');
      lookAgainSoon();
      return;
    }
    const begun = queue.beginStart();
    if (!('started' in begun)) return;
    await start(begun.started);
  }

  function lookAgainSoon(): void {
    if (busyTimer !== null) return;
    busyTimer = timers.setTimeout(() => {
      busyTimer = null;
      poke();
    }, busyPollMs);
  }

  function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = timers.setTimeout(() => {
        wakeWait = null;
        resolve();
      }, ms);
      wakeWait = () => {
        wakeWait = null;
        timers.clearTimeout(timer);
        resolve();
      };
    });
  }

  /** A wait that only the close ends early: a change of the queue does not shorten the waits between the tries. */
  function retryPause(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = timers.setTimeout(() => {
        wakeRetry = null;
        resolve();
      }, ms);
      wakeRetry = () => {
        wakeRetry = null;
        timers.clearTimeout(timer);
        resolve();
      };
    });
  }

  function clearStranded(): void {
    stranded = null;
    if (strandedTimer !== null) timers.clearTimeout(strandedTimer);
    strandedTimer = null;
  }

  function lookAgainAt(at: number): void {
    if (strandedTimer !== null) timers.clearTimeout(strandedTimer);
    strandedTimer = timers.setTimeout(
      () => {
        strandedTimer = null;
        poke();
      },
      Math.max(0, at - nowMs()) + 1,
    );
  }

  /**
   * An UPLOADING job at a look is never one the runner is starting (a start runs inside its run): it is one whose
   * hold could not be written. It is tried again once its time has come, quietly; when the runner knows nothing of
   * it, it is left alone (the bridge's start already ended such a job, so this does not happen).
   */
  function retryStranded(job: JobRecord): void {
    clearDeadline();
    if (stranded === null || stranded.jobId !== job.id || nowMs() < stranded.nextAt) return;
    const { reason, details } = stranded;
    try {
      queue.startAborted(job.id, reason, details);
    } catch {
      stranded.nextAt = nowMs() + abortRetryMaxMs;
      lookAgainAt(stranded.nextAt);
      return;
    }
    clearStranded();
    log.info('The job whose start failed is back on hold at last', { job: job.id, reason });
  }

  /**
   * Waits while the control is busy, the job is still uploading and the runner open, until `until`. `'idle'` means
   * the control was free at the last look; the caller looks once more before it sends.
   */
  async function waitForControl(jobId: number, until: number): Promise<'idle' | 'ended' | 'timeout'> {
    for (;;) {
      if (closed || queue.job(jobId).status !== 'UPLOADING') return 'ended';
      if (!controlHolds()) return 'idle';
      const left = until - nowMs();
      if (left <= 0) return 'timeout';
      await sleep(Math.min(busyPollMs, left));
    }
  }

  /** The active job: the time limit of its start, and the stop after a cancel. */
  function watchActive(job: JobRecord): void {
    const { reading } = printer();
    const inSight = printerInSight(reading);

    if (job.status === 'STARTING') {
      if (deadline === null || deadline.jobId !== job.id) {
        // After a restart of the bridge: the time limit counts from the first fresh look at the printer.
        if (inSight) armDeadline(nowMs() + startTimeoutMs, job.id);
      } else if (nowMs() >= deadline.at && inSight) {
        clearDeadline();
        log.warn('No report showed the start of the job in time', { job: job.id });
        queue.startTimedOut(job.id);
        return;
      }
    } else {
      clearDeadline();
    }

    if (job.cancelRequested && inSight && SHOWS_PRINT.has(reading.state) && stopInFlight === null) {
      if (autoStopped === job.id) return;
      autoStopped = job.id;
      void sendStop(job.id).then(
        () => log.info('The printer stopped the cancelled job', { job: job.id }),
        (error: unknown) =>
          log.warn('The stop of a cancelled job failed', { job: job.id, ...errorFields(error) }),
      );
    }
  }

  function sendStop(jobId: number | null): Promise<PrinterControlResult> {
    if (stopInFlight !== null) return stopInFlight;
    let attempt: Promise<PrinterControlResult>;
    try {
      attempt = control.stop();
    } catch (error) {
      attempt = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const sent = attempt.finally(() => {
      stopInFlight = null;
      if (jobId !== null) poke();
    });
    stopInFlight = sent;
    return sent;
  }

  /**
   * Whether a stop for the cancelled job is due now: the printer shows a print – or no report of this connection has
   * named the print state yet, so that the state of the merged report may be that of before a reconnect and the print
   * may have begun meanwhile. A stop to an idle printer does nothing; skipping it could leave a print running. Once
   * this connection's `gcode_state` is known, only a shown print counts.
   */
  function stopIsDue(reading: PrinterReading): boolean {
    return SHOWS_PRINT.has(reading.state) || control.awaitsPrintState();
  }

  function stickOf(look: PrinterLook): StickSpaceInfo {
    return {
      usb_stick: look.reading.usb_stick,
      free_bytes: look.reading.usb_stick_space?.free_bytes ?? null,
      reported_at: look.stickReportedAt,
    };
  }

  /** What the printer does, for the stick: the file of a queue job that is starting or printing is never touched. */
  function activity(look: PrinterLook): PrinterActivity {
    const active = queue.activeJob();
    const printing = active !== null && active.status !== 'UPLOADING' ? active.remoteName : null;
    return { state: look.reading.state, activeFile: printing };
  }

  /**
   * The start failed before anything was sent: the job goes back on hold with the reason, the plate stays clear.
   * When the hold cannot be written (the database), it is tried again (see the head of this file); each kind of
   * failure is logged once, not at every try.
   */
  async function abort(
    job: JobRecord,
    reason: HoldReason,
    error: unknown,
    details: AbortDetails = {},
  ): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const current = queue.job(job.id);
        if (current.status !== 'UPLOADING') {
          // Cancelled meanwhile: the queue refused the send, and the job has ended as the person wanted.
          log.info('The start of a cancelled job was dropped before the send', {
            job: job.id,
            status: current.status,
          });
          return;
        }
        if (attempt === 1) {
          log.warn('The start of a job failed before the send; it is back on hold', {
            job: job.id,
            reason,
            ...errorFields(error),
          });
        }
        queue.startAborted(job.id, reason, details);
        if (attempt > 1)
          log.info('The job is back on hold after another try', { job: job.id, tries: attempt });
        return;
      } catch (failure) {
        if (attempt === 1) {
          log.warn('The job could not be put back on hold; the runner tries again', {
            job: job.id,
            reason,
            ...errorFields(failure),
          });
        }
        if (closed) return;
        if (attempt >= abortTries) {
          // The run ends, so that a cancel and the close are not held up; a later look tries again.
          stranded = { jobId: job.id, reason, details, nextAt: nowMs() + abortRetryMaxMs };
          lookAgainAt(stranded.nextAt);
          log.error('The job stays UPLOADING: its hold could not be written; the runner tries again later', {
            job: job.id,
            reason,
            tries: attempt,
            retry_ms: abortRetryMaxMs,
            ...errorFields(failure),
          });
          return;
        }
        await retryPause(abortRetryMs * 2 ** (attempt - 1));
        if (closed) return;
      }
    }
  }

  async function start(job: JobRecord): Promise<void> {
    let remoteName: string;
    try {
      remoteName = remoteFileNameForJob(job.id, job.filename);
    } catch (error) {
      return abort(job, 'start_refused', error);
    }
    log.info('Starting a job of the queue', { job: job.id, remote_name: remoteName });

    try {
      const current = printer();
      await uploader.upload({
        localPath: files.resolvePath(job.filePath),
        remoteName,
        stick: stickOf(current),
        printer: activity(current),
        protectedNames: queue
          .openJobs()
          .filter((other) => other.status === 'QUEUED' && other.remoteName !== null)
          .map((other) => other.remoteName as string),
      });
    } catch (error) {
      return abort(job, 'upload_failed', error);
    }

    // The file is on the stick: a busy control – or reports since a reconnect that have not yet carried what the
    // start reads – delays the start, it does not refuse it. The last look at `controlHolds()` is in the same tick as
    // the call of `startPrint` (no `await` in between), so neither refusal can come at its first check.
    let until: number | null = null;
    /** The end of the wait: set at its first need (once for the whole start), when it also says why it waits. */
    const waitLimit = (): number => {
      if (until === null) {
        until = nowMs() + busyLimitMs;
        log.info('The start waits for the printer control', { job: job.id, cause: holdCause() });
      }
      return until;
    };
    const giveUp = (cause: HoldCause | null) => {
      if (cause !== null)
        log.warn('The printer control stayed busy; the start is given up', { job: job.id, cause });
      return abort(
        job,
        'start_refused',
        cause === 'reports_awaited'
          ? new ReportsAwaitedError()
          : conflict((m) => m.control.commandInProgress),
        { remoteName },
      );
    };

    const id = taskId();
    for (;;) {
      while (controlHolds()) {
        const wait = await waitForControl(job.id, waitLimit());
        if (wait === 'idle') continue;
        return giveUp(wait === 'timeout' ? (holdCause() ?? 'control_busy') : null);
      }

      let sent = false;
      try {
        await control.startPrint(startInputForJob(job, remoteName, id, spools()), (notes) => {
          // Throws when the job was cancelled during the upload: then nothing is sent.
          queue.startSent(job.id, id, remoteName, notes.warnings);
          sent = true;
          armDeadline(nowMs() + startTimeoutMs, job.id);
        });
        log.info('The printer confirmed the start', { job: job.id });
      } catch (error) {
        if (!sent && error instanceof ReportsAwaitedError) {
          // A reconnect while the start chose K profiles again: nothing was sent, and the start waits for this
          // connection's reports as for a busy control, then runs its whole gate again.
          if (nowMs() >= waitLimit()) return giveUp('reports_awaited');
          await sleep(busyPollMs);
          if (closed || queue.job(job.id).status !== 'UPLOADING') return giveUp(null);
          continue;
        }
        if (!sent) {
          const refused = error instanceof StartRefusedError ? error : null;
          return abort(job, refused?.reason ?? 'start_refused', error, {
            remoteName,
            preflight: refused?.preflight,
          });
        }
        // The command is out: the printer may print it. A report showing it decides, else the time limit.
        log.warn('The printer did not confirm the start', { job: job.id, ...errorFields(error) });
      }
      return;
    }
  }

  const unsubscribe = queue.subscribe(poke);
  if (!autostart) log.info('The queue runner starts no job: QUEUE_AUTOSTART=false');
  // The start of the bridge is a change too.
  poke();

  return {
    poke,

    async cancel(id) {
      const job = queue.cancel(id);
      // An upload ends at once (no `cancelRequested`: nothing was sent). A job that is starting waits for the printer
      // to show it, unless the state is not known since the reconnect. A stop under way is not repeated.
      if (!job.cancelRequested || stopInFlight !== null || !stopIsDue(printer().reading)) {
        poke();
        return job;
      }
      if (!SHOWS_PRINT.has(printer().reading.state)) {
        log.info('A cancel sends the stop before a report of this connection named the print state', {
          job: id,
        });
      }
      await sendStop(id);
      return queue.job(id);
    },

    async stopPrinter() {
      const active = queue.activeJob();
      if (active && active.status !== 'UPLOADING') queue.cancel(active.id);
      return sendStop(active?.id ?? null);
    },

    settled: () =>
      new Promise<void>((resolve) => {
        if (idle()) resolve();
        else waiters.push(resolve);
      }),

    close() {
      closed = true;
      unsubscribe();
      if (debounce !== null) timers.clearTimeout(debounce);
      debounce = null;
      if (busyTimer !== null) timers.clearTimeout(busyTimer);
      busyTimer = null;
      wakeWait?.();
      wakeRetry?.();
      clearStranded();
      clearDeadline();
      if (!running) flushWaiters();
      return new Promise<void>((resolve) => {
        if (!running) resolve();
        else waiters.push(resolve);
      });
    },
  };
}
