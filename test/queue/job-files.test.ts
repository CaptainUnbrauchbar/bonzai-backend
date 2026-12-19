// The API around the files of ended jobs: `has_file` on every job (to-do `server-job-file-retention`), the requeue of
// a job whose file is gone and the limit on the ended jobs in the lists (to-do `requeue-missing-file`).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { createJobFileRetention, hasStoredFile } from '../../src/services/retention/service.ts';
import { JobListSchema, JobSchema, QueueOverviewSchema } from '../../src/shared/queue.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { as, testApp } from '../helpers.ts';
import { jobFiles, tickingClock } from './ended-jobs.ts';

let dataDir: string;
let db: Database;
let queue: QueueService;
let files: JobFileStore;
let app: ReturnType<typeof testApp>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bonzai-job-files-'));
  db = openDatabase(':memory:');
  migrate(db);
  files = createJobFileStore(dataDir);
  // As src/index.ts opens it: a requeue asks whether the file is still stored.
  queue = createQueueService({
    db,
    log: silentLogger,
    now: tickingClock(),
    fileAvailable: (filePath) => hasStoredFile(files, filePath),
  });
  app = testApp({}, silentLogger, undefined, { queue, jobFiles: files });
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const overview = async () =>
  QueueOverviewSchema.parse(await (await app.request('/api/queue', { headers: as('panel') })).json());

describe('has_file', () => {
  it('says whether the file is stored: false once the retention took it, while the job and its row stay', async () => {
    const jobs = jobFiles(queue, dataDir);
    const old = jobs.end(jobs.add('old').id, 'COMPLETED');
    const recent = jobs.end(jobs.add('recent').id, 'FAILED');
    const queued = jobs.add('queued');

    expect((await overview()).jobs.map((job) => [job.id, job.has_file])).toEqual([
      [queued.id, true],
      [recent.id, true],
      [old.id, true],
    ]);

    createJobFileRetention({
      queue,
      db,
      files,
      limits: { keep: 1, maxBytes: 1024 ** 3 },
      log: silentLogger,
    }).run();

    expect((await overview()).jobs.map((job) => [job.id, job.status, job.has_file])).toEqual([
      [queued.id, 'QUEUED', true],
      [recent.id, 'FAILED', true],
      [old.id, 'COMPLETED', false],
    ]);
    const single = JobSchema.parse(
      await (await app.request(`/api/jobs/${old.id}`, { headers: as('admin') })).json(),
    );
    expect(single).toMatchObject({ id: old.id, status: 'COMPLETED', has_file: false, has_thumbnail: false });
  });

  it('is false for a file that went missing behind the bridge, also for a queued job', async () => {
    const jobs = jobFiles(queue, dataDir);
    const queued = jobs.add('vanishing');
    rmSync(join(dataDir, jobs.pathOf('vanishing')));

    const single = JobSchema.parse(
      await (await app.request(`/api/jobs/${queued.id}`, { headers: as('panel') })).json(),
    );
    expect(single).toMatchObject({ status: 'QUEUED', has_file: false });
  });
});

describe('POST /api/jobs/{id}/requeue', () => {
  const requeue = (id: number, language = 'en') =>
    app.request(`/api/jobs/${id}/requeue`, {
      method: 'POST',
      headers: as('admin', { 'Accept-Language': language }),
    });

  it('queues an ended job whose file is stored again as a new job on hold', async () => {
    const jobs = jobFiles(queue, dataDir);
    const done = jobs.end(jobs.add('again').id, 'COMPLETED');

    const res = await requeue(done.id);

    expect(res.status).toBe(201);
    expect(JobSchema.parse(await res.json())).toMatchObject({
      status: 'QUEUED',
      on_hold: true,
      requeued_from: done.id,
      has_file: true,
    });
  });

  it('refuses a job whose file the retention removed, in English and German, and creates nothing', async () => {
    const jobs = jobFiles(queue, dataDir);
    const old = jobs.end(jobs.add('old').id, 'CANCELLED');
    jobs.end(jobs.add('new').id, 'COMPLETED');
    createJobFileRetention({
      queue,
      db,
      files,
      limits: { keep: 1, maxBytes: 1024 ** 3 },
      log: silentLogger,
    }).run();
    const before = queue.jobs();

    const english = await requeue(old.id);
    expect(english.status).toBe(409);
    expect(((await english.json()) as ErrorResponse).error).toEqual({
      code: 'conflict',
      message:
        'The file of this job is no longer stored on the bridge, so it cannot be queued again. Upload the file again to print it.',
    });
    const german = await requeue(old.id, 'de');
    expect(((await german.json()) as ErrorResponse).error.message).toBe(
      'Die Datei dieses Auftrags ist nicht mehr auf der Bridge gespeichert, deshalb kann er nicht erneut eingereiht werden. Lade die Datei noch einmal hoch, um sie zu drucken.',
    );
    expect(queue.jobs()).toEqual(before);
  });

  it('refuses a job whose file went missing behind the bridge, in the queue itself for every caller', () => {
    const jobs = jobFiles(queue, dataDir);
    const done = jobs.end(jobs.add('lost').id, 'FAILED');
    rmSync(join(dataDir, jobs.pathOf('lost')));

    let refusal: unknown = null;
    try {
      queue.requeue(done.id);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(AppError);
    expect(refusal).toMatchObject({ status: 409, code: 'conflict' });
    expect(queue.jobs()).toHaveLength(1);
  });

  it('still refuses a job that has not ended first, whether its file is there or not', async () => {
    const jobs = jobFiles(queue, dataDir);
    const waiting = jobs.add('waiting');
    expect(((await (await requeue(waiting.id)).json()) as ErrorResponse).error.message).toBe(
      'Only a job that has ended can be queued again.',
    );
    rmSync(join(dataDir, jobs.pathOf('waiting')));
    expect(((await (await requeue(waiting.id)).json()) as ErrorResponse).error.message).toBe(
      'Only a job that has ended can be queued again.',
    );
  });
});

describe('the ended jobs in GET /api/queue and GET /api/jobs', () => {
  /** 55 ended jobs (the newest last), one printing and two queued. */
  function fill() {
    const jobs = jobFiles(queue, dataDir);
    const endings = ['COMPLETED', 'FAILED', 'CANCELLED'] as const;
    const ended = Array.from({ length: 55 }, (_, n) => jobs.end(jobs.add(`e${n}`, 10).id, endings[n % 3]!));
    const queued = [jobs.add('q1', 10), jobs.add('q2', 10)];
    const printing = jobs.start(jobs.add('p', 10).id);
    return { ended, queued, printing };
  }

  it('lists the active and every queued job, and the newest 50 ended ones by default, with the count of all', async () => {
    const { ended, queued, printing } = fill();
    const newest = ended
      .map((job) => job.id)
      .reverse()
      .slice(0, 50);

    const view = await overview();
    expect(view.jobs.map((job) => job.id)).toEqual([printing.id, queued[0]!.id, queued[1]!.id, ...newest]);
    expect(view.ended_total).toBe(55);

    const list = JobListSchema.parse(await (await app.request('/api/jobs', { headers: as('admin') })).json());
    expect(list.jobs.map((job) => job.id)).toEqual(view.jobs.map((job) => job.id));
    expect(list.ended_total).toBe(55);
  });

  it('lists as many ended jobs as asked for, from none to all', async () => {
    const { ended, queued, printing } = fill();
    const ids = async (path: string) =>
      QueueOverviewSchema.parse(await (await app.request(path, { headers: as('panel') })).json()).jobs.map(
        (job) => job.id,
      );
    const newestFirst = ended.map((job) => job.id).reverse();

    expect(await ids('/api/queue?ended=0')).toEqual([printing.id, queued[0]!.id, queued[1]!.id]);
    // Empty is the default, not 0.
    expect(await ids('/api/queue?ended=')).toEqual([
      printing.id,
      queued[0]!.id,
      queued[1]!.id,
      ...newestFirst.slice(0, 50),
    ]);
    const emptyList = JobListSchema.parse(
      await (await app.request('/api/jobs?ended=', { headers: as('panel') })).json(),
    );
    expect(emptyList.jobs).toHaveLength(53);
    expect(await ids('/api/queue?ended=3')).toEqual([
      printing.id,
      queued[0]!.id,
      queued[1]!.id,
      ...newestFirst.slice(0, 3),
    ]);
    expect(await ids('/api/queue?ended=1000')).toEqual([
      printing.id,
      queued[0]!.id,
      queued[1]!.id,
      ...newestFirst,
    ]);
    const list = JobListSchema.parse(
      await (await app.request('/api/jobs?ended=2', { headers: as('panel') })).json(),
    );
    expect(list.jobs.map((job) => job.id)).toEqual([
      printing.id,
      queued[0]!.id,
      queued[1]!.id,
      ...newestFirst.slice(0, 2),
    ]);
  });

  it('refuses a number of ended jobs it does not take', async () => {
    for (const value of ['-1', '1001', '2.5', 'all']) {
      for (const path of ['/api/queue', '/api/jobs']) {
        const res = await app.request(`${path}?ended=${value}`, { headers: as('admin') });
        expect(res.status, `${path}?ended=${value}`).toBe(400);
        expect(((await res.json()) as ErrorResponse).error.code).toBe('validation_error');
      }
    }
  });
});
