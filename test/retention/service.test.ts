import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import type { JobStatus } from '../../src/services/queue/machine.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { EMPTY_JOB_METADATA, type JobRecord } from '../../src/services/queue/store.ts';
import {
  createJobFileRetention,
  ORPHAN_MIN_AGE_MS,
  hasStoredFile,
  inspectJobFile,
  planFileRetention,
} from '../../src/services/retention/service.ts';
import { DEFAULT_PRINT_OPTIONS } from '../../src/shared/control.ts';
import { capturingLogger } from '../helpers.ts';
import { jobFiles, tickingClock } from '../queue/ended-jobs.ts';

/** A job as the plan sees it; `ended` is its end time (or its last change, for a job that has not ended). */
function job(id: number, status: JobStatus, file: string, ended: string | null = null): JobRecord {
  return {
    ...EMPTY_JOB_METADATA,
    id,
    requestId: null,
    filamentOverrides: [],
    printOptions: DEFAULT_PRINT_OPTIONS,
    powerOffAfter: false,
    printError: null,
    printErrorHms: [],
    filename: `${file}.gcode.3mf`,
    filePath: `files/${file}.gcode.3mf`,
    plate: 1,
    status,
    queuePosition: status === 'QUEUED' ? id : null,
    onHold: true,
    preflight: 'pending',
    printRef: null,
    cancelRequested: false,
    failureReason: status === 'FAILED' ? 'print_failed' : null,
    holdReason: null,
    outcome: null,
    requeuedFrom: null,
    printMapping: null,
    preflightResult: null,
    remoteName: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: ended ?? '2026-12-01T00:00:00Z',
    startedAt: null,
    finishedAt: ended,
  };
}

const at = (minute: number) => `2026-12-18T10:${String(minute).padStart(2, '0')}:00Z`;
const removedNames = (plan: ReturnType<typeof planFileRetention>) => plan.remove.map((file) => file.filename);

describe('planFileRetention', () => {
  const sizes =
    (bytes = 100) =>
    () =>
      bytes;

  it('never touches the file of a queued or active job, however old, also with nothing to keep', () => {
    const jobs = [
      job(1, 'QUEUED', 'queued'),
      job(2, 'UPLOADING', 'uploading'),
      job(3, 'STARTING', 'starting'),
      job(4, 'PRINTING', 'printing'),
      job(5, 'PAUSED', 'paused'),
      job(6, 'COMPLETED', 'completed', at(1)),
      job(7, 'FAILED', 'failed', at(2)),
      job(8, 'CANCELLED', 'cancelled', at(3)),
    ];

    const plan = planFileRetention(jobs, sizes(), { keep: 0, maxBytes: 0 });

    expect(removedNames(plan).sort()).toEqual([
      'cancelled.gcode.3mf',
      'completed.gcode.3mf',
      'failed.gcode.3mf',
    ]);
    expect(plan).toMatchObject({ keptFiles: 0, keptBytes: 0 });
  });

  it('keeps the files of the newest ended jobs by their end, and lets the older ones go', () => {
    // Ids out of the order of the ends: the end decides.
    const jobs = [
      job(1, 'COMPLETED', 'a', at(5)),
      job(2, 'FAILED', 'b', at(1)),
      job(3, 'CANCELLED', 'c', at(4)),
      job(4, 'COMPLETED', 'd', at(2)),
      job(5, 'COMPLETED', 'e', at(3)),
    ];

    const plan = planFileRetention(jobs, sizes(), { keep: 3, maxBytes: 10_000 });

    expect(removedNames(plan)).toEqual(['d.gcode.3mf', 'b.gcode.3mf']);
    expect(plan).toMatchObject({ keptFiles: 3, keptBytes: 300 });
  });

  it('keeps the newest files within the size cap and lets the oldest go first', () => {
    const jobs = [1, 2, 3, 4, 5].map((n) => job(n, 'COMPLETED', `f${n}`, at(n)));

    // 250 bytes allowed: the two newest (f5, f4) fit, f3 would pass the cap; f3 and everything older go.
    const plan = planFileRetention(jobs, sizes(100), { keep: 100, maxBytes: 250 });

    expect(removedNames(plan)).toEqual(['f3.gcode.3mf', 'f2.gcode.3mf', 'f1.gcode.3mf']);
    expect(plan).toMatchObject({ keptFiles: 2, keptBytes: 200 });
  });

  it('keeps a shared file while any job that shares it is queued, and counts it by its newest ended job', () => {
    const jobs = [
      // `old` ended long ago, but a copy of it waits in the queue again.
      job(1, 'COMPLETED', 'old', at(1)),
      job(9, 'QUEUED', 'old'),
      // `twice` ended first long ago, and again as the newest job.
      job(2, 'FAILED', 'twice', at(2)),
      job(3, 'COMPLETED', 'middle', at(3)),
      job(4, 'COMPLETED', 'twice', at(9)),
    ];

    const plan = planFileRetention(jobs, sizes(), { keep: 1, maxBytes: 10_000 });

    expect(plan.remove).toEqual([
      { filePath: 'files/middle.gcode.3mf', filename: 'middle.gcode.3mf', jobIds: [3], bytes: 100 },
    ]);
    expect(plan).toMatchObject({ keptFiles: 1, keptBytes: 100 });
  });

  it('neither keeps nor removes a file that is gone, so that a second plan after the removal removes nothing', () => {
    const jobs = [1, 2, 3, 4].map((n) => job(n, 'COMPLETED', `f${n}`, at(n)));
    const present = new Set(jobs.map((j) => j.filePath));
    const sizeOf = (path: string) => (present.has(path) ? 100 : ('missing' as const));
    present.delete('files/f4.gcode.3mf');

    const first = planFileRetention(jobs, sizeOf, { keep: 2, maxBytes: 10_000 });
    // f4, the newest, went behind the bridge's back: it still takes one of the two places, f3 the other.
    expect(removedNames(first)).toEqual(['f2.gcode.3mf', 'f1.gcode.3mf']);
    expect(first).toMatchObject({ keptFiles: 1, keptBytes: 100 });

    for (const file of first.remove) present.delete(file.filePath);
    expect(planFileRetention(jobs, sizeOf, { keep: 2, maxBytes: 10_000 })).toEqual({
      remove: [],
      skipped: [],
      keptFiles: 1,
      keptBytes: 100,
    });
  });
});

describe('the clean-up of the files of ended jobs', () => {
  let dataDir: string;
  let db: Database;
  let queue: QueueService;
  let files: JobFileStore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'bonzai-retention-'));
    db = openDatabase(':memory:');
    migrate(db);
    queue = createQueueService({ db, log: silentLogger, now: tickingClock() });
    files = createJobFileStore(dataDir);
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('keeps live files and the newest ended ones, by count and by size; a second run changes nothing', () => {
    const jobs = jobFiles(queue, dataDir);
    // Seven ended jobs, oldest first, in every way a job can end; the newest ones are larger.
    const endings = [
      'COMPLETED',
      'FAILED',
      'CANCELLED',
      'COMPLETED',
      'FAILED',
      'CANCELLED',
      'COMPLETED',
    ] as const;
    const ended = endings.map((ending, n) => jobs.end(jobs.add(`ended${n}`, n < 5 ? 1000 : 3000).id, ending));
    // A queued job, and an active one, both with files older than every ended one would be.
    const queued = jobs.add('queued', 5000);
    const printing = jobs.start(jobs.add('printing', 5000).id);
    expect(printing.status).toBe('PRINTING');

    const { log, lines } = capturingLogger('info');
    // Four ended jobs keep their files, at most 7000 bytes together: ended6 (3000), ended5 (3000), ended4 (1000).
    const retention = createJobFileRetention({ queue, db, files, limits: { keep: 4, maxBytes: 7000 }, log });

    expect(retention.run()).toEqual({
      removed: 4,
      removedBytes: 4000,
      failed: 0,
      keptFiles: 3,
      keptBytes: 7000,
    });
    expect(['ended0', 'ended1', 'ended2', 'ended3'].map(jobs.stored)).toEqual([false, false, false, false]);
    expect(['ended4', 'ended5', 'ended6', 'queued', 'printing'].map(jobs.stored)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    // The rows stay, as they were.
    expect(queue.jobs()).toHaveLength(9);
    expect(queue.job(ended[0]!.id)).toEqual(ended[0]);
    expect(queue.job(queued.id).status).toBe('QUEUED');
    // Logged: each file by its jobs and name, and the counts; never a path.
    expect(lines.filter((line) => line.msg === 'Removed the file of an ended job')).toEqual([
      expect.objectContaining({ jobs: [ended[3]!.id], file: 'ended3.gcode.3mf', bytes: 1000 }),
      expect.objectContaining({ jobs: [ended[2]!.id], file: 'ended2.gcode.3mf', bytes: 1000 }),
      expect.objectContaining({ jobs: [ended[1]!.id], file: 'ended1.gcode.3mf', bytes: 1000 }),
      expect.objectContaining({ jobs: [ended[0]!.id], file: 'ended0.gcode.3mf', bytes: 1000 }),
    ]);
    expect(lines.find((line) => line.msg === 'Cleaned up the files of ended jobs')).toMatchObject({
      removed: 4,
      removed_bytes: 4000,
      failed: 0,
      kept: 3,
      kept_bytes: 7000,
    });
    expect(JSON.stringify(lines)).not.toContain(dataDir);

    lines.length = 0;
    expect(retention.run()).toEqual({
      removed: 0,
      removedBytes: 0,
      failed: 0,
      keptFiles: 3,
      keptBytes: 7000,
    });
    expect(lines).toEqual([]);
  });

  it('waits while a job is being uploaded or started, and removes nothing then', () => {
    const jobs = jobFiles(queue, dataDir);
    const old = jobs.end(jobs.add('old').id, 'COMPLETED');
    const next = jobs.add('next');
    const retention = createJobFileRetention({
      queue,
      db,
      files,
      limits: { keep: 0, maxBytes: 1 },
      log: silentLogger,
    });

    queue.setPreflight(next.id, 'passed');
    queue.release(next.id);
    queue.printerObserved({ at: 999_000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    queue.beginStart();
    expect(queue.job(next.id).status).toBe('UPLOADING');
    expect(retention.run()).toBeNull();

    queue.startSent(next.id, 'task-next');
    expect(queue.job(next.id).status).toBe('STARTING');
    expect(retention.run()).toBeNull();
    expect(jobs.stored('old')).toBe(true);

    queue.printerObserved({ at: 1_000_000, connected: true, gcodeState: 'RUNNING', printRef: 'task-next' });
    expect(retention.run()).toMatchObject({ removed: 1 });
    expect(jobs.stored('old')).toBe(false);
    expect(queue.job(old.id).status).toBe('COMPLETED');
  });

  it('logs a file it cannot delete and goes on with the others; the queue never hears of it', () => {
    const jobs = jobFiles(queue, dataDir);
    jobs.end(jobs.add('stuck').id, 'COMPLETED');
    jobs.end(jobs.add('loose').id, 'COMPLETED');
    jobs.clearPlate();
    const { log, lines } = capturingLogger('info');
    const stubborn: JobFileStore = {
      ...files,
      removeFile: (path) => {
        if (path.includes('stuck'))
          throw Object.assign(new Error(`EBUSY: ${join(dataDir, path)}`), { code: 'EBUSY' });
        files.removeFile(path);
      },
    };
    const retention = createJobFileRetention({
      queue,
      db,
      files: stubborn,
      limits: { keep: 0, maxBytes: 1 },
      log,
    });

    expect(retention.run()).toMatchObject({ removed: 1, failed: 1 });
    expect(jobs.stored('loose')).toBe(false);
    expect(jobs.stored('stuck')).toBe(true);
    expect(lines.find((line) => line.level === 'warn')).toMatchObject({
      file: 'stuck.gcode.3mf',
      code: 'EBUSY',
    });
    expect(JSON.stringify(lines)).not.toContain(dataDir);
  });

  it('runs at the start and every hour, and a run that fails is logged without stopping the timer', () => {
    vi.useFakeTimers();
    const jobs = jobFiles(queue, dataDir);
    jobs.end(jobs.add('first').id, 'COMPLETED');
    jobs.clearPlate();
    const { log, lines } = capturingLogger('info');
    let broken = true;
    const flaky: QueueService = {
      ...queue,
      jobs: () => {
        if (broken) throw new Error('database is locked');
        return queue.jobs();
      },
    };
    const retention = createJobFileRetention({
      queue: flaky,
      db,
      files,
      limits: { keep: 0, maxBytes: 1 },
      log,
    });

    expect(() => retention.start()).not.toThrow();
    expect(lines.find((line) => line.level === 'error')?.msg).toBe(
      'The clean-up of the files of ended jobs failed; the bridge goes on',
    );
    expect(jobs.stored('first')).toBe(true);

    broken = false;
    vi.advanceTimersByTime(60 * 60 * 1000 - 1);
    expect(jobs.stored('first')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(jobs.stored('first')).toBe(false);

    retention.stop();
    jobs.end(jobs.add('second').id, 'COMPLETED');
    jobs.clearPlate();
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    expect(jobs.stored('second')).toBe(true);
  });

  it('tells whether a job file is stored, and refuses paths outside the data folder', () => {
    const jobs = jobFiles(queue, dataDir);
    jobs.add('here', 1234);

    expect(inspectJobFile(files, 'files/here.gcode.3mf')).toBe(1234);
    expect(inspectJobFile(files, 'files/gone.gcode.3mf')).toBe('missing');
    expect(hasStoredFile(files, 'files/here.gcode.3mf')).toBe(true);
    expect(hasStoredFile(files, 'files/gone.gcode.3mf')).toBe(false);
    expect(hasStoredFile(files, 'files')).toBe(false);
    expect(hasStoredFile(files, '../outside.gcode.3mf')).toBe(false);
  });
});

describe('paths the clean-up never trusts, and races it must not lose', () => {
  let dataDir: string;
  let outside: string;
  let db: Database;
  let queue: QueueService;
  let files: JobFileStore;
  let jobs: ReturnType<typeof jobFiles>;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'bonzai-retention-paths-'));
    outside = mkdtempSync(join(tmpdir(), 'bonzai-retention-outside-'));
    db = openDatabase(':memory:');
    migrate(db);
    files = createJobFileStore(dataDir);
    queue = createQueueService({
      db,
      log: silentLogger,
      now: tickingClock(),
      fileAvailable: (filePath) => hasStoredFile(files, filePath),
    });
    jobs = jobFiles(queue, dataDir);
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  /** A file at `relative` under `folder`. */
  const put = (folder: string, relative: string) => {
    const full = join(folder, relative.replace(/\\/g, '/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, 'keep me');
    return full;
  };

  /** An ended job whose row names `filePath`, as no code path writes one but a hand-made row could. */
  const endedWithPath = (filePath: string) => {
    const job = queue.add({ filename: 'odd.gcode.3mf', filePath, plate: 1 });
    jobs.end(job.id, 'COMPLETED');
    jobs.clearPlate();
    return job;
  };

  const cleanUp = (log = silentLogger) =>
    createJobFileRetention({ queue, db, files, limits: { keep: 0, maxBytes: 1 }, log }).run();

  it.each([
    'bridge.sqlite',
    'thumbnails/x.png',
    '../outside.gcode.3mf',
    'files/sub/deep.gcode.3mf',
    'files\\x.gcode.3mf',
  ])('never touches an ended job whose path is not a plain file of the files folder: %s', (filePath) => {
    const full = put(dataDir, filePath);
    const job = endedWithPath(filePath);
    const { log, lines } = capturingLogger('info');

    try {
      expect(cleanUp(log)).toMatchObject({ removed: 0, failed: 0 });
      expect(existsSync(full)).toBe(true);
    } finally {
      rmSync(full, { force: true });
    }
    expect(lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'The file of an ended job is not a plain file of the files folder: it is never removed',
        job: job.id,
      }),
    ]);
    expect(JSON.stringify(lines)).not.toContain(filePath);
    expect(hasStoredFile(files, filePath)).toBe(false);
  });

  it('logs a skipped job once, not every round', () => {
    put(dataDir, 'bridge.sqlite');
    endedWithPath('bridge.sqlite');
    const { log, lines } = capturingLogger('info');
    const retention = createJobFileRetention({ queue, db, files, limits: { keep: 0, maxBytes: 1 }, log });

    retention.run();
    retention.run();
    expect(lines.filter((line) => line.level === 'warn')).toHaveLength(1);
  });

  it('keeps the file of a queued job that an ended job names by an alias, either way round', () => {
    // The ended row names the live file through `..`; the queued job by its plain path.
    jobs.add('live');
    endedWithPath('files/../files/live.gcode.3mf');
    // The ended row names the plain path; the queued job an alias of it.
    put(dataDir, 'files/other.gcode.3mf');
    queue.add({ filename: 'other.gcode.3mf', filePath: 'files/./other.gcode.3mf', plate: 1 });
    endedWithPath('files/other.gcode.3mf');

    expect(cleanUp()).toMatchObject({ removed: 0 });
    expect(jobs.stored('live')).toBe(true);
    expect(existsSync(join(dataDir, 'files', 'other.gcode.3mf'))).toBe(true);
  });

  it('never follows a junction or a link out of the files folder', () => {
    const victim = put(outside, 'victim.gcode.3mf');
    mkdirSync(join(dataDir, 'files'), { recursive: true });
    // A junction inside the files folder to a folder outside the data folder (needs no rights on Windows).
    symlinkSync(outside, join(dataDir, 'files', 'j'), 'junction');
    endedWithPath('files/j/victim.gcode.3mf');
    // A junction with the name of a job file.
    symlinkSync(outside, join(dataDir, 'files', 'dir.gcode.3mf'), 'junction');
    endedWithPath('files/dir.gcode.3mf');
    // A link to a file outside, where the system lets a test make one.
    let fileLink = false;
    try {
      symlinkSync(victim, join(dataDir, 'files', 'link.gcode.3mf'), 'file');
      fileLink = true;
      endedWithPath('files/link.gcode.3mf');
    } catch {
      // Windows without the right to create symbolic links: the junctions above stand for it.
    }

    expect(cleanUp()).toMatchObject({ removed: 0 });
    expect(existsSync(victim)).toBe(true);
    expect(existsSync(join(dataDir, 'files', 'j'))).toBe(true);
    expect(existsSync(join(dataDir, 'files', 'dir.gcode.3mf'))).toBe(true);
    if (fileLink) expect(existsSync(join(dataDir, 'files', 'link.gcode.3mf'))).toBe(true);
    expect(inspectJobFile(files, 'files/dir.gcode.3mf')).toBe('unsafe');
  });

  it('keeps the file of the job on the plate and lists it, even when a clock set back ranks it oldest', () => {
    let clock = '2026-12-18T10:00:00Z';
    const ticking = tickingClock(Date.parse('2026-12-18T10:00:00Z'));
    const clocked = createQueueService({
      db,
      log: silentLogger,
      now: () => (clock === 'ticking' ? ticking() : clock),
      fileAvailable: (filePath) => hasStoredFile(files, filePath),
    });
    queue = clocked;
    jobs = jobFiles(clocked, dataDir);
    clock = 'ticking';
    const a = jobs.end(jobs.add('a').id, 'COMPLETED');
    const b = jobs.end(jobs.add('b').id, 'COMPLETED');
    jobs.clearPlate();
    // The clock goes back an hour: the job that ends now looks older than every other one.
    clock = '2026-12-18T09:00:00Z';
    const c = jobs.end(jobs.add('c').id, 'COMPLETED');
    expect(clocked.plate().lastJobId).toBe(c.id);

    expect(clocked.jobs({ ended: 1 }).map((job) => job.id)).toEqual([b.id, c.id]);
    const retention = createJobFileRetention({
      queue,
      db,
      files,
      limits: { keep: 1, maxBytes: 1024 ** 3 },
      log: silentLogger,
    });
    expect(retention.run()).toMatchObject({ removed: 1, keptFiles: 1 });
    expect(['a', 'b', 'c'].map(jobs.stored)).toEqual([false, true, true]);
    expect(a.status).toBe('COMPLETED');

    // Once the plate is confirmed, the end time ranks it again (the choice: the time of the end, not the row id).
    jobs.clearPlate();
    expect(clocked.jobs({ ended: 1 }).map((job) => job.id)).toEqual([b.id]);
  });

  it('does not delete a file that a second process queued again between the listing and the deletion', () => {
    const file = join(dataDir, 'bridge.sqlite');
    const first = openDatabase(file);
    migrate(first);
    const available = (filePath: string) => hasStoredFile(files, filePath);
    const mine = createQueueService({
      db: first,
      log: silentLogger,
      now: tickingClock(),
      fileAvailable: available,
    });
    jobs = jobFiles(mine, dataDir);
    const old = jobs.end(jobs.add('old').id, 'COMPLETED');
    jobs.clearPlate();
    // The other process on the same data folder.
    const second = openDatabase(file);
    const theirs = createQueueService({ db: second, log: silentLogger, fileAvailable: available });
    try {
      const retention = createJobFileRetention({
        // It lists the jobs; right then the other process queues the old job again.
        queue: {
          ...mine,
          jobs: () => {
            const listed = mine.jobs();
            theirs.requeue(old.id);
            return listed;
          },
        },
        db: first,
        files,
        limits: { keep: 0, maxBytes: 1 },
        log: silentLogger,
      });

      expect(retention.run()).toMatchObject({ removed: 0, failed: 0 });
      expect(jobs.stored('old')).toBe(true);
      const copy = mine.jobs().find((job) => job.requeuedFrom === old.id);
      expect(copy?.status).toBe('QUEUED');
      expect(hasStoredFile(files, copy!.filePath)).toBe(true);
    } finally {
      second.close();
      first.close();
    }
  });
});

describe('the sweep of files that no job references', () => {
  const DAY = ORPHAN_MIN_AGE_MS;
  const NOW = Date.parse('2026-12-19T12:00:00Z');
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  let dataDir: string;
  let db: Database;
  let queue: QueueService;
  let files: JobFileStore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'bonzai-orphans-'));
    db = openDatabase(':memory:');
    migrate(db);
    queue = createQueueService({ db, log: silentLogger, now: tickingClock() });
    files = createJobFileStore(dataDir);
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  /** Writes a stored file of the bridge's form, last written `ageMs` before `NOW`. */
  const store = (folder: 'files' | 'thumbnails', name: string, ageMs: number, bytes = 10): string => {
    mkdirSync(join(dataDir, folder), { recursive: true });
    const path = join(dataDir, folder, name);
    writeFileSync(path, Buffer.alloc(bytes, 1));
    utimesSync(path, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
    return `${folder}/${name}`;
  };
  const there = (relative: string) => existsSync(join(dataDir, relative));
  const retention = (log = silentLogger) =>
    createJobFileRetention({
      queue,
      db,
      files,
      limits: { keep: 100, maxBytes: Number.MAX_SAFE_INTEGER },
      log,
      now: () => NOW,
    });

  it('removes old files and thumbnails no job names, keeps every other, and logs counts and file names only', () => {
    const named = store('files', `${uuid(1)}.gcode.3mf`, 3 * DAY);
    const namedThumb = store('thumbnails', `${uuid(2)}.png`, 3 * DAY);
    queue.add({
      filename: 'a.gcode.3mf',
      filePath: named,
      plate: 1,
      metadata: { ...EMPTY_JOB_METADATA, thumbnailPath: namedThumb },
    } as Parameters<QueueService['add']>[0]);
    const orphanFile = store('files', `${uuid(3)}.gcode.3mf`, 2 * DAY, 100);
    const orphanThumb = store('thumbnails', `${uuid(4)}.png`, 2 * DAY, 20);
    const young = store('files', `${uuid(5)}.gcode.3mf`, DAY - 60_000);
    const youngThumb = store('thumbnails', `${uuid(6)}.png`, 1000);
    const stranger = store('files', 'notes.txt', 9 * DAY);
    const { log, lines } = capturingLogger('info');

    expect(retention(log).sweepOrphans()).toEqual({ removed: 2, removedBytes: 120, failed: 0 });

    expect([orphanFile, orphanThumb].map(there)).toEqual([false, false]);
    expect([named, namedThumb, young, youngThumb, stranger].map(there)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(lines.map((line) => line.msg)).toEqual([
      'Removed a stored file that no job references',
      'Removed a stored file that no job references',
      'Swept the files that no job references',
    ]);
    expect(lines[0]).toMatchObject({ folder: 'files', file: `${uuid(3)}.gcode.3mf`, bytes: 100 });
    expect(lines[2]).toMatchObject({ removed: 2, removed_bytes: 120, failed: 0 });
    expect(JSON.stringify(lines)).not.toContain(dataDir);

    // A second sweep finds nothing and says nothing.
    lines.length = 0;
    expect(retention(log).sweepOrphans()).toEqual({ removed: 0, removedBytes: 0, failed: 0 });
    expect(lines).toEqual([]);
  });

  it('keeps the file and the thumbnail of a job of any status, also one with an alias path', () => {
    const jobs = jobFiles(queue, dataDir);
    const queued = store('files', `${uuid(1)}.gcode.3mf`, 5 * DAY);
    jobs.add('x'); // a job with a non-matching name does not matter here
    queue.add({ filename: 'q.gcode.3mf', filePath: queued, plate: 1 });
    const aliased = store('files', `${uuid(2)}.gcode.3mf`, 5 * DAY);
    const ended = queue.add({
      filename: 'e.gcode.3mf',
      filePath: `files/../${aliased}`,
      plate: 1,
    });
    jobs.end(ended.id, 'COMPLETED');
    jobs.clearPlate();

    expect(retention().sweepOrphans()).toMatchObject({ removed: 0 });
    expect(there(queued) && there(aliased)).toBe(true);
  });

  it('is part of the round: the start and every hour; a failing sweep is logged and does not stop the timer', () => {
    vi.useFakeTimers({ now: NOW });
    const orphan = store('files', `${uuid(1)}.gcode.3mf`, 2 * DAY);
    const { log, lines } = capturingLogger('info');
    const sweeper = createJobFileRetention({
      queue,
      db,
      files,
      limits: { keep: 100, maxBytes: 1 },
      log,
    });
    try {
      sweeper.start();
      expect(there(orphan)).toBe(false);
      expect(lines.map((line) => line.msg)).toContain('Swept the files that no job references');

      // The next one is an hour later and finds a new orphan.
      const next = store('files', `${uuid(2)}.gcode.3mf`, 2 * DAY);
      vi.advanceTimersByTime(60 * 60 * 1000);
      expect(there(next)).toBe(false);
    } finally {
      sweeper.stop();
      vi.useRealTimers();
    }
  });

  it('logs a file it cannot delete and goes on; never touches a link', () => {
    const stuck = store('files', `${uuid(1)}.gcode.3mf`, 2 * DAY);
    const loose = store('files', `${uuid(2)}.gcode.3mf`, 2 * DAY);
    const outside = mkdtempSync(join(tmpdir(), 'bonzai-orphans-outside-'));
    try {
      writeFileSync(join(outside, 'secret'), 'x');
      try {
        symlinkSync(join(outside, 'secret'), join(dataDir, 'files', `${uuid(3)}.gcode.3mf`));
      } catch {
        // No right to create links here: the other checks still stand.
      }
      const { log, lines } = capturingLogger('info');
      const stubborn: JobFileStore = {
        ...files,
        removeFile: (path) => {
          if (path === stuck) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          files.removeFile(path);
        },
      };
      const sweeper = createJobFileRetention({
        queue,
        db,
        files: stubborn,
        limits: { keep: 0, maxBytes: 1 },
        log,
        now: () => NOW,
      });

      expect(sweeper.sweepOrphans()).toMatchObject({ removed: 1, failed: 1 });
      expect(there(loose)).toBe(false);
      expect(there(stuck)).toBe(true);
      expect(existsSync(join(outside, 'secret'))).toBe(true);
      expect(lines.find((line) => line.level === 'warn')).toMatchObject({
        file: `${uuid(1)}.gcode.3mf`,
        code: 'EBUSY',
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('does not remove a file a job names that was added between the listing and the deletion', () => {
    const orphan = store('files', `${uuid(1)}.gcode.3mf`, 2 * DAY);
    let first = true;
    const racing: Database = Object.create(db, {
      all: {
        value: (...args: Parameters<Database['all']>) => {
          const rows = db.all(...args);
          // After the first listing a job takes the file.
          if (first) {
            first = false;
            queue.add({ filename: 'late.gcode.3mf', filePath: orphan, plate: 1 });
          }
          return rows;
        },
      },
    });
    const sweeper = createJobFileRetention({
      queue,
      db: racing,
      files,
      limits: { keep: 0, maxBytes: 1 },
      log: silentLogger,
      now: () => NOW,
    });

    expect(sweeper.sweepOrphans()).toMatchObject({ removed: 0 });
    expect(there(orphan)).toBe(true);
  });
});
