import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import {
  JobListSchema,
  JobSchema,
  PlateStatusSchema,
  QueueOverviewSchema,
  type Job,
} from '../../src/shared/queue.ts';
import { PrinterSnapshotSchema } from '../../src/shared/printer.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { as, testApp } from '../helpers.ts';
import { buildZip, TINY_PNG } from '../threemf/zip-builder.ts';

let dataDir: string;
let db: Database;
let queue: QueueService;
let jobFiles: JobFileStore;
let app: ReturnType<typeof testApp>;

function md5Hex(data: Buffer | string): string {
  return createHash('md5').update(data).digest('hex').toUpperCase();
}

function makeThreeMf(plates: number[] = [1], options: { withThumbnail?: boolean } = {}): Buffer {
  const withThumbnail = options.withThumbnail ?? true;
  const entries = [];
  const plateXml: string[] = [];

  for (const n of plates) {
    const gcode = Buffer.from(`; plate ${n}\nG28\nM104 S0\n`);
    entries.push({ name: `Metadata/plate_${n}.gcode`, data: gcode });
    entries.push({ name: `Metadata/plate_${n}.gcode.md5`, data: md5Hex(gcode), deflate: false });
    entries.push({
      name: `Metadata/plate_${n}.json`,
      data: JSON.stringify({
        bed_type: n === 1 ? 'textured_plate' : 'supertack_plate',
        nozzle_diameter: 0.4,
        bbox_objects: [{ id: 100 + n, name: `Part ${n}`, bbox: [1, 2, 30, 40] }],
      }),
    });
    if (withThumbnail) {
      entries.push({ name: `Metadata/plate_${n}.png`, data: TINY_PNG, deflate: false });
    }
    plateXml.push(
      `  <plate>`,
      `    <metadata key="index" value="${n}"/>`,
      `    <metadata key="printer_model_id" value="N7"/>`,
      `    <metadata key="nozzle_diameters" value="0.4"/>`,
      `    <metadata key="prediction" value="${600 * n}"/>`,
      `    <metadata key="weight" value="${(12.5 * n).toFixed(2)}"/>`,
      `    <object identify_id="${100 + n}" name="Part ${n}" skipped="false"/>`,
      `    <filament id="1" tray_info_idx="OFu1evlr" type="PETG" color="#FFFFFF" used_m="4.0" used_g="${(12.5 * n).toFixed(2)}"/>`,
      `  </plate>`,
    );
  }

  entries.push({
    name: 'Metadata/project_settings.config',
    data: JSON.stringify({ printer_model: 'Bambu Lab P2S', nozzle_diameter: ['0.4'] }),
  });
  entries.push({
    name: 'Metadata/slice_info.config',
    data: ['<?xml version="1.0" encoding="UTF-8"?>', '<config>', ...plateXml, '</config>'].join('\n'),
  });

  return buildZip(entries);
}

function uploadForm(
  buffer: Buffer,
  filename = 'bracket.gcode.3mf',
  fields: Record<string, string> = {},
): FormData {
  const form = new FormData();
  form.append('file', new File([new Uint8Array(buffer)], filename, { type: 'application/octet-stream' }));
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return form;
}

function countStoredFiles(subdir: 'files' | 'thumbnails'): number {
  const dir = join(dataDir, subdir);
  return existsSync(dir) ? readdirSync(dir).length : 0;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bonzai-queue-api-'));
  db = openDatabase(':memory:');
  migrate(db);
  queue = createQueueService({ db, log: silentLogger });
  jobFiles = createJobFileStore(dataDir);
  app = testApp({}, silentLogger, undefined, { queue, jobFiles });
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Plate API (/api/plate)', () => {
  it('returns the current plate state and allows admin and panel to set plate type without confirming', async () => {
    const initial = await app.request('/api/plate', { headers: as('panel') });
    expect(initial.status).toBe(200);
    expect(PlateStatusSchema.parse(await initial.json())).toMatchObject({
      state: 'unknown',
      type: null,
      last_job_id: null,
    });

    // Panel sets the plate type; state MUST stay unknown.
    const setByPanel = await app.request('/api/plate/type', {
      method: 'PUT',
      headers: as('panel', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: 'textured_plate' }),
    });
    expect(setByPanel.status).toBe(200);
    expect(PlateStatusSchema.parse(await setByPanel.json())).toMatchObject({
      state: 'unknown',
      type: 'textured_plate',
    });

    // The plate type flows straight into GET /api/printer as well.
    const snap = PrinterSnapshotSchema.parse(
      await (await app.request('/api/printer', { headers: as('admin') })).json(),
    );
    expect(snap.plate).toMatchObject({ state: 'unknown', type: 'textured_plate' });

    // Admin can also set and clear the plate type (to-do plate-type-in-app).
    const cleared = await app.request('/api/plate/type', {
      method: 'PUT',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: null }),
    });
    expect(cleared.status).toBe(200);
    expect(PlateStatusSchema.parse(await cleared.json())).toMatchObject({ state: 'unknown', type: null });

    // Rejects invalid plate type with 400.
    const invalid = await app.request('/api/plate/type', {
      method: 'PUT',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: 'glass_plate' }),
    });
    expect(invalid.status).toBe(400);
  });

  it('refuses plate confirmation when printer is unseen and accepts empty or outcome JSON once ready', async () => {
    // Printer not seen yet → 409 in German when Accept-Language: de.
    const refused = await app.request('/api/plate/confirm', {
      method: 'POST',
      headers: as('panel', { 'Accept-Language': 'de' }),
    });
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as ErrorResponse;
    expect(body.error.code).toBe('conflict');
    expect(body.error.message).toContain('sieht den Zustand des Druckers nicht');

    // Once printer reports IDLE, empty body confirmation works.
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    const confirmed = await app.request('/api/plate/confirm', {
      method: 'POST',
      headers: as('panel'),
    });
    expect(confirmed.status).toBe(200);
    expect(PlateStatusSchema.parse(await confirmed.json())).toMatchObject({ state: 'clear' });

    // JSON body with invalid outcome → 400; non-JSON body → 415; broken JSON → 400.
    const badOutcome = await app.request('/api/plate/confirm', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ outcome: 'meh' }),
    });
    expect(badOutcome.status).toBe(400);

    const wrongType = await app.request('/api/plate/confirm', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'text/plain' }),
      body: 'good',
    });
    expect(wrongType.status).toBe(415);

    const brokenJson = await app.request('/api/plate/confirm', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: '{bad',
    });
    expect(brokenJson.status).toBe(400);
  });

  it('refuses a confirmation body over 1 KiB, also a chunked one, and documents 413 and 415', async () => {
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    const big = JSON.stringify({ outcome: 'good', padding: 'x'.repeat(2048) });

    const sized = await app.request('/api/plate/confirm', {
      method: 'POST',
      headers: as('panel', { 'Content-Type': 'application/json', 'Accept-Language': 'de' }),
      body: big,
    });
    expect(sized.status).toBe(413);
    expect(await sized.json()).toEqual({
      error: { code: 'payload_too_large', message: 'Der Inhalt der Anfrage ist zu groß.' },
    });

    const chunked = await app.request('/api/plate/confirm', {
      method: 'POST',
      headers: as('panel', { 'Content-Type': 'application/json' }),
      body: new Blob([big]).stream(),
      duplex: 'half',
    } as RequestInit);
    expect(chunked.status).toBe(413);
    expect(queue.plate().state).toBe('unknown');

    const doc = (await (await app.request('/api/openapi.json', { headers: as('admin') })).json()) as {
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
    };
    expect(Object.keys(doc.paths['/api/plate/confirm']?.post?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '409', '413', '415']),
    );
  });

  it('records the print outcome when confirming the plate after a finished job', async () => {
    const upload = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(makeThreeMf([1]), 'box.gcode.3mf'),
    });
    const job = JobSchema.parse(await upload.json());
    queue.setPreflight(job.id, 'passed');
    queue.release(job.id);
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    queue.beginStart();
    queue.startSent(job.id, 'task-9');
    queue.printerObserved({ at: 2000, connected: true, gcodeState: 'RUNNING', printRef: 'task-9' });
    queue.printerObserved({ at: 3000, connected: true, gcodeState: 'FINISH', printRef: 'task-9' });

    const confirmed = await app.request('/api/plate/confirm', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ outcome: 'bad' }),
    });
    expect(confirmed.status).toBe(200);
    expect(PlateStatusSchema.parse(await confirmed.json())).toMatchObject({
      state: 'clear',
      last_job_id: null,
    });

    const fetched = JobSchema.parse(
      await (await app.request(`/api/jobs/${job.id}`, { headers: as('admin') })).json(),
    );
    expect(fetched).toMatchObject({ status: 'COMPLETED', outcome: 'bad' });
  });
});

describe('Job upload and thumbnail API (POST /api/jobs, GET /api/jobs/{id}/thumbnail)', () => {
  it('uploads, parses, stores metadata & thumbnail, never exposes internal paths, and serves the PNG', async () => {
    const res = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(makeThreeMf([1]), '../evil/bracket.gcode.3mf', { request_id: '42' }),
    });
    expect(res.status).toBe(201);
    const raw = (await res.json()) as Record<string, unknown>;
    expect(raw).not.toHaveProperty('file_path');
    expect(raw).not.toHaveProperty('thumbnail_path');

    const job = JobSchema.parse(raw);
    expect(job).toMatchObject({
      id: 1,
      request_id: 42,
      filename: 'bracket.gcode.3mf',
      plate: 1,
      status: 'QUEUED',
      queue_position: 1,
      on_hold: true,
      preflight: 'pending',
      has_thumbnail: true,
      estimated_time_s: 600,
      weight_grams: 12.5,
      plate_type: 'textured_plate',
      nozzle_diameter: 0.4,
      printer_model_id: 'N7',
      printer_model: 'Bambu Lab P2S',
    });
    expect(job.filaments).toHaveLength(1);
    expect(job.objects).toEqual([{ id: 101, name: 'Part 1', skipped: false, bbox: [1, 2, 30, 40] }]);
    expect(countStoredFiles('files')).toBe(1);
    expect(countStoredFiles('thumbnails')).toBe(1);

    // Panel and admin can fetch the thumbnail PNG.
    const thumb = await app.request('/api/jobs/1/thumbnail', { headers: as('panel') });
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await thumb.arrayBuffer())).toEqual(TINY_PNG);
  });

  it('requires plate selection on multi-plate files, accepts explicit plate, and cleans up files on error', async () => {
    const multi = makeThreeMf([1, 2]);

    // Missing plate → 400 (German message) and no leaked file on disk.
    const missing = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin', { 'Accept-Language': 'de' }),
      body: uploadForm(multi, 'multi.gcode.3mf'),
    });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as ErrorResponse).error.message).toContain('1, 2');
    expect(countStoredFiles('files')).toBe(0);

    // Non-existent plate → 400 and no leaked file on disk.
    const wrong = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(multi, 'multi.gcode.3mf', { plate: '5' }),
    });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as ErrorResponse).error.message).toContain('Plate 5');
    expect(countStoredFiles('files')).toBe(0);

    // Explicit plate=2 succeeds with plate 2 metadata.
    const ok = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(multi, 'multi.gcode.3mf', { plate: '2' }),
    });
    expect(ok.status).toBe(201);
    expect(JobSchema.parse(await ok.json())).toMatchObject({
      plate: 2,
      plate_type: 'supertack_plate',
      estimated_time_s: 1200,
      weight_grams: 25,
    });
  });

  it('returns 404 for thumbnail when a file has no thumbnail or job does not exist', async () => {
    const res = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(makeThreeMf([1], { withThumbnail: false }), 'cli.gcode.3mf'),
    });
    expect(res.status).toBe(201);
    expect(JobSchema.parse(await res.json()).has_thumbnail).toBe(false);

    expect((await app.request('/api/jobs/1/thumbnail', { headers: as('admin') })).status).toBe(404);
    expect((await app.request('/api/jobs/999/thumbnail', { headers: as('admin') })).status).toBe(404);
  });

  it('rejects unsliced/corrupt files, non-multipart requests, missing file field and oversized uploads', async () => {
    // Non-multipart → 415
    const notMultipart = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: '{}',
    });
    expect(notMultipart.status).toBe(415);

    // Missing file field → 400
    const emptyForm = new FormData();
    emptyForm.append('plate', '1');
    const noFile = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: emptyForm,
    });
    expect(noFile.status).toBe(400);

    // Plain G-code (not a valid .gcode.3mf) → 400 and cleans up temp file.
    const plainGcode = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(Buffer.from('G28\nG1 X10\n'), 'plain.gcode'),
    });
    expect(plainGcode.status).toBe(400);
    expect(countStoredFiles('files')).toBe(0);

    // Invalid form field `plate` → 400
    const badPlateField = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(makeThreeMf([1]), 'a.gcode.3mf', { plate: 'abc' }),
    });
    expect(badPlateField.status).toBe(400);

    // Oversized upload enforced while streaming → 413 payload_too_large, no file left behind.
    const tinyStore = createJobFileStore(dataDir, { maxUploadBytes: 100 });
    const tinyApp = testApp({}, silentLogger, undefined, { queue, jobFiles: tinyStore });
    const tooBig = await tinyApp.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(makeThreeMf([1]), 'big.gcode.3mf'),
    });
    expect(tooBig.status).toBe(413);
    expect(((await tooBig.json()) as ErrorResponse).error.code).toBe('payload_too_large');
    expect(countStoredFiles('files')).toBe(0);
  });

  /** A multipart body sent chunked, without Content-Length; `pulled()` says how much of it was read. */
  async function chunkedUpload(form: FormData, chunkBytes = 16 * 1024) {
    const encoded = new Response(form);
    const contentType = encoded.headers.get('content-type') ?? '';
    const bytes = new Uint8Array(await encoded.arrayBuffer());
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(offset, offset + chunkBytes));
        offset += chunkBytes;
      },
    });
    return {
      init: {
        method: 'POST',
        headers: as('admin', { 'Content-Type': contentType }),
        body,
        duplex: 'half',
      } as RequestInit,
      total: bytes.length,
      pulled: () => offset,
    };
  }

  it('refuses a chunked oversized upload after reading its rest without keeping it, and takes one under the limit', async () => {
    const tinyStore = createJobFileStore(dataDir, { maxUploadBytes: 100 });
    const tinyApp = testApp({}, silentLogger, undefined, { queue, jobFiles: tinyStore });

    const huge = chunkedUpload(uploadForm(Buffer.alloc(2 * 1024 * 1024, 7), 'huge.gcode.3mf'));
    const { init, total, pulled } = await huge;
    expect(init.headers).not.toHaveProperty('Content-Length');
    const res = await tinyApp.request('/api/jobs', init);

    expect(res.status).toBe(413);
    const body = (await res.json()) as ErrorResponse;
    expect(body.error.code).toBe('payload_too_large');
    expect(body.error.message).toBe('The uploaded file exceeds the limit of 1 MiB.');
    // Read to its end (and thrown away) before the answer, so that a client still sending hears the 413
    // (test/queue/upload-413.test.ts); nothing of it is stored.
    expect(pulled()).toBeGreaterThanOrEqual(total);
    expect(countStoredFiles('files')).toBe(0);

    // A chunked upload within the limit goes through the same middleware and is queued.
    const fine = await chunkedUpload(uploadForm(makeThreeMf([1]), 'fine.gcode.3mf'));
    const queued = await app.request('/api/jobs', fine.init);
    expect(queued.status).toBe(201);
    expect(JobSchema.parse(await queued.json())).toMatchObject({ filename: 'fine.gcode.3mf' });
  });
});

describe('Queue actions and file cleanup', () => {
  async function createJob(name: string): Promise<Job> {
    const res = await app.request('/api/jobs', {
      method: 'POST',
      headers: as('admin'),
      body: uploadForm(makeThreeMf([1]), `${name}.gcode.3mf`),
    });
    expect(res.status).toBe(201);
    return JobSchema.parse(await res.json());
  }

  it('lists jobs and overview, moves, releases, holds, cancels, requeues and deletes cleanly', async () => {
    const a = await createJob('a');
    const b = await createJob('b');
    const c = await createJob('c');

    // Overview
    const overview = QueueOverviewSchema.parse(
      await (await app.request('/api/queue', { headers: as('panel') })).json(),
    );
    expect(overview.plate.state).toBe('unknown');
    expect(overview.decision).toEqual({ action: 'wait', reason: 'printer_offline' });
    expect(overview.jobs.map((j) => j.id)).toEqual([a.id, b.id, c.id]);

    // Move c to top → [c, a, b]
    const moved = await app.request(`/api/jobs/${c.id}/move`, {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ to: 'top' }),
    });
    expect(moved.status).toBe(200);
    expect(JobSchema.parse(await moved.json()).queue_position).toBe(1);

    const listed = JobListSchema.parse(
      await (await app.request('/api/jobs', { headers: as('panel') })).json(),
    );
    expect(listed.jobs.map((j) => j.id)).toEqual([c.id, a.id, b.id]);

    // Release runs the pre-flight again: blocked while no plate type is set on the bed → 409
    expect(
      (await app.request(`/api/jobs/${c.id}/release`, { method: 'POST', headers: as('admin') })).status,
    ).toBe(409);

    queue.setPlateType('textured_plate');
    const released = JobSchema.parse(
      await (await app.request(`/api/jobs/${c.id}/release`, { method: 'POST', headers: as('admin') })).json(),
    );
    expect(released.on_hold).toBe(false);

    const held = JobSchema.parse(
      await (await app.request(`/api/jobs/${c.id}/hold`, { method: 'POST', headers: as('admin') })).json(),
    );
    expect(held.on_hold).toBe(true);

    // Start c, verify panel can cancel it and delete is refused while active
    queue.release(c.id);
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    queue.beginStart();
    queue.startSent(c.id, 'task-c');
    queue.printerObserved({ at: 2000, connected: true, gcodeState: 'RUNNING', printRef: 'task-c' });

    expect((await app.request(`/api/jobs/${c.id}`, { method: 'DELETE', headers: as('admin') })).status).toBe(
      409,
    );

    const cancelling = JobSchema.parse(
      await (await app.request(`/api/jobs/${c.id}/cancel`, { method: 'POST', headers: as('panel') })).json(),
    );
    expect(cancelling).toMatchObject({ status: 'PRINTING', cancel_requested: true });

    queue.printerObserved({ at: 3000, connected: true, gcodeState: 'FAILED', printRef: 'task-c' });
    expect(queue.job(c.id).status).toBe('CANCELLED');

    // Requeue creates a NEW job sharing c's stored files.
    const requeuedRes = await app.request(`/api/jobs/${c.id}/requeue`, {
      method: 'POST',
      headers: as('admin'),
    });
    expect(requeuedRes.status).toBe(201);
    const requeued = JobSchema.parse(await requeuedRes.json());
    expect(requeued).toMatchObject({
      requeued_from: c.id,
      status: 'QUEUED',
      on_hold: true,
      preflight: 'pending',
      has_thumbnail: true,
    });

    // Deleting c MUST keep the shared file & thumbnail alive for `requeued`!
    expect(countStoredFiles('files')).toBe(3);
    expect(countStoredFiles('thumbnails')).toBe(3);
    expect((await app.request(`/api/jobs/${c.id}`, { method: 'DELETE', headers: as('admin') })).status).toBe(
      204,
    );
    expect(countStoredFiles('files')).toBe(3);
    expect(countStoredFiles('thumbnails')).toBe(3);
    expect((await app.request(`/api/jobs/${requeued.id}/thumbnail`, { headers: as('admin') })).status).toBe(
      200,
    );

    // Deleting `requeued` now removes the unreferenced file & thumbnail from disk.
    expect(
      (await app.request(`/api/jobs/${requeued.id}`, { method: 'DELETE', headers: as('admin') })).status,
    ).toBe(204);
    expect(countStoredFiles('files')).toBe(2);
    expect(countStoredFiles('thumbnails')).toBe(2);
  });

  it('lets the panel token run the queue by the same rules, and its release never touches the plate', async () => {
    const a = await createJob('a');
    const b = await createJob('b');
    const post = (path: string, body?: unknown) =>
      app.request(path, {
        method: 'POST',
        headers: as('panel', body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    // A release is refused with the blockers of the fresh pre-flight, as for the admin.
    const refused = await post(`/api/jobs/${b.id}/release`);
    expect(refused.status).toBe(409);
    const refusal = (await refused.json()) as ErrorResponse;
    expect(refusal.error.details?.some((d) => d.path.startsWith('preflight.'))).toBe(true);

    // Move b up → [b, a], then down again → [a, b].
    expect(
      JobSchema.parse(await (await post(`/api/jobs/${b.id}/move`, { to: 'up' })).json()).queue_position,
    ).toBe(1);
    expect(
      JobSchema.parse(await (await post(`/api/jobs/${b.id}/move`, { to: 'down' })).json()).queue_position,
    ).toBe(2);

    // Released and held again; the plate stays `unknown` all along: only a person's confirmation clears it.
    queue.setPlateType('textured_plate');
    const released = await post(`/api/jobs/${a.id}/release`);
    expect(released.status).toBe(200);
    expect(JobSchema.parse(await released.json()).on_hold).toBe(false);
    expect(queue.plate().state).toBe('unknown');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });
    expect(JobSchema.parse(await (await post(`/api/jobs/${a.id}/hold`)).json()).on_hold).toBe(true);

    // An ended job is queued again as a new job on hold; queued and ended jobs can be deleted.
    queue.release(a.id);
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    queue.beginStart();
    queue.startSent(a.id, 'task-a');
    queue.printerObserved({ at: 2000, connected: true, gcodeState: 'RUNNING', printRef: 'task-a' });
    queue.printerObserved({ at: 3000, connected: true, gcodeState: 'FINISH', printRef: 'task-a' });
    expect(queue.job(a.id).status).toBe('COMPLETED');

    const requeued = await post(`/api/jobs/${a.id}/requeue`);
    expect(requeued.status).toBe(201);
    const again = JobSchema.parse(await requeued.json());
    expect(again).toMatchObject({
      status: 'QUEUED',
      on_hold: true,
      preflight: 'pending',
      requeued_from: a.id,
    });

    for (const id of [a.id, b.id, again.id]) {
      expect((await app.request(`/api/jobs/${id}`, { method: 'DELETE', headers: as('panel') })).status).toBe(
        204,
      );
    }
    expect(queue.jobs()).toEqual([]);
  });

  it('refuses the panel token with 409 where the job’s state does not allow the action', async () => {
    const a = await createJob('a');
    const b = await createJob('b');
    const asPanel = (method: string, path: string) => app.request(path, { method, headers: as('panel') });

    // Queue again a job that has not ended.
    expect((await asPanel('POST', `/api/jobs/${b.id}/requeue`)).status).toBe(409);

    // a is released (its pre-flight runs again and passes), starts and prints.
    queue.setPlateType('textured_plate');
    expect((await asPanel('POST', `/api/jobs/${a.id}/release`)).status).toBe(200);
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    queue.beginStart();
    queue.startSent(a.id, 'task-a');
    queue.printerObserved({ at: 2000, connected: true, gcodeState: 'RUNNING', printRef: 'task-a' });
    expect(queue.job(a.id).status).toBe('PRINTING');

    // Delete the active job, hold or release a job that is not queued.
    expect((await asPanel('DELETE', `/api/jobs/${a.id}`)).status).toBe(409);
    expect((await asPanel('POST', `/api/jobs/${a.id}/hold`)).status).toBe(409);
    expect((await asPanel('POST', `/api/jobs/${a.id}/release`)).status).toBe(409);
    expect((await asPanel('POST', `/api/jobs/${a.id}/requeue`)).status).toBe(409);
    expect(queue.job(a.id).status).toBe('PRINTING');

    // Ended: still nothing to hold.
    queue.printerObserved({ at: 3000, connected: true, gcodeState: 'FINISH', printRef: 'task-a' });
    expect(queue.job(a.id).status).toBe('COMPLETED');
    expect((await asPanel('POST', `/api/jobs/${a.id}/hold`)).status).toBe(409);
    expect(queue.job(b.id).status).toBe('QUEUED');
  });

  it('documents all queue and plate schemas in GET /api/openapi.json', async () => {
    const doc = (await (await app.request('/api/openapi.json', { headers: as('admin') })).json()) as {
      components: { schemas: Record<string, unknown> };
    };

    for (const name of [
      'PlateStatus',
      'ConfirmPlateRequest',
      'SetPlateTypeRequest',
      'Job',
      'JobList',
      'MoveJobRequest',
      'QueueDecision',
      'QueueOverview',
    ]) {
      expect(doc.components.schemas, name).toHaveProperty(name);
    }
  });
});
