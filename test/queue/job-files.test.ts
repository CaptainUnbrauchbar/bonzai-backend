// The API around the files of ended jobs: `has_file` on every job (to-do `server-job-file-retention`).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { createJobFileRetention } from '../../src/services/retention/service.ts';
import { JobSchema, QueueOverviewSchema } from '../../src/shared/queue.ts';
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
  queue = createQueueService({ db, log: silentLogger, now: tickingClock() });
  files = createJobFileStore(dataDir);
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
