// The full pre-flight result of a job (`preflight_result`), the re-check (`POST /api/jobs/{id}/preflight`) and the
// release that runs the check again (`POST /api/jobs/{id}/release`).

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate, readMigrations } from '../../src/db/migrate.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { JobListSchema, JobSchema, QueueOverviewSchema, type Job } from '../../src/shared/queue.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { OctoPrintUploadResponseSchema } from '../../src/shared/slicer.ts';
import { as, capturingLogger, TEST_TOKENS, testApp } from '../helpers.ts';
import { buildMultipart, makeOrcaThreeMf, readyP2sSource } from '../upload-fixtures.ts';

const BED_UNSET_DE = 'Am Drucker ist noch keine Druckplatte eingestellt. Wähle die eingelegte Platte.';
const BED_UNSET_EN = 'No build plate type is set on the printer yet. Set which plate is on the bed.';

let dataDir: string;
let db: Database;
let queue: QueueService;
let jobFiles: JobFileStore;
let app: ReturnType<typeof testApp>;
/** The queue's clock: `checked_at` comes from it. */
let clock: string;
/** The AMS slot the white PLA spool lies in. */
let spoolSlot: number;

function openApp(): void {
  queue = createQueueService({ db, log: capturingLogger().log, now: () => clock });
  const printer = createPrinterService({
    source: readyP2sSource(() => spoolSlot),
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => '2026-12-17T10:05:00Z',
  });
  app = testApp({}, undefined, printer, { queue, jobFiles });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bonzai-preflight-result-'));
  db = openDatabase(':memory:');
  migrate(db);
  jobFiles = createJobFileStore(dataDir);
  clock = '2026-12-17T10:00:00Z';
  spoolSlot = 0;
  openApp();
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Uploads a white PLA file for the textured plate as OrcaSlicer does; the bridge runs the release pre-flight. */
async function slicerUpload(): Promise<Job> {
  const mp = buildMultipart([
    {
      kind: 'file',
      name: 'file',
      filename: 'clip.gcode.3mf',
      data: makeOrcaThreeMf([1], { material: 'PLA', color: '#FFFFFF', plateType: 'textured_plate' }),
    },
  ]);
  const res = await app.request('/api/files/local', {
    method: 'POST',
    headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': mp.contentType },
    body: new Uint8Array(mp.body),
  });
  expect(res.status).toBe(201);
  return OctoPrintUploadResponseSchema.parse(await res.json()).job;
}

const post = (path: string, role: 'admin' | 'panel' | 'slicer' = 'admin', language = 'en') =>
  app.request(path, { method: 'POST', headers: as(role, { 'Accept-Language': language }) });

async function getJob(id: number, language = 'en'): Promise<Job> {
  const res = await app.request(`/api/jobs/${id}`, { headers: as('panel', { 'Accept-Language': language }) });
  expect(res.status).toBe(200);
  return JobSchema.parse(await res.json());
}

async function setPlateType(type: string | null): Promise<void> {
  const res = await app.request('/api/plate/type', {
    method: 'PUT',
    headers: as('panel', { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ type }),
  });
  expect(res.status).toBe(200);
}

const SLOT_0 = { use_ams: true, ams_mapping: [0], ams_mapping2: [{ ams_id: 0, slot_id: 0 }] };
const SLOT_2 = { use_ams: true, ams_mapping: [2], ams_mapping2: [{ ams_id: 0, slot_id: 2 }] };

describe('preflight_result on jobs', () => {
  it('carries the whole result of the upload pre-flight, its texts in the language of the request', async () => {
    const uploaded = await slicerUpload();

    expect(uploaded.preflight).toBe('blocked');
    expect(uploaded.preflight_result).toEqual({
      phase: 'release',
      status: 'blocked',
      checked_at: '2026-12-17T10:00:00Z',
      blockers: [{ code: 'bed_plate_type_unset', scope: 'job', message: BED_UNSET_EN }],
      warnings: [],
      print_mapping: SLOT_0,
      filaments: [
        expect.objectContaining({
          filament_id: 1,
          status: 'mapped',
          target: { kind: 'ams', unit: 0, slot: 0 },
          target_material: 'PLA',
        }),
      ],
    });

    const german = await getJob(uploaded.id, 'de');
    expect(german.preflight_result?.blockers).toEqual([
      { code: 'bed_plate_type_unset', scope: 'job', message: BED_UNSET_DE },
    ]);

    const overview = QueueOverviewSchema.parse(
      await (await app.request('/api/queue', { headers: as('panel', { 'Accept-Language': 'de' }) })).json(),
    );
    expect(overview.jobs[0]?.preflight_result).toEqual(german.preflight_result);

    const listed = JobListSchema.parse(
      await (await app.request('/api/jobs', { headers: as('admin', { 'Accept-Language': 'en' }) })).json(),
    );
    expect(listed.jobs[0]?.preflight_result?.blockers[0]?.message).toBe(BED_UNSET_EN);
  });

  it('keeps the parameters a text needs, and builds the text from them', async () => {
    queue.setPlateType('cool_plate');
    const uploaded = await slicerUpload();

    expect(uploaded.preflight_result?.blockers).toEqual([
      {
        code: 'plate_type_mismatch',
        scope: 'job',
        expected: 'textured_plate',
        actual: 'cool_plate',
        message: 'This file requires plate Textured PEI Plate, but Cool Plate is set on the bed.',
      },
    ]);
    expect((await getJob(uploaded.id, 'de')).preflight_result?.blockers[0]?.message).toBe(
      'Diese Datei braucht die Platte Textured PEI Plate, eingelegt ist aber Cool Plate.',
    );
  });

  it('is null for a job whose pre-flight has not run', async () => {
    queue.add({ filename: 'old.gcode.3mf', filePath: 'files/old.gcode.3mf', plate: 1 });

    expect(await getJob(1)).toMatchObject({ preflight: 'pending', preflight_result: null });
  });

  it('reads a stored result that cannot be read as null and logs it', async () => {
    const { log, lines } = capturingLogger();
    queue = createQueueService({ db, log, now: () => clock });
    queue.add({ filename: 'a.gcode.3mf', filePath: 'files/a.gcode.3mf', plate: 1 });
    queue.add({ filename: 'b.gcode.3mf', filePath: 'files/b.gcode.3mf', plate: 1 });
    db.run('UPDATE jobs SET preflight_result_json = ? WHERE id = 1', '{"phase":');
    db.run('UPDATE jobs SET preflight_result_json = ? WHERE id = 2', '{"phase":"release","status":"maybe"}');

    expect(queue.job(1).preflightResult).toBeNull();
    expect(queue.job(2).preflightResult).toBeNull();
    expect(lines.filter((line) => line.level === 'warn')).toEqual([
      expect.objectContaining({ job: 1, column: 'preflight_result_json' }),
      expect.objectContaining({ job: 2, column: 'preflight_result_json' }),
    ]);
  });

  it('is null for the jobs of a database from before the migration, which the migration keeps', async () => {
    db.close();
    db = openDatabase(':memory:');
    migrate(db, readMigrations().slice(0, 3));
    db.run(
      `INSERT INTO jobs (filename, file_path, plate, status, queue_position, preflight, print_mapping_json,
                         created_at, updated_at)
       VALUES ('old.gcode.3mf', 'files/old.gcode.3mf', 1, 'QUEUED', 1, 'passed', ?, ?, ?)`,
      JSON.stringify(SLOT_0),
      '2026-12-16T09:00:00Z',
      '2026-12-16T09:00:00Z',
    );

    expect(migrate(db).map(({ version, name }) => [version, name])).toEqual([
      [4, 'job_preflight_result'],
      [5, 'job_start'],
      [6, 'spool_copy'],
      [7, 'slot_assignment'],
      [8, 'print_records'],
      [9, 'outbox'],
      [10, 'outbox_app_error'],
      [11, 'spool_copy_slicer_preset'],
      [12, 'notice_memory'],
      [13, 'print_record_usage'],
      [14, 'job_edit'],
      [15, 'print_record_energy'],
      [16, 'job_power_off_after'],
      [17, 'job_print_error'],
      [18, 'slot_cali_nozzle'],
      [19, 'job_queue_indexes'],
    ]);
    openApp();

    expect(await getJob(1)).toMatchObject({
      filename: 'old.gcode.3mf',
      preflight: 'passed',
      preflight_result: null,
    });
    expect(queue.job(1).printMapping).toEqual(SLOT_0);
  });
});

describe('POST /api/jobs/{id}/preflight', () => {
  it('turns a job blocked at the upload into passed once the plate type is set, without releasing it', async () => {
    const uploaded = await slicerUpload();
    await setPlateType('textured_plate');
    clock = '2026-12-17T10:10:00Z';

    const res = await post(`/api/jobs/${uploaded.id}/preflight`, 'panel', 'de');

    expect(res.status).toBe(200);
    const job = JobSchema.parse(await res.json());
    // It was never released: on hold, but not put back on hold by the bridge.
    expect(job).toMatchObject({ status: 'QUEUED', on_hold: true, preflight: 'passed', hold_reason: null });
    expect(job.preflight_result).toEqual({
      phase: 'release',
      status: 'passed',
      checked_at: '2026-12-17T10:10:00Z',
      blockers: [],
      warnings: [],
      print_mapping: SLOT_0,
      filaments: [
        expect.objectContaining({
          filament_id: 1,
          status: 'mapped',
          target: { kind: 'ams', unit: 0, slot: 0 },
          target_material: 'PLA',
        }),
      ],
    });
    expect(await getJob(uploaded.id)).toEqual(job);
  });

  it('turns a passed job blocked when the plate type changes, and puts a released one back on hold', async () => {
    queue.setPlateType('textured_plate');
    const uploaded = await slicerUpload();
    expect((await post(`/api/jobs/${uploaded.id}/release`)).status).toBe(200);
    await setPlateType('cool_plate');

    const job = JobSchema.parse(await (await post(`/api/jobs/${uploaded.id}/preflight`)).json());

    expect(job).toMatchObject({ on_hold: true, preflight: 'blocked', hold_reason: 'preflight_blocked' });
    expect(job.preflight_result?.blockers.map((b) => b.code)).toEqual(['plate_type_mismatch']);
  });

  it('puts a released job back on hold when its filament mapping changes', async () => {
    queue.setPlateType('textured_plate');
    const uploaded = await slicerUpload();
    const released = JobSchema.parse(await (await post(`/api/jobs/${uploaded.id}/release`)).json());
    expect(released).toMatchObject({ on_hold: false, preflight: 'passed' });

    spoolSlot = 2;
    const res = await post(`/api/jobs/${uploaded.id}/preflight`, 'admin');

    expect(res.status).toBe(200);
    const job = JobSchema.parse(await res.json());
    expect(job).toMatchObject({ on_hold: true, preflight: 'passed', hold_reason: 'mapping_changed' });
    expect(job.preflight_result?.print_mapping).toEqual(SLOT_2);
    expect(queue.job(uploaded.id).printMapping).toEqual(SLOT_2);

    // Released again, the new mapping is the released one and the reason is gone.
    const again = JobSchema.parse(await (await post(`/api/jobs/${uploaded.id}/release`)).json());
    expect(again).toMatchObject({ on_hold: false, preflight: 'passed', hold_reason: null });
  });

  it('is for admin and panel, never for the slicer', async () => {
    const uploaded = await slicerUpload();

    expect((await post(`/api/jobs/${uploaded.id}/preflight`, 'admin')).status).toBe(200);
    expect((await post(`/api/jobs/${uploaded.id}/preflight`, 'panel')).status).toBe(200);
    expect((await post(`/api/jobs/${uploaded.id}/preflight`, 'slicer')).status).toBe(403);
    expect(
      (
        await app.request(`/api/jobs/${uploaded.id}/preflight`, {
          method: 'POST',
          headers: { 'X-API-Key': TEST_TOKENS.slicer },
        })
      ).status,
    ).toBe(403);
  });

  it('answers 404 for an unknown job and 409 for a job that is no longer waiting', async () => {
    const missing = await post('/api/jobs/99/preflight', 'admin', 'de');
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as ErrorResponse).error.code).toBe('not_found');

    queue.setPlateType('textured_plate');
    const uploaded = await slicerUpload();
    expect((await post(`/api/jobs/${uploaded.id}/release`)).status).toBe(200);
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    expect(queue.beginStart()).toMatchObject({ started: { id: uploaded.id, status: 'UPLOADING' } });
    const before = queue.job(uploaded.id);

    const active = await post(`/api/jobs/${uploaded.id}/preflight`);
    expect(active.status).toBe(409);
    expect(await active.json()).toEqual({
      error: { code: 'conflict', message: 'This job is no longer waiting in the queue.' },
    });
    expect((await post(`/api/jobs/${uploaded.id}/release`)).status).toBe(409);
    expect(queue.job(uploaded.id)).toEqual(before);

    queue.cancel(uploaded.id);
    expect((await post(`/api/jobs/${uploaded.id}/preflight`)).status).toBe(409);
    expect((await post(`/api/jobs/${uploaded.id}/release`)).status).toBe(409);
  });
});

describe('POST /api/jobs/{id}/release runs the pre-flight again', () => {
  it('refuses a blocked job with its blockers in details and keeps the new result', async () => {
    const uploaded = await slicerUpload();
    clock = '2026-12-17T10:20:00Z';

    const res = await post(`/api/jobs/${uploaded.id}/release`, 'admin', 'de');

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: {
        code: 'conflict',
        message: 'Ein Auftrag kann erst freigegeben werden, wenn seine Vorabprüfung bestanden ist.',
        details: [{ path: 'preflight.bed_plate_type_unset', message: BED_UNSET_DE }],
      },
    });
    const job = await getJob(uploaded.id);
    expect(job).toMatchObject({ on_hold: true, preflight: 'blocked' });
    expect(job.preflight_result?.checked_at).toBe('2026-12-17T10:20:00Z');
  });

  it('releases a job blocked at the upload once the plate type is set', async () => {
    const uploaded = await slicerUpload();
    await setPlateType('textured_plate');

    const res = await post(`/api/jobs/${uploaded.id}/release`);

    expect(res.status).toBe(200);
    const job = JobSchema.parse(await res.json());
    expect(job).toMatchObject({ on_hold: false, preflight: 'passed' });
    expect(job.preflight_result).toMatchObject({ status: 'passed', blockers: [], print_mapping: SLOT_0 });
    expect(queue.job(uploaded.id).printMapping).toEqual(SLOT_0);
  });

  it('no longer trusts a stale passed result', async () => {
    queue.setPlateType('textured_plate');
    const uploaded = await slicerUpload();
    expect(uploaded.preflight).toBe('passed');
    await setPlateType('cool_plate');

    const res = await post(`/api/jobs/${uploaded.id}/release`);

    expect(res.status).toBe(409);
    expect(((await res.json()) as ErrorResponse).error.details).toEqual([
      {
        path: 'preflight.plate_type_mismatch',
        message: 'This file requires plate Textured PEI Plate, but Cool Plate is set on the bed.',
      },
    ]);
    expect(await getJob(uploaded.id)).toMatchObject({ on_hold: true, preflight: 'blocked' });
  });

  it('refuses a pass whose mapping changed, keeps it on hold with the new mapping, and releases it next time', async () => {
    queue.setPlateType('textured_plate');
    const uploaded = await slicerUpload();
    spoolSlot = 2;

    const refused = await post(`/api/jobs/${uploaded.id}/release`, 'admin', 'de');

    expect(refused.status).toBe(409);
    const body = (await refused.json()) as ErrorResponse & { job: Job };
    expect(body.error).toEqual({
      code: 'conflict',
      message:
        'Die Filamente kämen jetzt aus anderen Fächern als bei der letzten Vorabprüfung. Prüfe den Auftrag und gib ihn erneut frei.',
    });
    // The job as it is now rides along, so that the client shows the new mapping at once.
    expect(body.job).toEqual(await getJob(uploaded.id, 'de'));
    const held = await getJob(uploaded.id);
    expect(held).toMatchObject({ on_hold: true, preflight: 'passed' });
    expect(held.preflight_result?.print_mapping).toEqual(SLOT_2);

    const released = await post(`/api/jobs/${uploaded.id}/release`);
    expect(released.status).toBe(200);
    expect(JobSchema.parse(await released.json())).toMatchObject({ on_hold: false, preflight: 'passed' });
    expect(queue.job(uploaded.id).printMapping).toEqual(SLOT_2);
  });

  it('answers 404 for an unknown job, takes the panel by the same rules and keeps the slicer out', async () => {
    expect((await post('/api/jobs/99/release')).status).toBe(404);

    const uploaded = await slicerUpload();
    // The touch panel runs the queue at the printer: its release meets the queue's rules, not a refusal of its kind.
    expect((await post(`/api/jobs/${uploaded.id}/release`, 'panel')).status).toBe(409);
    expect((await post(`/api/jobs/${uploaded.id}/release`, 'slicer')).status).toBe(403);
  });
});
