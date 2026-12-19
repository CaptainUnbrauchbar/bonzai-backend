// A release applies only to what the person saw (to-do `release-seen-mapping`): every job carries
// `preflight_fingerprint`, and `POST /api/jobs/{id}/release` with it is refused (409, the job in the answer) when
// the fresh pre-flight maps the filaments differently, finds another spool in a mapped slot or has a new warning.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import {
  compareSeen,
  preflightFingerprint,
  printMappingKey,
} from '../../src/services/preflight/fingerprint.ts';
import { samePrintMapping, type SpoolRemainingInfo } from '../../src/services/preflight/mapping.ts';
import { prepareStart, StartRefusedError, startInputForJob } from '../../src/services/printer/control.ts';
import type { PrinterStateSource } from '../../src/services/printer/source.ts';
import { createPrinterService, type PrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { EMPTY_JOB_METADATA, type JobMetadata } from '../../src/services/queue/store.ts';
import type { FilamentMappingEntry, PreflightWarning, PrintAmsMapping } from '../../src/shared/preflight.ts';
import { JobSchema, ReleaseConflictSchema, type Job } from '../../src/shared/queue.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { OctoPrintUploadResponseSchema } from '../../src/shared/slicer.ts';
import { as, capturingLogger, TEST_TOKENS, testApp } from '../helpers.ts';
import { buildMultipart, makeOrcaThreeMf, readyP2sSource } from '../upload-fixtures.ts';

let dataDir: string;
let db: Database;
let queue: QueueService;
let printer: PrinterService;
let jobFiles: JobFileStore;
let app: ReturnType<typeof testApp>;
let clock: string;
/** The one PLA spool in the AMS: its slot, colour, what is left of it and its tag's spool id (none without). */
let spool: { slot: number; color: string; remain: number; uuid?: string };
/** What the copy of the app's spools says is left on the spools in the slots (`PrinterService.spools()`). */
let left: SpoolRemainingInfo[];

/** The printer with the spool as `spool` says; its tag id only in the slot details, as the printer reports it. */
function spoolSource(): PrinterStateSource {
  const base = readyP2sSource(() => spool.slot);
  return {
    ...base,
    current: () => {
      const snapshot = base.current();
      const [unit] = snapshot.ams;
      const [tray] = unit!.trays;
      unit!.trays[0] = {
        ...tray!,
        color_hex: spool.color,
        remain_percent: spool.remain,
        // A 1 kg spool, as its tag says: `remain` 1 % is 10 g.
        nominal_weight_g: 1000,
      };
      return snapshot;
    },
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bonzai-release-seen-'));
  db = openDatabase(':memory:');
  migrate(db);
  jobFiles = createJobFileStore(dataDir);
  clock = '2026-12-18T10:00:00Z';
  spool = { slot: 0, color: '#FFFFFFFF', remain: 80 };
  left = [];
  queue = createQueueService({ db, log: capturingLogger().log, now: () => clock });
  printer = createPrinterService({
    source: spoolSource(),
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => '2026-12-17T10:05:00Z',
    slots: () =>
      spool.uuid === undefined
        ? []
        : [{ ams_id: 0, tray_id: spool.slot, present: true, tray_uuid: spool.uuid }],
    spoolRemaining: () => left,
  });
  app = testApp({}, undefined, printer, { queue, jobFiles });
  queue.setPlateType('textured_plate');
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** A white PLA job as OrcaSlicer uploads it; the bridge runs the release pre-flight, the job waits on hold. */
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

async function getJob(id: number, language = 'en'): Promise<Job> {
  const res = await app.request(`/api/jobs/${id}`, { headers: as('panel', { 'Accept-Language': language }) });
  expect(res.status).toBe(200);
  return JobSchema.parse(await res.json());
}

/** A release as a client sends it: with the value it was shown, or (`undefined`) without a body as before. */
const release = (id: number, seen?: string, language = 'en') =>
  app.request(`/api/jobs/${id}/release`, {
    method: 'POST',
    headers: as(
      'admin',
      seen === undefined
        ? { 'Accept-Language': language }
        : { 'Accept-Language': language, 'Content-Type': 'application/json' },
    ),
    ...(seen === undefined ? {} : { body: JSON.stringify({ preflight_fingerprint: seen }) }),
  });

/** What the automatic re-check does after a change of the AMS. */
const recheck = () => queue.recheckQueued(releasePreflightCheck(printer));

const SLOT_0 = { use_ams: true, ams_mapping: [0], ams_mapping2: [{ ams_id: 0, slot_id: 0 }] };
const SLOT_2 = { use_ams: true, ams_mapping: [2], ams_mapping2: [{ ams_id: 0, slot_id: 2 }] };

describe('preflight_fingerprint on every job', () => {
  it('is carried by every job answer and stands for the mapping and the warnings of preflight_result', async () => {
    const uploaded = await slicerUpload();
    expect(uploaded.preflight_result?.print_mapping).toEqual(SLOT_0);
    // The mapping, then what the mapped slots hold, then the print options; no warning.
    expect(uploaded.preflight_fingerprint).toMatch(/^[0-9a-f]{10}\.[0-9a-f]{10}\.o[0-9a-f]{10}$/);
    expect((await getJob(uploaded.id)).preflight_fingerprint).toBe(uploaded.preflight_fingerprint);
    expect(uploaded.preflight_result?.filaments).toEqual([
      expect.objectContaining({
        filament_id: 1,
        target: { kind: 'ams', unit: 0, slot: 0 },
        target_material: 'PLA',
        target_color_hex: '#FFFFFFFF',
      }),
    ]);
    // The spool's tag id stays inside the bridge.
    expect(uploaded.preflight_result?.filaments?.[0]).not.toHaveProperty('target_tray_uuid');

    spool.color = '#0000FFFF';
    recheck();
    const warned = await getJob(uploaded.id);
    expect(warned.preflight_result?.warnings.map((w) => w.code)).toEqual(['color_mismatch']);
    expect(warned.preflight_result?.filaments?.[0]?.target_color_hex).toBe('#0000FFFF');
    expect(warned.preflight_fingerprint).toMatch(/^[0-9a-f]{10}\.[0-9a-f]{10}\.o[0-9a-f]{10}\.[0-9a-f]{10}$/);
    const [mapping, slots] = uploaded.preflight_fingerprint.split('.');
    expect(warned.preflight_fingerprint.split('.')[0]).toBe(mapping);
    expect(warned.preflight_fingerprint.split('.')[1]).not.toBe(slots);
  });

  it('stays the same through a re-check that changes nothing, and through grams that drift', async () => {
    spool.remain = 1;
    const uploaded = await slicerUpload();
    expect(
      uploaded.preflight_result?.warnings.map((w) => [
        w.code,
        'remaining_grams' in w ? w.remaining_grams : null,
      ]),
    ).toEqual([['low_filament', 10]]);

    clock = '2026-12-18T10:05:00Z';
    recheck();
    const same = await getJob(uploaded.id);
    expect(same.preflight_result?.checked_at).toBe('2026-12-18T10:05:00Z');
    expect(same.preflight_fingerprint).toBe(uploaded.preflight_fingerprint);

    spool.remain = 0;
    recheck();
    const drifted = await getJob(uploaded.id);
    expect(
      drifted.preflight_result?.warnings.map((w) => [
        w.code,
        'remaining_grams' in w ? w.remaining_grams : null,
      ]),
    ).toEqual([['low_filament', 0]]);
    expect(drifted.preflight_fingerprint).toBe(uploaded.preflight_fingerprint);
  });
});

describe('POST /api/jobs/{id}/release with the value the person saw', () => {
  it('refuses the old value after a spool swap rewrote the mapping of a job on hold, and takes the new one', async () => {
    const uploaded = await slicerUpload();
    const seen = uploaded.preflight_fingerprint;

    // The spool moves to another slot; the automatic re-check rewrites the kept mapping of the job on hold.
    spool.slot = 2;
    recheck();
    expect(queue.job(uploaded.id)).toMatchObject({ onHold: true, preflight: 'passed', printMapping: SLOT_2 });

    const refused = await release(uploaded.id, seen);
    expect(refused.status).toBe(409);
    const body = ReleaseConflictSchema.parse(await refused.json());
    expect(body.error).toEqual({
      code: 'conflict',
      message:
        'The filaments would now come from other slots than the last pre-flight check showed. Check the job and release it again.',
    });
    // The job as it is now, so that the client shows the new chips at once.
    expect(body.job).toEqual(await getJob(uploaded.id));
    expect(body.job?.preflight_result?.print_mapping).toEqual(SLOT_2);
    expect(body.job?.preflight_fingerprint).not.toBe(seen);
    expect(queue.job(uploaded.id)).toMatchObject({ onHold: true, holdReason: null });

    const released = await release(uploaded.id, body.job!.preflight_fingerprint);
    expect(released.status).toBe(200);
    expect(JobSchema.parse(await released.json())).toMatchObject({ on_hold: false, preflight: 'passed' });
    expect(queue.job(uploaded.id).printMapping).toEqual(SLOT_2);
  });

  it('refuses when the mapping changed only with the check of the release itself', async () => {
    const uploaded = await slicerUpload();
    spool.slot = 2; // no re-check ran: the release's own check sees it

    const refused = await release(uploaded.id, uploaded.preflight_fingerprint);

    expect(refused.status).toBe(409);
    expect(ReleaseConflictSchema.parse(await refused.json()).job?.preflight_result?.print_mapping).toEqual(
      SLOT_2,
    );
  });

  it('refuses a release when a warning is new, in German too, and not when one went away', async () => {
    const uploaded = await slicerUpload();

    // The same spool, nearly used up: the same mapping and slot, a new warning.
    spool.remain = 1;
    const refused = await release(uploaded.id, uploaded.preflight_fingerprint, 'de');
    expect(refused.status).toBe(409);
    const body = ReleaseConflictSchema.parse(await refused.json());
    expect(body.error.message).toBe(
      'Die Vorabprüfung hat eine neue Warnung gefunden, seit der Auftrag angezeigt wurde. Prüfe den Auftrag und gib ihn erneut frei.',
    );
    expect(body.job?.preflight_result?.warnings.map((w) => w.code)).toEqual(['low_filament']);
    expect(body.job?.preflight_result?.print_mapping).toEqual(SLOT_0);

    // The person saw the warning; it goes away again before the release: nothing new, released.
    const seenWithWarning = body.job!.preflight_fingerprint;
    spool.remain = 80;
    const released = await release(uploaded.id, seenWithWarning);
    expect(released.status).toBe(200);
  });

  it('refuses another spool in a mapped slot although the mapping stays (a swap within a colour family)', async () => {
    spool.uuid = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
    const uploaded = await slicerUpload();
    const seen = uploaded.preflight_fingerprint;

    // A re-check, and a re-read of the same spool's tag, report the same values: the value stays.
    clock = '2026-12-18T10:05:00Z';
    recheck();
    expect((await getJob(uploaded.id)).preflight_fingerprint).toBe(seen);

    // Another spool of the same material and colour (another tag id): not what the person saw.
    spool.uuid = '0F1E2D3C4B5A69788796A5B4C3D2E1F0';
    const other = await release(uploaded.id, seen);
    expect(other.status).toBe(409);
    const body = ReleaseConflictSchema.parse(await other.json());
    expect(body.error.message).toBe(
      'Another spool now sits in a slot this job prints from than the pre-flight check showed. Check the job and release it again.',
    );
    expect(body.job?.preflight_result?.print_mapping).toEqual(SLOT_0);
    // The tag id is kept with the job's result, and never in an answer.
    expect(queue.job(uploaded.id).preflightResult?.filaments?.[0]?.target_tray_uuid).toBe(
      '0F1E2D3C4B5A69788796A5B4C3D2E1F0',
    );
    expect(JSON.stringify(body)).not.toContain('0F1E2D3C4B5A69788796A5B4C3D2E1F0');

    // With what the job shows now, it is released.
    expect((await release(uploaded.id, body.job!.preflight_fingerprint)).status).toBe(200);

    // A spool without a tag in another shade (white for an ivory): same slot and material, another colour.
    spool.uuid = undefined;
    const tagless = await slicerUpload();
    spool.color = '#FFFFF0FF';
    const shade = await release(tagless.id, tagless.preflight_fingerprint, 'de');
    expect(shade.status).toBe(409);
    expect(ReleaseConflictSchema.parse(await shade.json()).error.message).toBe(
      'In einem Fach, aus dem dieser Auftrag druckt, liegt jetzt eine andere Spule als bei der Vorabprüfung. Prüfe den Auftrag und gib ihn erneut frei.',
    );
    expect(queue.job(tagless.id).onHold).toBe(true);
  });

  it('refuses a release of a job that had no result when the person saw it, with a text of its own', async () => {
    // The same file once more, added without a pre-flight (as the upload of the app does before its first check).
    const { filename, filePath, plate, ...model } = queue.job((await slicerUpload()).id);
    const metadata = Object.fromEntries(
      Object.keys(EMPTY_JOB_METADATA).map((key) => [key, model[key as keyof typeof model]]),
    ) as Partial<JobMetadata>;

    for (const [language, text] of [
      ['en', 'This job has not been checked yet. Look at its pre-flight check first, then release it.'],
      [
        'de',
        'Dieser Auftrag wurde noch nicht geprüft. Sieh dir zuerst seine Vorabprüfung an und gib ihn dann frei.',
      ],
    ] as const) {
      const pending = queue.add({ filename, filePath, plate, metadata });
      expect(pending.preflightResult).toBeNull();
      const seen = (await getJob(pending.id)).preflight_fingerprint;
      const res = await release(pending.id, seen, language);
      expect(res.status, language).toBe(409);
      expect(((await res.json()) as ErrorResponse).error.message).toBe(text);
    }
  });

  it('answers a value made from a result stored before the slots were kept with the neutral text', async () => {
    spool.uuid = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
    const uploaded = await slicerUpload();
    // The job as a bridge before this change stored it: the result without the per-filament entries.
    const { filaments: _filaments, ...old } = queue.job(uploaded.id).preflightResult!;
    db.run('UPDATE jobs SET preflight_result_json = ? WHERE id = ?', JSON.stringify(old), uploaded.id);
    const seen = (await getJob(uploaded.id)).preflight_fingerprint;
    expect(seen).not.toBe(uploaded.preflight_fingerprint);

    // The automatic re-check after the deploy keeps the entries; the old value no longer stands, but no spool moved.
    recheck();
    for (const [language, text] of [
      [
        'en',
        "The pre-flight check's result changed since it was shown. Look at the job again and release it.",
      ],
      [
        'de',
        'Das Ergebnis der Vorabprüfung hat sich geändert, seit es angezeigt wurde. Sieh dir den Auftrag erneut an und gib ihn frei.',
      ],
    ] as const) {
      const res = await release(uploaded.id, seen, language);
      expect(res.status, language).toBe(409);
      const body = ReleaseConflictSchema.parse(await res.json());
      expect(body.error.message).toBe(text);
      expect(body.job?.preflight_fingerprint).toBe(uploaded.preflight_fingerprint);
    }
    expect((await release(uploaded.id, uploaded.preflight_fingerprint)).status).toBe(200);
  });

  it('takes a tag id that arrives a report after the contents through the re-check, without a refusal', async () => {
    const uploaded = await slicerUpload();
    // The tag is read: the contents stay, the id arrives with the next report.
    spool.uuid = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
    recheck();
    const now = await getJob(uploaded.id);
    expect(now.preflight_fingerprint).not.toBe(uploaded.preflight_fingerprint);
    expect((await release(uploaded.id, now.preflight_fingerprint)).status).toBe(200);
  });

  it('keeps the tag id out of the snapshot that the slicer reads, and the start reads it as the release did', async () => {
    spool.uuid = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
    const res = await app.request('/api/printer', { headers: { 'X-API-Key': TEST_TOKENS.slicer } });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(spool.uuid);

    // The start's pre-flight reads the ids of the slot details too: a start that keeps its result (a refused one)
    // leaves the job with the value a re-check would give it.
    const uploaded = await slicerUpload();
    const job = queue.job(uploaded.id);
    let refused: unknown;
    try {
      prepareStart(
        { ...startInputForJob(job, 'bonzai-1-clip.gcode.3mf', '1'), releasedMapping: SLOT_2 },
        '1',
        {
          reading: printer.snapshot(),
          plate: { state: 'clear', type: 'textured_plate' },
          filamentChanging: false,
          spoolIds: printer.spoolIds(),
        },
      );
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(StartRefusedError);
    expect((refused as StartRefusedError).preflight.filaments[0]?.target_tray_uuid).toBe(spool.uuid);
  });

  it('releases with a current value, and keeps the value through the release', async () => {
    const uploaded = await slicerUpload();
    clock = '2026-12-18T10:30:00Z';
    recheck();

    const res = await release(uploaded.id, uploaded.preflight_fingerprint);

    expect(res.status).toBe(200);
    const job = JobSchema.parse(await res.json());
    expect(job).toMatchObject({ on_hold: false, preflight: 'passed' });
    expect(job.preflight_fingerprint).toBe(uploaded.preflight_fingerprint);
  });

  it('behaves as before without the value: a mapping rewritten by the re-check is released unseen', async () => {
    // The gap this to-do closes once the panel and the app send the value.
    const uploaded = await slicerUpload();
    spool.slot = 2;
    recheck();

    const res = await release(uploaded.id);

    expect(res.status).toBe(200);
    expect(queue.job(uploaded.id)).toMatchObject({ onHold: false, printMapping: SLOT_2 });
  });

  it.each(['release, re-check, release', 're-check, release, release'])(
    'never lets a stale release through when two releases and a re-check come in the order %s',
    async (order) => {
      const uploaded = await slicerUpload();
      // The panel and the app both show the job with the spool in slot 0.
      const panelSaw = uploaded.preflight_fingerprint;
      const appSaw = (await getJob(uploaded.id)).preflight_fingerprint;
      spool.slot = 2;

      const steps =
        order === 'release, re-check, release'
          ? [() => release(uploaded.id, panelSaw), recheck, () => release(uploaded.id, appSaw)]
          : [recheck, () => release(uploaded.id, panelSaw), () => release(uploaded.id, appSaw)];
      const answers: Response[] = [];
      for (const step of steps) {
        const answer = await step();
        if (answer instanceof Response) answers.push(answer);
      }

      expect(answers.map((a) => a.status)).toEqual([409, 409]);
      expect(queue.job(uploaded.id)).toMatchObject({
        onHold: true,
        preflight: 'passed',
        printMapping: SLOT_2,
      });
      // Whoever releases with what the job shows now releases it.
      const shown = ReleaseConflictSchema.parse(await answers[1]!.json()).job!.preflight_fingerprint;
      expect((await release(uploaded.id, shown)).status).toBe(200);
      expect(queue.job(uploaded.id)).toMatchObject({ onHold: false, printMapping: SLOT_2 });
    },
  );

  it('refuses a value it cannot read as not current, and an invalid body as before', async () => {
    const uploaded = await slicerUpload();

    expect((await release(uploaded.id, 'not-a-value')).status).toBe(409);
    expect(queue.job(uploaded.id).onHold).toBe(true);

    const empty = await release(uploaded.id, '');
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as ErrorResponse).error.code).toBe('validation_error');

    const text = await app.request(`/api/jobs/${uploaded.id}/release`, {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'text/plain' }),
      body: 'abc',
    });
    expect(text.status).toBe(415);

    const big = await app.request(`/api/jobs/${uploaded.id}/release`, {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ preflight_fingerprint: 'a'.repeat(2000) }),
    });
    expect(big.status).toBe(413);
    expect(queue.job(uploaded.id).onHold).toBe(true);
  });

  it.each<[string, Record<string, string>, string | undefined]>([
    ['a JSON Content-Type and an empty body', { 'Content-Type': 'application/json' }, ''],
    ['a JSON Content-Type and a blank body', { 'Content-Type': 'application/json; charset=utf-8' }, ' \n '],
    ['another Content-Type and an empty body', { 'Content-Type': 'text/plain' }, ''],
    ['a form Content-Type and no body', { 'Content-Type': 'application/x-www-form-urlencoded' }, undefined],
  ])('takes %s as no body, as before', async (_label, headers, body) => {
    const uploaded = await slicerUpload();

    const res = await app.request(`/api/jobs/${uploaded.id}/release`, {
      method: 'POST',
      headers: as('admin', headers),
      ...(body === undefined ? {} : { body }),
    });

    expect(res.status).toBe(200);
    expect(queue.job(uploaded.id).onHold).toBe(false);
  });

  it('refuses a token that may not release before it reads a body, also one over the limit', async () => {
    const uploaded = await slicerUpload();
    const big = JSON.stringify({ preflight_fingerprint: 'a'.repeat(2000) });

    const slicer = await app.request(`/api/jobs/${uploaded.id}/release`, {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': 'application/json' },
      body: big,
    });
    expect(slicer.status).toBe(403);

    const admin = await app.request(`/api/jobs/${uploaded.id}/release`, {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: big,
    });
    expect(admin.status).toBe(413);
  });

  it('documents the body as a strict component that the framework does not validate on its own', async () => {
    const res = await app.request('/api/openapi.json', { headers: as() });
    const doc = (await res.json()) as {
      components: { schemas: Record<string, { additionalProperties?: boolean }> };
      paths: Record<string, { post: { requestBody: unknown } }>;
    };
    expect(doc.components.schemas.ReleaseJobRequest?.additionalProperties).toBe(false);
    expect(doc.paths['/api/jobs/{id}/release']?.post.requestBody).toEqual({
      required: false,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ReleaseJobRequest' } } },
    });
  });

  it('refuses a misspelt key instead of reading it as "no value"', async () => {
    const uploaded = await slicerUpload();

    const res = await app.request(`/api/jobs/${uploaded.id}/release`, {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ preflight_fingerprnt: uploaded.preflight_fingerprint }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorResponse).error.code).toBe('validation_error');
    expect(queue.job(uploaded.id).onHold).toBe(true);
  });

  it('never compares what a person saw with no fresh result', async () => {
    const uploaded = await slicerUpload();
    const release3 = queue.release as (id: number, check: undefined, seen: string) => unknown;
    expect(() => release3(uploaded.id, undefined, uploaded.preflight_fingerprint)).toThrow(
      /needs a fresh pre-flight/,
    );
    expect(queue.job(uploaded.id).onHold).toBe(true);
  });
});

describe('the value and the rule for a released job share one notion of "another mapping"', () => {
  const mappings: (PrintAmsMapping | null)[] = [
    null,
    SLOT_0,
    SLOT_2,
    { use_ams: false, ams_mapping: [-1], ams_mapping2: [{ ams_id: 255, slot_id: 0 }] },
    {
      use_ams: true,
      ams_mapping: [0, -1],
      ams_mapping2: [
        { ams_id: 0, slot_id: 0 },
        { ams_id: 255, slot_id: 255 },
      ],
    },
    {
      use_ams: true,
      ams_mapping: [0, 1],
      ams_mapping2: [
        { ams_id: 0, slot_id: 0 },
        { ams_id: 0, slot_id: 1 },
      ],
    },
    { use_ams: true, ams_mapping: [128], ams_mapping2: [{ ams_id: 128, slot_id: 0 }] },
  ];

  it('gives two mappings the same key exactly when samePrintMapping calls them the same', () => {
    for (const a of mappings) {
      for (const b of mappings) {
        if (a === null || b === null) continue;
        expect(printMappingKey(a) === printMappingKey(b), `${printMappingKey(a)} ${printMappingKey(b)}`).toBe(
          samePrintMapping(a, b),
        );
        expect(printMappingKey(structuredClone(a))).toBe(printMappingKey(a));
      }
    }
  });

  it('compares warnings by code, filament, slot and colours, not by grams or order', () => {
    const colour: PreflightWarning = {
      code: 'color_mismatch',
      scope: 'job',
      filament_id: 1,
      target: { kind: 'ams', unit: 0, slot: 0 },
      expected: '#FFFFFF',
      actual: '#0000FF',
    };
    const low: PreflightWarning = {
      code: 'low_filament',
      scope: 'job',
      target: { kind: 'ams', unit: 0, slot: 0 },
      required_grams: 15,
      remaining_grams: 10,
      estimated: true,
    };
    const seen = preflightFingerprint({ print_mapping: SLOT_0, warnings: [colour, low] });

    expect(preflightFingerprint({ print_mapping: SLOT_0, warnings: [low, colour] })).toBe(seen);
    expect(
      compareSeen(seen, { print_mapping: SLOT_0, warnings: [{ ...low, remaining_grams: 3 }, colour] }),
    ).toBe('current');
    expect(compareSeen(seen, { print_mapping: SLOT_0, warnings: [low] })).toBe('current');
    expect(compareSeen(seen, { print_mapping: SLOT_0, warnings: [{ ...colour, actual: '#FF0000' }] })).toBe(
      'new_warning',
    );
    expect(
      compareSeen(seen, {
        print_mapping: SLOT_0,
        warnings: [{ ...low, target: { kind: 'ams', unit: 0, slot: 1 } }],
      }),
    ).toBe('new_warning');
    expect(compareSeen(seen, { print_mapping: SLOT_2, warnings: [colour, low] })).toBe('mapping_changed');
    expect(compareSeen(preflightFingerprint(null), { print_mapping: SLOT_0, warnings: [] })).toBe(
      'mapping_changed',
    );
  });
});

describe('what the mapped slots held, in the value', () => {
  const entry = (overrides: Partial<FilamentMappingEntry> = {}): FilamentMappingEntry => ({
    filament_id: 1,
    type: 'PLA',
    color_hex: '#00AE42',
    used_grams: 5,
    status: 'mapped',
    match_kind: 'auto_exact',
    target: { kind: 'ams', unit: 0, slot: 1 },
    candidates: [{ kind: 'ams', unit: 0, slot: 1 }],
    target_material: 'PLA',
    target_color_hex: '#00AE42FF',
    target_tray_uuid: null,
    ...overrides,
  });
  const result = (filaments: FilamentMappingEntry[]) => ({ print_mapping: SLOT_0, warnings: [], filaments });

  it('changes with the material, colour or tag id of a mapped slot, not with grams, candidates or unmapped entries', () => {
    const seen = preflightFingerprint(result([entry()]));
    expect(compareSeen(seen, result([entry({ used_grams: 9, candidates: [] })]))).toBe('current');
    expect(
      compareSeen(seen, result([entry(), entry({ filament_id: 2, status: 'ambiguous', target: null })])),
    ).toBe('current');
    expect(compareSeen(seen, result([entry({ target_color_hex: '#1F6C3FFF' })]))).toBe('spool_changed');
    expect(compareSeen(seen, result([entry({ target_material: 'PETG' })]))).toBe('spool_changed');
    expect(compareSeen(seen, result([entry({ target_tray_uuid: 'A1B2C3D4E5F60718293A4B5C6D7E8F90' })]))).toBe(
      'spool_changed',
    );
    expect(compareSeen(seen, { ...result([entry()]), print_mapping: SLOT_2 })).toBe('mapping_changed');
  });

  it('takes an opaque colour with or without its alpha as one colour, and keeps a real alpha', () => {
    const seen = preflightFingerprint(result([entry({ target_color_hex: '#00ae42' })]));
    expect(compareSeen(seen, result([entry({ target_color_hex: '#00AE42FF' })]))).toBe('current');
    expect(compareSeen(seen, result([entry({ target_color_hex: '#00AE4280' })]))).toBe('spool_changed');
  });

  it('counts only the warnings of the pre-flight, not one a start wrote onto the result', () => {
    const seen = preflightFingerprint(result([entry()]));
    const startWarning = {
      code: 'k_profile_not_selected',
      scope: 'moment',
      target: { kind: 'ams', unit: 0, slot: 1 },
    };
    expect(compareSeen(seen, { ...result([entry()]), warnings: [startWarning] })).toBe('current');
    expect(preflightFingerprint({ ...result([entry()]), warnings: [startWarning] })).toBe(seen);
  });
});

describe("the copy's weight of the spools in the release pre-flight (to-do preflight-spool-remaining)", () => {
  const inSlot0 = (grams: number): SpoolRemainingInfo[] => [
    { target: { kind: 'ams', unit: 0, slot: 0 }, remaining_grams: grams },
  ];

  it('warns at the upload when the slot has less than the job takes, before the AMS estimate', async () => {
    // The AMS estimates 800 g (80 % of a 1 kg spool); the copy says 10 g: the app's weight counts.
    left = inSlot0(10);
    const uploaded = await slicerUpload();
    expect(uploaded.preflight).toBe('passed');
    expect(uploaded.preflight_result?.warnings).toEqual([
      expect.objectContaining({
        code: 'low_filament',
        target: { kind: 'ams', unit: 0, slot: 0 },
        required_grams: 15,
        remaining_grams: 10,
        estimated: false,
      }),
    ]);
  });

  it('gives no warning with enough left, nor where the copy has no weight', async () => {
    left = inSlot0(400);
    expect((await slicerUpload()).preflight_result?.warnings).toEqual([]);
    left = [];
    expect((await slicerUpload()).preflight_result?.warnings).toEqual([]);
  });

  it('releases what was seen when only the grams changed, and refuses when the warning is new', async () => {
    left = inSlot0(10);
    const uploaded = await slicerUpload();
    // A booking took a few grams more: the same warning, other grams.
    left = inSlot0(7);
    recheck();
    const drifted = await getJob(uploaded.id);
    expect(drifted.preflight_result?.warnings[0]).toMatchObject({ code: 'low_filament', remaining_grams: 7 });
    expect(drifted.preflight_fingerprint).toBe(uploaded.preflight_fingerprint);
    expect((await release(uploaded.id, uploaded.preflight_fingerprint)).status).toBe(200);

    // Another job, seen with enough left; the spool is weighed with too little before the release.
    left = inSlot0(400);
    const other = await slicerUpload();
    left = inSlot0(12);
    const refused = await release(other.id, other.preflight_fingerprint);
    expect(refused.status).toBe(409);
    const body = ReleaseConflictSchema.parse(await refused.json());
    expect(body.job?.preflight_result?.warnings.map((w) => w.code)).toEqual(['low_filament']);
    expect(queue.job(other.id)).toMatchObject({ onHold: true });
  });
});
