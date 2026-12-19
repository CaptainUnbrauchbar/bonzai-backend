// The retention of the files of ended jobs (to-do `server-job-file-retention`): which uploaded `.gcode.3mf` files
// stay on the disk once their jobs have ended, and the clean-up that removes the others. No Hono.
// docs/QUEUE.md, "The files of ended jobs".
//
// The rule, by the jobs that reference a file (a job queued again shares the file of the ended one):
// - a file of a job that is queued or active (uploading, starting, printing, paused) is never touched, nor the file of
//   the job whose print is on the plate (`plate.last_job_id`, until the plate is confirmed);
// - of the ended jobs (completed, failed, cancelled), the newest `keep` keep their files, older ones lose them;
// - the kept files of ended jobs take at most `maxBytes` together: above that the oldest go first.
// A file counts by its newest ended job. The job row and its thumbnail stay; the job shows `has_file: false` and
// cannot be queued again. Nothing here changes a job.
//
// This is the one piece of the bridge that deletes by itself, so it trusts no stored path: it stats and removes only
// a path that is exactly `files/<one file name>` – no `..`, no further separator –, whose file is a regular file
// (not a link) and whose real path lies in the real `files` folder. Any other path of an ended job is never touched
// and logged once by its job id. Live files are compared by their normalised path, so an alias such as
// `files/../files/<name>` still protects the file.
//
// It runs at the start of the bridge and then every hour, not while a job is being uploaded or started (it waits for
// the next round then). A run is synchronous, and each deletion runs in a write transaction of the database that asks
// once more whether a live job uses the file: a second process on the same data folder cannot queue a copy of the job
// between that check and the deletion (its requeue waits for the lock and then finds the file gone). A file that
// cannot be deleted is logged and the run goes on; a run that fails is logged, and the queue never hears of it. A
// second run right after the first changes nothing.
//
// The same round also sweeps what no job references (to-do `orphan-job-files`, `sweepOrphanFiles`): an upload is saved
// (and its thumbnail extracted) before its job row exists, so a crash in between leaves files that no row will ever
// name. A file in `files/` (`<uuid>.gcode.3mf`) or `thumbnails/` (`<uuid>.png`) that no job names – by any job, ended
// or not – and that was last written more than a day ago is removed; never a younger one, as an upload under way has no
// row yet. Only names of this form, only regular files (no links), each deletion again under the database's write lock.

import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import type { Database } from '../../db/database.ts';
import type { Logger } from '../../lib/log.ts';
import type { JobFileStore } from '../queue/files.ts';
import { isFinal } from '../queue/machine.ts';
import type { QueueService } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';

/** How often the clean-up runs after the one at the start. */
export const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/** The folder of the uploaded files, relative to the data folder. */
const FILES_FOLDER = 'files';
/** The folder of the extracted plate thumbnails, relative to the data folder. */
const THUMBNAILS_FOLDER = 'thumbnails';

/** A file that no job references is left alone for this long after it was last written (an upload has no row yet). */
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** The names the bridge gives what it stores (`files.ts`): only such a file is ever swept as an orphan. */
const ORPHAN_NAMES: Record<string, RegExp> = {
  [FILES_FOLDER]: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.gcode\.3mf$/,
  [THUMBNAILS_FOLDER]: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/,
};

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
  /** Ended jobs whose stored path is not a plain file of the `files` folder: their files are never touched. */
  skipped: number[];
  /** The files of ended jobs that stay, and their bytes. Files of queued and active jobs are not counted. */
  keptFiles: number;
  keptBytes: number;
};

/** What the disk says about a job's file: its size, `missing`, or `unsafe` (never to be touched). */
export type JobFileState = number | 'missing' | 'unsafe';

/** A stored path in the one form two jobs share a file by (`files/../files/a` and `files/a` are the same file). */
export function normalisedJobPath(relativePath: string): string {
  return posix.normalize(relativePath.replace(/\\/g, '/'));
}

/** The file name of a stored path that is exactly `files/<one file name>`; `null` for any other path. */
export function plainJobFileName(relativePath: string): string | null {
  const match = /^files\/([^/\\]+)$/.exec(relativePath);
  const name = match?.[1];
  if (name === undefined || name === '.' || name === '..') return null;
  return name;
}

/**
 * The state of a job's file on disk. Only a plain path (`plainJobFileName`) to a regular file – not a link – whose
 * real path lies in the real `files` folder has a size; a path that is not there is `missing`; anything else
 * (another folder, a link, an error of the disk) is `unsafe`.
 */
export function inspectJobFile(files: Pick<JobFileStore, 'resolvePath'>, relativePath: string): JobFileState {
  const name = plainJobFileName(relativePath);
  if (name === null) return 'unsafe';
  try {
    const folder = files.resolvePath(FILES_FOLDER);
    const full = join(folder, name);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (!stat.isFile()) return 'unsafe';
    if (dirname(realpathSync(full)) !== realpathSync(folder)) return 'unsafe';
    return stat.size;
  } catch {
    return 'unsafe';
  }
}

/** Whether a job's file is still stored on the bridge, as a plain file of the `files` folder. */
export function hasStoredFile(files: Pick<JobFileStore, 'resolvePath'>, relativePath: string): boolean {
  return typeof inspectJobFile(files, relativePath) === 'number';
}

/** The ended jobs, the newest first: by the time they ended (their last change for a row without one), then by id. */
function newestFirst(a: JobRecord, b: JobRecord): number {
  const endedA = a.finishedAt ?? a.updatedAt;
  const endedB = b.finishedAt ?? b.updatedAt;
  if (endedA !== endedB) return endedA < endedB ? 1 : -1;
  return b.id - a.id;
}

/**
 * Which files the rule lets go. Pure: `inspect` answers what the disk says about a stored path. A file that is gone
 * is neither kept nor removed, so a second plan after the removal removes nothing. `plateJobId`: the job whose print
 * is on the plate; its file counts as live.
 */
export function planFileRetention(
  jobs: readonly JobRecord[],
  inspect: (filePath: string) => JobFileState,
  limits: RetentionLimits,
  plateJobId: number | null = null,
): RetentionPlan {
  const live = new Set(
    jobs
      .filter((job) => !isFinal(job.status) || job.id === plateJobId)
      .map((job) => normalisedJobPath(job.filePath)),
  );
  const ended = jobs.filter((job) => isFinal(job.status)).sort(newestFirst);

  // Each file once, by its normalised path, at the place of its newest ended job.
  const byFile = new Map<string, { filename: string; jobIds: number[]; rank: number; plain: boolean }>();
  ended.forEach((job, rank) => {
    const key = normalisedJobPath(job.filePath);
    const plain = plainJobFileName(job.filePath) !== null && job.filePath === key;
    const entry = byFile.get(key);
    if (entry) {
      entry.jobIds.push(job.id);
      entry.plain &&= plain;
    } else byFile.set(key, { filename: job.filename, jobIds: [job.id], rank, plain });
  });

  const remove: RetiredFile[] = [];
  const skipped: number[] = [];
  let keptFiles = 0;
  let keptBytes = 0;
  // Once the kept files reach the cap, this file and every older one go.
  let full = false;
  for (const [filePath, { filename, jobIds, rank, plain }] of byFile) {
    if (live.has(filePath)) continue;
    const state = plain ? inspect(filePath) : 'unsafe';
    if (state === 'unsafe') {
      skipped.push(...jobIds);
      continue;
    }
    if (state === 'missing') continue;
    const newEnough = rank < limits.keep;
    if (newEnough && !full && keptBytes + state <= limits.maxBytes) {
      keptFiles += 1;
      keptBytes += state;
      continue;
    }
    if (newEnough) full = true;
    remove.push({ filePath, filename, jobIds, bytes: state });
  }
  return { remove, skipped, keptFiles, keptBytes };
}

export type RetentionRun = {
  removed: number;
  removedBytes: number;
  /** Files the rule let go that could not be deleted; tried again at the next run. */
  failed: number;
  keptFiles: number;
  keptBytes: number;
};

export type OrphanSweep = {
  /** Files that no job references and that were last written more than a day ago, removed. */
  removed: number;
  removedBytes: number;
  /** Files of that kind that could not be deleted; tried again at the next round. */
  failed: number;
};

export type JobFileRetentionDeps = {
  queue: Pick<QueueService, 'jobs' | 'activeJob' | 'plate'>;
  /** The queue's database: each deletion asks it once more, under its write lock, whether a live job uses the file. */
  db: Database;
  files: Pick<JobFileStore, 'resolvePath' | 'removeFile'>;
  limits: RetentionLimits;
  log: Logger;
  /** Default: every hour. */
  intervalMs?: number;
  /** The clock for the age of a file without a job, in milliseconds (default `Date.now`). */
  now?: () => number;
  /**
   * Told after a run that removed a file: the jobs show `has_file: false` from then on, which no change of the queue
   * tells (the live feed's queue revision, to-do `live-queue-message`).
   */
  onRemoved?: () => void;
};

export type JobFileRetention = {
  /** One clean-up now; `null` when it waits because a job is being uploaded or started. */
  run(): RetentionRun | null;
  /** Removes the files and thumbnails that no job references and that are older than a day. */
  sweepOrphans(): OrphanSweep;
  /** Runs once now and then every `intervalMs`. Never throws. */
  start(): void;
  stop(): void;
};

export function createJobFileRetention({
  queue,
  db,
  files,
  limits,
  log,
  intervalMs = RETENTION_INTERVAL_MS,
  now = Date.now,
  onRemoved,
}: JobFileRetentionDeps): JobFileRetention {
  let timer: ReturnType<typeof setInterval> | null = null;
  /** Ended jobs with a path that is never touched, logged once each. */
  const reportedSkipped = new Set<number>();

  /** Whether a live job, or the job on the plate, uses the file: read inside the deletion's write transaction. */
  const usedNow = (filePath: string): boolean =>
    db
      .all<{ file_path: string }>(
        `SELECT file_path FROM jobs
         WHERE status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
            OR id = (SELECT last_job_id FROM plate WHERE id = 1)`,
      )
      .some((row) => normalisedJobPath(row.file_path) === filePath);

  const run = (): RetentionRun | null => {
    const active = queue.activeJob();
    if (active && (active.status === 'UPLOADING' || active.status === 'STARTING')) {
      log.debug('The clean-up of the files of ended jobs waits: a job is being started', { job: active.id });
      return null;
    }
    const plan = planFileRetention(
      queue.jobs(),
      (filePath) => inspectJobFile(files, filePath),
      limits,
      queue.plate().lastJobId,
    );
    for (const job of plan.skipped) {
      if (reportedSkipped.has(job)) continue;
      reportedSkipped.add(job);
      log.warn('The file of an ended job is not a plain file of the files folder: it is never removed', {
        job,
      });
    }
    let removed = 0;
    let removedBytes = 0;
    let failed = 0;
    for (const file of plan.remove) {
      try {
        const done = db.transaction(() => {
          if (usedNow(file.filePath) || typeof inspectJobFile(files, file.filePath) !== 'number')
            return false;
          files.removeFile(file.filePath);
          return true;
        });
        if (!done) continue;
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
    if (removed > 0) onRemoved?.();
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

  /** Every file and thumbnail a job names (any job, ended or not), by its normalised path. */
  const referenced = (): Set<string> => {
    const paths = new Set<string>();
    for (const row of db.all<{ file_path: string; thumbnail_path: string | null }>(
      'SELECT file_path, thumbnail_path FROM jobs',
    )) {
      paths.add(normalisedJobPath(row.file_path));
      if (row.thumbnail_path) paths.add(normalisedJobPath(row.thumbnail_path));
    }
    return paths;
  };

  /** The names in a folder of the data folder that a sweep may look at: plain, of the bridge's form, and old. */
  const staleCandidates = (folder: string): { name: string; bytes: number }[] => {
    const pattern = ORPHAN_NAMES[folder];
    if (!pattern) return [];
    let names: string[];
    try {
      names = readdirSync(files.resolvePath(folder));
    } catch {
      return []; // no folder yet: nothing was ever stored
    }
    const oldest = now() - ORPHAN_MIN_AGE_MS;
    const found: { name: string; bytes: number }[] = [];
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const stat = lstatSync(join(files.resolvePath(folder), name), { throwIfNoEntry: false });
      if (stat?.isFile() && stat.mtimeMs < oldest) found.push({ name, bytes: stat.size });
    }
    return found;
  };

  const sweepOrphans = (): OrphanSweep => {
    let removed = 0;
    let removedBytes = 0;
    let failed = 0;
    for (const folder of [FILES_FOLDER, THUMBNAILS_FOLDER]) {
      const named = referenced();
      for (const { name, bytes } of staleCandidates(folder)) {
        const relative = `${folder}/${name}`;
        if (named.has(relative)) continue;
        try {
          // Asked once more under the write lock, with the age: a job queued or an upload saved meanwhile counts.
          const done = db.transaction(() => {
            if (referenced().has(relative)) return false;
            const stat = lstatSync(files.resolvePath(relative), { throwIfNoEntry: false });
            if (!stat?.isFile() || stat.mtimeMs >= now() - ORPHAN_MIN_AGE_MS) return false;
            files.removeFile(relative);
            return true;
          });
          if (!done) continue;
          removed += 1;
          removedBytes += bytes;
          log.info('Removed a stored file that no job references', { folder, file: name, bytes });
        } catch (error) {
          failed += 1;
          log.warn(
            'A stored file that no job references could not be removed; tried again at the next clean-up',
            {
              folder,
              file: name,
              code: (error as NodeJS.ErrnoException).code ?? null,
            },
          );
        }
      }
    }
    if (removed > 0 || failed > 0) {
      log.info('Swept the files that no job references', {
        removed,
        removed_bytes: removedBytes,
        failed,
      });
    }
    return { removed, removedBytes, failed };
  };

  /** A round whose failure goes to the log only: the clean-up never stands in the way of the bridge. */
  const safeRun = (): void => {
    try {
      run();
    } catch (error) {
      log.error('The clean-up of the files of ended jobs failed; the bridge goes on', { err: error });
    }
    try {
      sweepOrphans();
    } catch (error) {
      log.error('The sweep of the files that no job references failed; the bridge goes on', { err: error });
    }
  };

  return {
    run,
    sweepOrphans,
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
