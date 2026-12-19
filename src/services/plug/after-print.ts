// Power off after the print (AP-44; the owner's decision of 2026-12-19: no automatic off by idle time on the server, a
// per-job switch instead). docs/ARCHITECTURE.md, "Smart plug".
//
// When a job with `power_off_after` ends COMPLETED – never FAILED (the error stays readable on the printer) or
// CANCELLED (a person who cancelled is there) –, this waits until the printer reports its nozzle below 50 °C, at most
// 15 minutes after the end, and then switches the plug off as a person's normal off would: never as the emergency stop
// (should the bridge judge an off an emergency by then, a new print under way, it switches nothing). Nothing is switched
// while another queue job is active or a released one waits to start ("the queue continues"), when the plug cannot be
// switched, a firmware update is running (an off is refused then), or when the job's switch was turned off meanwhile. The wait lives in memory only: a stop of the bridge
// drops it (logged). No Hono.
//
// It follows the queue through its notifications (after every change, and at every look at the printer): the job that
// was active and no longer is has ended – or gone back to the queue after a failed start, which is not COMPLETED.

import type { Logger } from '../../lib/log.ts';
import { PLUG_OFF_MAX_NOZZLE_C } from '../../shared/plug.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import type { QueueService } from '../queue/service.ts';
import { printerForSafety } from './safety.ts';
import type { PlugService } from './types.ts';

/** The longest wait for the nozzle to cool after the end; then the plug goes off all the same. */
export const AFTER_PRINT_MAX_WAIT_MS = 15 * 60_000;
/** Below this the nozzle counts as cool (the same limit as the hint `off_hot`). */
export const AFTER_PRINT_COOL_NOZZLE_C = PLUG_OFF_MAX_NOZZLE_C;
/** How often the wait looks, besides at every notification of the queue. */
export const AFTER_PRINT_CHECK_MS = 5_000;

export type OffAfterPrintDeps = {
  queue: Pick<QueueService, 'activeJob' | 'job' | 'jobs' | 'subscribe'>;
  plug: Pick<PlugService, 'status' | 'switchTo'>;
  /** The printer as it reads now. */
  reading: () => PrinterReading;
  log: Logger;
  /** Wall clock, for the age of the printer's last report. */
  now?: () => number;
  /** Monotonic clock in milliseconds, for the wait. Default `performance.now()`. */
  monotonicMs?: () => number;
};

export interface OffAfterPrint {
  /** Follows the queue from now on. */
  start(): void;
  /** Stops following; a wait under way is dropped (logged). */
  close(): void;
  /** The job whose end is being waited on, or `null`. */
  waiting(): { jobId: number } | null;
}

export function createOffAfterPrint({
  queue,
  plug,
  reading,
  log,
  now = Date.now,
  monotonicMs = () => performance.now(),
}: OffAfterPrintDeps): OffAfterPrint {
  let lastActive: number | null = null;
  let wait: { jobId: number; since: number } | null = null;
  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const drop = (msg: string, fields: Record<string, unknown> = {}): void => {
    if (!wait) return;
    log.info(msg, { job: wait.jobId, ...fields });
    wait = null;
  };

  const queueContinues = (): boolean =>
    queue.activeJob() !== null ||
    queue.jobs({ ended: 0 }).some((job) => job.status === 'QUEUED' && !job.onHold);

  function ended(jobId: number): void {
    let job;
    try {
      job = queue.job(jobId);
    } catch {
      return; // Deleted in the meantime: nothing to do.
    }
    // Back in the queue after a failed start: no end.
    if (!job.powerOffAfter || job.status === 'QUEUED') return;
    if (job.status !== 'COMPLETED') {
      log.info('Power off after the print skipped: the job did not complete', {
        job: jobId,
        status: job.status,
      });
      return;
    }
    if (wait) drop('Power off after the print dropped: another job ended');
    wait = { jobId, since: monotonicMs() };
    log.info('Power off after the print: waiting for the nozzle to cool', { job: jobId });
    look();
  }

  /** Looks whether the wait is over, and switches off then. */
  function look(): void {
    if (!wait) return;
    const { jobId, since } = wait;
    let job;
    try {
      job = queue.job(jobId);
    } catch {
      drop('Power off after the print dropped: the job is gone');
      return;
    }
    if (!job.powerOffAfter) {
      drop('Power off after the print dropped: switched off for the job');
      return;
    }
    if (queueContinues()) {
      drop('Power off after the print skipped: the queue continues');
      return;
    }
    const printer = printerForSafety(reading(), now());
    const nozzleC = printer.inSight ? printer.nozzleC : null;
    const cool = nozzleC !== null && nozzleC < AFTER_PRINT_COOL_NOZZLE_C;
    const waitedMs = monotonicMs() - since;
    if (!cool && waitedMs < AFTER_PRINT_MAX_WAIT_MS) return;

    const status = plug.status();
    if (status.switch.unavailable !== null) {
      drop('Power off after the print skipped: the plug cannot be switched', {
        reason: status.switch.unavailable,
      });
      return;
    }
    if (status.switch.off_blocked !== null) {
      drop('Power off after the print skipped: the off is refused', { reason: status.switch.off_blocked });
      return;
    }
    if (status.switch.off_hold === 'emergency') {
      drop('Power off after the print skipped: the printer may be printing again', {
        warnings: status.switch.off_warnings,
      });
      return;
    }
    if (status.state === 'off' && !status.state_stale) {
      drop('Power off after the print skipped: the plug is off already');
      return;
    }
    wait = null;
    log.info('The plug is switched off after the print', {
      job: jobId,
      nozzle_c: nozzleC,
      waited_s: Math.round(waitedMs / 1000),
      ...(cool ? {} : { reason: 'max_wait' }),
    });
    plug.switchTo('off', 'after_print').catch((error: unknown) => {
      log.warn('The off after the print was not taken', { job: jobId, err: error });
    });
  }

  function onQueue(): void {
    try {
      const active = queue.activeJob()?.id ?? null;
      const before = lastActive;
      lastActive = active;
      if (before !== null && before !== active) ended(before);
      look();
    } catch (error) {
      log.error('Power off after the print failed to look at the queue', { err: error });
    }
  }

  return {
    start() {
      if (unsubscribe) return;
      lastActive = queue.activeJob()?.id ?? null;
      unsubscribe = queue.subscribe(onQueue);
      timer = setInterval(onQueue, AFTER_PRINT_CHECK_MS);
      timer.unref?.();
    },
    close() {
      unsubscribe?.();
      unsubscribe = null;
      if (timer) clearInterval(timer);
      timer = null;
      drop('Power off after the print dropped: the bridge stops');
    },
    waiting: () => (wait ? { jobId: wait.jobId } : null),
  };
}
