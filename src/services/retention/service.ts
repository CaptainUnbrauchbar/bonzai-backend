// The retention of the files of ended jobs (to-do `server-job-file-retention`): which uploaded `.gcode.3mf` files
// stay on the disk once their jobs have ended, and the clean-up that removes the others. No Hono.
// docs/QUEUE.md, "The files of ended jobs".
//
// The rule, by the jobs that reference a file (a job queued again shares the file of the ended one):
// - a file of a job that is queued or active (uploading, starting, printing, paused) is never touched;
// - of the ended jobs (completed, failed, cancelled), the newest `keep` keep their files, older ones lose them;
// - the kept files of ended jobs take at most `maxBytes` together: above that the oldest go first.
// A file counts by its newest ended job. The job row and its thumbnail stay; the job shows `has_file: false` and
// cannot be queued again. Nothing here changes a job.
//
// It runs at the start of the bridge and then every hour, not while a job is being uploaded or started (it waits for
// the next round then). A run is synchronous – the list of jobs, the sizes on disk and the deletions – so no request
// comes between its decision and its deletions. A file that cannot be deleted is logged and the run goes on; a run
// that fails is logged, and the queue never hears of it. A second run right after the first changes nothing.

import { statSync } from 'node:fs';
import type { Logger } from '../../lib/log.ts';
import type { JobFileStore } from '../queue/files.ts';
import { isFinal } from '../queue/machine.ts';
import type { QueueService } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';

/** How often the clean-up runs after the one at the start. */
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

export type RetentionLimits = {
  /** How many of the newest ended jobs keep their files. */
  keep: number;
  /** How many bytes the kept files of ended jobs take at most together. */
  maxBytes: number;
};

/** A file the rule lets go, with the ended jobs that reference it. */
export type RetiredFile = { filePath: string; filename: string; jobIds: number[]; bytes: number };

export type RetentionPlan = {
  /** The files to remove, the newest first. */
  remove: RetiredFile[];
  /** The files of ended jobs that stay, and their bytes. Files of queued and active jobs are not counted. */
  keptFiles: number;
  keptBytes: number;
};

/** The size of a stored job file in bytes; `null` when it is not there (or not a plain file inside the data folder). */
export function storedFileSize(
  files: Pick<JobFileStore, 'resolvePath'>,
  relativePath: string,
): number | null {
  try {
    const stat = statSync(files.resolvePath(relativePath));
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** Whether a job's file is still stored on the bridge. */
export function hasStoredFile(files: Pick<JobFileStore, 'resolvePath'>, relativePath: string): boolean {
  return storedFileSize(files, relativePath) !== null;
}

/** The ended jobs, the newest first: by the time they ended (their last change for a row without one), then by id. */
function newestFirst(a: JobRecord, b: JobRecord): number {
  const endedA = a.finishedAt ?? a.updatedAt;
  const endedB = b.finishedAt ?? b.updatedAt;
  if (endedA !== endedB) return endedA < endedB ? 1 : -1;
  return b.id - a.id;
}

/**
 * Which files the rule lets go. Pure: `sizeOf` answers the size of a stored file, or `null` when it is gone – a
 * file that is gone is neither kept nor removed, so a second plan after the removal removes nothing.
 */
export function planFileRetention(
  jobs: readonly JobRecord[],
  sizeOf: (filePath: string) => number | null,
  limits: RetentionLimits,
): RetentionPlan {
  const live = new Set(jobs.filter((job) => !isFinal(job.status)).map((job) => job.filePath));
  const ended = jobs.filter((job) => isFinal(job.status)).sort(newestFirst);

  // Each file once, at the place of its newest ended job.
  const byFile = new Map<string, { filename: string; jobIds: number[]; rank: number }>();
  ended.forEach((job, rank) => {
    if (live.has(job.filePath)) return;
    const entry = byFile.get(job.filePath);
    if (entry) entry.jobIds.push(job.id);
    else byFile.set(job.filePath, { filename: job.filename, jobIds: [job.id], rank });
  });

  const remove: RetiredFile[] = [];
  let keptFiles = 0;
  let keptBytes = 0;
  // Once the kept files reach the cap, this file and every older one go.
  let full = false;
  for (const [filePath, { filename, jobIds, rank }] of byFile) {
    const bytes = sizeOf(filePath);
    if (bytes === null) continue;
    const newEnough = rank < limits.keep;
    if (newEnough && !full && keptBytes + bytes <= limits.maxBytes) {
      keptFiles += 1;
      keptBytes += bytes;
      continue;
    }
    if (newEnough) full = true;
    remove.push({ filePath, filename, jobIds, bytes });
  }
  return { remove, keptFiles, keptBytes };
}

export type RetentionRun = {
  removed: number;
  removedBytes: number;
  /** Files the rule let go that could not be deleted; tried again at the next run. */
  failed: number;
  keptFiles: number;
  keptBytes: number;
};

export type JobFileRetentionDeps = {
  queue: Pick<QueueService, 'jobs' | 'activeJob'>;
  files: Pick<JobFileStore, 'resolvePath' | 'removeFile'>;
  limits: RetentionLimits;
  log: Logger;
  /** Default: every hour. */
  intervalMs?: number;
};

export type JobFileRetention = {
  /** One clean-up now; `null` when it waits because a job is being uploaded or started. */
  run(): RetentionRun | null;
  /** Runs once now and then every `intervalMs`. Never throws. */
  start(): void;
  stop(): void;
};

export function createJobFileRetention({
  queue,
  files,
  limits,
  log,
  intervalMs = RETENTION_INTERVAL_MS,
}: JobFileRetentionDeps): JobFileRetention {
  let timer: ReturnType<typeof setInterval> | null = null;

  const run = (): RetentionRun | null => {
    const active = queue.activeJob();
    if (active && (active.status === 'UPLOADING' || active.status === 'STARTING')) {
      log.debug('The clean-up of the files of ended jobs waits: a job is being started', { job: active.id });
      return null;
    }
    const plan = planFileRetention(queue.jobs(), (filePath) => storedFileSize(files, filePath), limits);
    let removed = 0;
    let removedBytes = 0;
    let failed = 0;
    for (const file of plan.remove) {
      try {
        files.removeFile(file.filePath);
        removed += 1;
        removedBytes += file.bytes;
        log.info('Removed the file of an ended job', {
          jobs: file.jobIds,
          file: file.filename,
          bytes: file.bytes,
        });
      } catch (error) {
        failed += 1;
        log.warn('The file of an ended job could not be removed; tried again at the next clean-up', {
          jobs: file.jobIds,
          file: file.filename,
          code: (error as NodeJS.ErrnoException).code ?? null,
        });
      }
    }
    if (removed > 0 || failed > 0) {
      log.info('Cleaned up the files of ended jobs', {
        removed,
        removed_bytes: removedBytes,
        failed,
        kept: plan.keptFiles,
        kept_bytes: plan.keptBytes,
      });
    }
    return { removed, removedBytes, failed, keptFiles: plan.keptFiles, keptBytes: plan.keptBytes };
  };

  /** A run whose failure goes to the log only: the clean-up never stands in the way of the bridge. */
  const safeRun = (): void => {
    try {
      run();
    } catch (error) {
      log.error('The clean-up of the files of ended jobs failed; the bridge goes on', { err: error });
    }
  };

  return {
    run,
    start: () => {
      if (timer) return;
      safeRun();
      timer = setInterval(safeRun, intervalMs);
      timer.unref?.();
    },
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
