import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../src/db/database.ts';
import { migrate } from '../src/db/migrate.ts';
import { createPrinterService } from '../src/services/printer/snapshot.ts';
import type { PrinterStateSource } from '../src/services/printer/source.ts';
import { createJobFileStore, type JobFileStore } from '../src/services/queue/files.ts';
import { createQueueService, type QueueService } from '../src/services/queue/service.ts';
import { JobSchema } from '../src/shared/queue.ts';
import type { ErrorResponse } from '../src/shared/schemas.ts';
import { OctoPrintUploadResponseSchema, OctoPrintVersionSchema } from '../src/shared/slicer.ts';
import { as, capturingLogger, TEST_TOKENS, testApp } from './helpers.ts';
import { buildZip, TINY_PNG } from './threemf/zip-builder.ts';

let dataDir: string;
let db: Database;
let queue: QueueService;
let jobFiles: JobFileStore;

function md5Hex(data: Buffer | string): string {
  return createHash('md5').update(data).digest('hex').toUpperCase();
}

/**
 * Builds a `.gcode.3mf` matching OrcaSlicer 2.5.4 uploads (spike A): can carry thumbnails for extra plates while
 * only including G-code + slice_info for `slicedPlates`.
 */
function makeOrcaThreeMf(
  slicedPlates: number[],
  options: {
    extraThumbnails?: number[];
    material?: string;
    color?: string;
    plateType?: string;
  } = {},
): Buffer {
  const entries = [];
  const plateXml: string[] = [];
  const material = options.material ?? 'PLA';
  const color = options.color ?? '#FFFFFF';

  for (const thumbPlate of options.extraThumbnails ?? []) {
    entries.push({ name: `Metadata/plate_${thumbPlate}.png`, data: TINY_PNG, deflate: false });
  }

  for (const n of slicedPlates) {
    const gcode = Buffer.from(`; plate ${n}\nG28\nM104 S0\n`);
    entries.push({ name: `Metadata/plate_${n}.gcode`, data: gcode });
    entries.push({ name: `Metadata/plate_${n}.gcode.md5`, data: md5Hex(gcode), deflate: false });
    entries.push({
      name: `Metadata/plate_${n}.json`,
      data: JSON.stringify({
        bed_type: options.plateType ?? (n === 1 ? 'textured_plate' : 'supertack_plate'),
        nozzle_diameter: 0.4,
        bbox_objects: [{ id: 10 + n, name: `Part ${n}`, bbox: [0, 0, 20, 20] }],
      }),
    });
    entries.push({ name: `Metadata/plate_${n}.png`, data: TINY_PNG, deflate: false });
    plateXml.push(
      `  <plate>`,
      `    <metadata key="index" value="${n}"/>`,
      `    <metadata key="printer_model_id" value="N7"/>`,
      `    <metadata key="nozzle_diameters" value="0.4"/>`,
      `    <metadata key="prediction" value="${900 * n}"/>`,
      `    <metadata key="weight" value="${(15 * n).toFixed(2)}"/>`,
      `    <object identify_id="${10 + n}" name="Part ${n}" skipped="false"/>`,
      `    <filament id="1" tray_info_idx="OFu1evlr" type="${material}" color="${color}" used_m="5.0" used_g="${(15 * n).toFixed(2)}"/>`,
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

/** Builds a raw multipart/form-data payload with explicit part ordering (e.g. file before plateindex). */
function buildMultipart(
  parts: (
    | { kind: 'field'; name: string; value: string }
    | { kind: 'file'; name: string; filename: string; data: Buffer; contentType?: string }
  )[],
  boundary = '----BonzaiTestBoundary12345',
): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.kind === 'field') {
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`),
      );
    } else {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n` +
            `Content-Type: ${part.contentType ?? 'application/octet-stream'}\r\n\r\n`,
        ),
      );
      chunks.push(part.data);
      chunks.push(Buffer.from('\r\n'));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/** A ready P2S printer state source with PLA #FFFFFF loaded in AMS slot 0 so pre-flight can pass. */
function readyP2sSource(): PrinterStateSource {
  return {
    kind: 'printer',
    current: () => ({
      connection: {
        reachable: true,
        since: '2026-12-17T10:00:00Z',
        last_report_at: '2026-12-17T10:05:00Z',
      },
      state: 'idle',
      job: null,
      temperatures: { nozzle: { current: 24, target: 0 }, bed: { current: 23, target: 0 }, chamber: null },
      ams: [
        {
          id: 0,
          humidity_percent: 20,
          temperature: 25,
          firmware: '05.00.22.22',
          trays: [
            {
              slot: 0,
              present: true,
              material: 'PLA',
              name: 'PLA Basic',
              color_hex: '#FFFFFFFF',
              remain_percent: 80,
              bambu_spool: true,
              in_use: false,
              filament_id: 'GFA00',
            },
          ],
        },
      ],
      external_spool: null,
      firmware: {
        printer: '01.03.00.00',
        modules: [{ name: 'ota', product: 'Bambu Lab P2S', version: '01.03.00.00' }],
      },
      usb_stick: true,
      usb_stick_space: { free_bytes: 100 * 1024 * 1024 * 1024, total_bytes: 115 * 1024 * 1024 * 1024 },
      door_open: false,
      nozzle_diameter: 0.4,
    }),
  };
}

function countStored(subdir: 'files' | 'thumbnails'): number {
  const dir = join(dataDir, subdir);
  return existsSync(dir) ? readdirSync(dir).length : 0;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bonzai-slicer-ap25-'));
  db = openDatabase(':memory:');
  migrate(db);
  queue = createQueueService({ db, log: capturingLogger().log });
  jobFiles = createJobFileStore(dataDir);
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('GET /api/version (OctoPrint subset for OrcaSlicer)', () => {
  it('answers the OctoPrint version shape with X-API-Key (slicer) and admin token, and refuses panel', async () => {
    const app = testApp({}, undefined, undefined, { queue, jobFiles });

    const slicerRes = await app.request('/api/version', {
      headers: { 'X-Api-Key': TEST_TOKENS.slicer },
    });
    expect(slicerRes.status).toBe(200);
    const parsed = OctoPrintVersionSchema.parse(await slicerRes.json());
    expect(parsed.api).toBe('0.1');
    expect(parsed.text.startsWith('OctoPrint')).toBe(true);

    expect((await app.request('/api/version', { headers: as('admin') })).status).toBe(200);
    expect((await app.request('/api/version', { headers: as('panel') })).status).toBe(403);
    expect((await app.request('/api/version')).status).toBe(401);
  });
});

describe('POST /api/files/local (OrcaSlicer streaming upload)', () => {
  it('accepts an OrcaSlicer upload with file BEFORE plateindex, parses plate 2, extracts thumbnail and queues on hold', async () => {
    const { log } = capturingLogger();
    const app = testApp({}, log, undefined, { queue, jobFiles });
    // OrcaSlicer sends thumbnails of plates 1 & 2, but only G-code of plate 2, plus `plateindex=2`.
    const archive = makeOrcaThreeMf([2], { extraThumbnails: [1], plateType: 'supertack_plate' });
    const mp = buildMultipart([
      { kind: 'file', name: 'file', filename: '../evil/hinge.gcode.3mf', data: archive },
      { kind: 'field', name: 'plateindex', value: '2' },
      { kind: 'field', name: 'print', value: 'false' },
      { kind: 'field', name: 'path', value: '../nested/sub/' },
    ]);

    const res = await app.request('/api/files/local', {
      method: 'POST',
      headers: {
        'X-Api-Key': TEST_TOKENS.slicer,
        'Content-Type': mp.contentType,
      },
      body: new Uint8Array(mp.body),
    });

    expect(res.status).toBe(201);
    expect(res.headers.get('Location')).toMatch(/\/api\/files\/local\/hinge\.gcode\.3mf$/);

    const payload = OctoPrintUploadResponseSchema.parse(await res.json());
    expect(payload.done).toBe(true);
    expect(payload.effectiveSelect).toBe(false);
    expect(payload.effectivePrint).toBe(false);
    expect(payload.files.local).toMatchObject({
      name: 'hinge.gcode.3mf',
      display: 'hinge.gcode.3mf',
      path: 'nested/sub/hinge.gcode.3mf',
      origin: 'local',
    });
    expect(payload.job).toMatchObject({
      id: 1,
      filename: 'hinge.gcode.3mf',
      plate: 2,
      status: 'QUEUED',
      on_hold: true,
      has_thumbnail: true,
      plate_type: 'supertack_plate',
      nozzle_diameter: 0.4,
      printer_model_id: 'N7',
      printer_model: 'Bambu Lab P2S',
    });
    expect(countStored('files')).toBe(1);
    expect(countStored('thumbnails')).toBe(1);

    const thumb = await app.request('/api/jobs/1/thumbnail', { headers: as('panel') });
    expect(thumb.status).toBe(200);
    expect(Buffer.from(await thumb.arrayBuffer())).toEqual(TINY_PNG);
  });

  it('evaluates release pre-flight to passed on a ready printer, yet NEVER auto-starts even when print=true (invariant #5)', async () => {
    const { log, lines } = capturingLogger('info');
    queue.setPlateType('textured_plate');
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    expect(queue.plate()).toMatchObject({ state: 'clear', type: 'textured_plate' });

    const printer = createPrinterService({
      source: readyP2sSource(),
      plate: () => {
        const { state, since, type } = queue.plate();
        return { state, since, type };
      },
      now: () => '2026-12-17T10:05:00Z',
    });
    const app = testApp({}, log, printer, { queue, jobFiles });

    const archive = makeOrcaThreeMf([1], { material: 'PLA', color: '#FFFFFF', plateType: 'textured_plate' });
    const mp = buildMultipart([
      { kind: 'field', name: 'print', value: 'true' },
      { kind: 'field', name: 'select', value: 'true' },
      { kind: 'field', name: 'plateindex', value: '1' },
      { kind: 'field', name: 'path', value: '' },
      { kind: 'file', name: 'file', filename: 'clip.gcode.3mf', data: archive },
    ]);

    const res = await app.request('/api/files/local', {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': mp.contentType },
      body: new Uint8Array(mp.body),
    });

    expect(res.status).toBe(201);
    const body = OctoPrintUploadResponseSchema.parse(await res.json());
    expect(body.effectivePrint).toBe(false);
    expect(body.effectiveSelect).toBe(false);
    // Pre-flight passed cleanly (matching model, nozzle, plate type and AMS PLA #FFFFFF)...
    expect(body.job.preflight).toBe('passed');
    // ...and its mapping is kept for the start to compare with (AP-24).
    expect(queue.job(body.job.id).printMapping).toMatchObject({
      use_ams: true,
      ams_mapping: [expect.any(Number)],
    });
    // ...yet the job MUST stay queued on hold and the plate MUST stay clear!
    expect(body.job.status).toBe('QUEUED');
    expect(body.job.on_hold).toBe(true);
    expect(queue.plate().state).toBe('clear');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'nothing_released' });

    expect(lines.some((l) => l.msg.includes('print=true ignored') && l.print_requested === true)).toBe(true);

    // Only once an admin explicitly releases the job does the queue decide to start it.
    const released = await app.request(`/api/jobs/${body.job.id}/release`, {
      method: 'POST',
      headers: as('admin'),
    });
    expect(released.status).toBe(200);
    expect(JobSchema.parse(await released.json()).on_hold).toBe(false);
    expect(queue.decision()).toEqual({ action: 'start', jobId: body.job.id });
  });

  it('marks pre-flight blocked when material or bed plate does not match, keeping the job waiting in the queue', async () => {
    queue.setPlateType('cool_plate');
    const printer = createPrinterService({
      source: readyP2sSource(),
      plate: () => {
        const { state, since, type } = queue.plate();
        return { state, since, type };
      },
    });
    const app = testApp({}, undefined, printer, { queue, jobFiles });

    const archive = makeOrcaThreeMf([1], { material: 'ABS', color: '#000000', plateType: 'textured_plate' });
    const mp = buildMultipart([
      { kind: 'file', name: 'file', filename: 'part.gcode.3mf', data: archive },
      { kind: 'field', name: 'print', value: 'true' },
    ]);

    const res = await app.request('/api/files/local', {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': mp.contentType },
      body: new Uint8Array(mp.body),
    });

    expect(res.status).toBe(201);
    const body = OctoPrintUploadResponseSchema.parse(await res.json());
    expect(body.job).toMatchObject({ status: 'QUEUED', on_hold: true, preflight: 'blocked' });
    // Admin cannot release a blocked job until pre-flight passes.
    const release = await app.request(`/api/jobs/${body.job.id}/release`, {
      method: 'POST',
      headers: as('admin'),
    });
    expect(release.status).toBe(409);
  });

  it('enforces streaming size limit for both sized and chunked uploads and leaves no files behind', async () => {
    const archive = makeOrcaThreeMf([1]);
    // Set exact limit to archive.length: exact-size upload succeeds, +1 byte fails with 413!
    const exactFiles = createJobFileStore(dataDir, { maxUploadBytes: archive.length });
    const app = testApp({}, undefined, undefined, { queue, jobFiles: exactFiles });

    const exactMp = buildMultipart([
      { kind: 'file', name: 'file', filename: 'exact.gcode.3mf', data: archive },
    ]);
    const okRes = await app.request('/api/files/local', {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': exactMp.contentType },
      body: new Uint8Array(exactMp.body),
    });
    expect(okRes.status).toBe(201);
    expect(countStored('files')).toBe(1);

    // Oversized by 1 byte, sent as a chunked stream WITHOUT Content-Length
    const tooBigFiles = createJobFileStore(dataDir, { maxUploadBytes: archive.length - 1 });
    const strictApp = testApp({}, undefined, undefined, { queue, jobFiles: tooBigFiles });
    const overMp = buildMultipart([
      { kind: 'file', name: 'file', filename: 'over.gcode.3mf', data: archive },
    ]);
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < overMp.body.length; i += 256) {
          controller.enqueue(new Uint8Array(overMp.body.subarray(i, i + 256)));
        }
        controller.close();
      },
    });
    const overRes = await strictApp.request('/api/files/local', {
      method: 'POST',
      headers: {
        'X-API-Key': TEST_TOKENS.slicer,
        'Content-Type': overMp.contentType,
        'Accept-Language': 'de',
      },
      body: chunkedStream,
      duplex: 'half',
    } as RequestInit);

    expect(overRes.status).toBe(413);
    const err = (await overRes.json()) as ErrorResponse;
    expect(err.error.code).toBe('payload_too_large');
    expect(err.error.message).toContain('MiB');
    // Still only the 1 file from the earlier successful upload; partial file was deleted.
    expect(countStored('files')).toBe(1);

    // Fast-fail on oversized Content-Length header
    const fastFail = await strictApp.request('/api/files/local', {
      method: 'POST',
      headers: {
        'X-API-Key': TEST_TOKENS.slicer,
        'Content-Type': overMp.contentType,
        'Content-Length': String(1024 * 1024 * 500),
      },
      body: new Uint8Array(overMp.body),
    });
    expect(fastFail.status).toBe(413);
    expect(countStored('files')).toBe(1);
  });

  it('refuses panel token and invalid inputs cleanly without leaving orphaned files on disk', async () => {
    const app = testApp({}, undefined, undefined, { queue, jobFiles });
    const archive = makeOrcaThreeMf([1, 2]);

    // Panel token cannot upload (403, nothing written)
    const panelMp = buildMultipart([
      { kind: 'file', name: 'file', filename: 'a.gcode.3mf', data: archive },
      { kind: 'field', name: 'plateindex', value: '1' },
    ]);
    const panelRes = await app.request('/api/files/local', {
      method: 'POST',
      headers: as('panel', { 'Content-Type': panelMp.contentType }),
      body: new Uint8Array(panelMp.body),
    });
    expect(panelRes.status).toBe(403);
    expect(countStored('files')).toBe(0);

    // Non-multipart -> 415
    const notMp = await app.request('/api/files/local', {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(notMp.status).toBe(415);

    // Invalid plateindex -> 400 and file cleaned up
    const badPlateMp = buildMultipart([
      { kind: 'file', name: 'file', filename: 'a.gcode.3mf', data: archive },
      { kind: 'field', name: 'plateindex', value: '0' },
    ]);
    const badPlate = await app.request('/api/files/local', {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': badPlateMp.contentType },
      body: new Uint8Array(badPlateMp.body),
    });
    expect(badPlate.status).toBe(400);
    expect(countStored('files')).toBe(0);

    // Multi-plate file without plateindex -> 400 and file cleaned up
    const multiNoPlateMp = buildMultipart([
      { kind: 'file', name: 'file', filename: 'multi.gcode.3mf', data: archive },
    ]);
    const multiNoPlate = await app.request('/api/files/local', {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': multiNoPlateMp.contentType },
      body: new Uint8Array(multiNoPlateMp.body),
    });
    expect(multiNoPlate.status).toBe(400);
    expect(countStored('files')).toBe(0);

    // Plain G-code (not a ZIP .gcode.3mf) -> 400 and file cleaned up
    const plainGcodeMp = buildMultipart([
      { kind: 'file', name: 'file', filename: 'raw.gcode', data: Buffer.from('G28\nG1 X10\n') },
    ]);
    const plainGcode = await app.request('/api/files/local', {
      method: 'POST',
      headers: {
        'X-API-Key': TEST_TOKENS.slicer,
        'Content-Type': plainGcodeMp.contentType,
        'Accept-Language': 'de',
      },
      body: new Uint8Array(plainGcodeMp.body),
    });
    expect(plainGcode.status).toBe(400);
    expect(((await plainGcode.json()) as ErrorResponse).error.message).toContain('.gcode.3mf');
    expect(countStored('files')).toBe(0);

    // Two file parts -> 400 and cleaned up
    const twoFilesMp = buildMultipart([
      { kind: 'file', name: 'file', filename: 'one.gcode.3mf', data: makeOrcaThreeMf([1]) },
      { kind: 'file', name: 'file', filename: 'two.gcode.3mf', data: makeOrcaThreeMf([1]) },
    ]);
    const twoFiles = await app.request('/api/files/local', {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': twoFilesMp.contentType },
      body: new Uint8Array(twoFilesMp.body),
    });
    expect(twoFiles.status).toBe(400);
    expect(countStored('files')).toBe(0);

    // Truncated multipart stream without closing boundary -> 400 and partial file deleted
    const boundary = '----TruncatedBoundary';
    const truncated = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cut.gcode.3mf"\r\nContent-Type: application/octet-stream\r\n\r\nPK\x03\x04partial`,
    );
    const truncRes = await app.request('/api/files/local', {
      method: 'POST',
      headers: {
        'X-API-Key': TEST_TOKENS.slicer,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
      body: new Uint8Array(truncated),
    });
    expect(truncRes.status).toBe(400);
    expect(countStored('files')).toBe(0);
  });

  it('documents GET /api/version and POST /api/files/local in OpenAPI', async () => {
    const app = testApp({}, undefined, undefined, { queue, jobFiles });
    const doc = (await (await app.request('/api/openapi.json', { headers: as('admin') })).json()) as {
      paths: Record<string, Record<string, { 'x-roles'?: string[]; security?: unknown[] }>>;
      components: { schemas: Record<string, unknown> };
    };

    expect(doc.paths['/api/version']?.get).toMatchObject({
      'x-roles': ['slicer', 'admin'],
      security: [{ bearer: [] }, { api_key: [] }],
    });
    expect(doc.paths['/api/files/local']?.post).toMatchObject({
      'x-roles': ['slicer', 'admin'],
      security: [{ bearer: [] }, { api_key: [] }],
    });
    expect(doc.components.schemas).toHaveProperty('OctoPrintVersion');
    expect(doc.components.schemas).toHaveProperty('OctoPrintUploadResponse');
  });
});
