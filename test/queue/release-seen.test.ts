// A release applies only to what the person saw (to-do `release-seen-mapping`): every job carries
// `preflight_fingerprint`, and `POST /api/jobs/{id}/release` with it is refused (409, the job in the answer) when
// the fresh pre-flight maps the filaments differently or has a new warning.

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
import { samePrintMapping } from '../../src/services/preflight/mapping.ts';
import type { PrinterStateSource } from '../../src/services/printer/source.ts';
import { createPrinterService, type PrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import type { PreflightWarning, PrintAmsMapping } from '../../src/shared/preflight.ts';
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
/** The one PLA spool in the AMS: its slot, colour and what is left of it. */
let spool: { slot: number; color: string; remain: number };

/** The printer with the spool as `spool` says. */
function spoolSource(): PrinterStateSource {
  const base = readyP2sSource(() => spool.slot);
  return {
    ...base,
    current: () => {
      const snapshot = base.current();
      const [unit] = snapshot.ams;
      const [tray] = unit!.trays;
      unit!.trays[0] = { ...tray!, color_hex: spool.color, remain_percent: spool.remain };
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
  queue = createQueueService({ db, log: capturingLogger().log, now: () => clock });
  printer = createPrinterService({
    source: spoolSource(),
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => '2026-12-17T10:05:00Z',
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
const recheck = () => queue.recheckQueued(releasePreflightCheck(() => printer.snapshot()));

const SLOT_0 = { use_ams: true, ams_mapping: [0], ams_mapping2: [{ ams_id: 0, slot_id: 0 }] };
const SLOT_2 = { use_ams: true, ams_mapping: [2], ams_mapping2: [{ ams_id: 0, slot_id: 2 }] };

describe('preflight_fingerprint on every job', () => {
  it('is carried by every job answer and stands for the mapping and the warnings of preflight_result', async () => {
    const uploaded = await slicerUpload();
    expect(uploaded.preflight_result?.print_mapping).toEqual(SLOT_0);
    expect(uploaded.preflight_fingerprint).toMatch(/^[0-9a-f]{10}$/);
    expect((await getJob(uploaded.id)).preflight_fingerprint).toBe(uploaded.preflight_fingerprint);

    spool.color = '#0000FFFF';
    recheck();
    const warned = await getJob(uploaded.id);
    expect(warned.preflight_result?.warnings.map((w) => w.code)).toEqual(['color_mismatch']);
    expect(warned.preflight_fingerprint).toMatch(/^[0-9a-f]{10}\.[0-9a-f]{10}$/);
    expect(warned.preflight_fingerprint.split('.')[0]).toBe(uploaded.preflight_fingerprint);
  });

  it('stays the same through a re-check that changes nothing, and through grams that drift', async () => {
    spool.remain = 1;
    const uploaded = await slicerUpload();
    expect(uploaded.preflight_result?.warnings.map((w) => [w.code, w.remaining_grams])).toEqual([
      ['low_filament', 10],
    ]);

    clock = '2026-12-18T10:05:00Z';
    recheck();
    const same = await getJob(uploaded.id);
    expect(same.preflight_result?.checked_at).toBe('2026-12-18T10:05:00Z');
    expect(same.preflight_fingerprint).toBe(uploaded.preflight_fingerprint);

    spool.remain = 0;
    recheck();
    const drifted = await getJob(uploaded.id);
    expect(drifted.preflight_result?.warnings.map((w) => [w.code, w.remaining_grams])).toEqual([
      ['low_filament', 0],
    ]);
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

    spool.color = '#0000FFFF';
    const refused = await release(uploaded.id, uploaded.preflight_fingerprint, 'de');
    expect(refused.status).toBe(409);
    const body = ReleaseConflictSchema.parse(await refused.json());
    expect(body.error.message).toBe(
      'Die Vorabprüfung hat eine neue Warnung gefunden, seit der Job angezeigt wurde. Prüfe den Job und gib ihn erneut frei.',
    );
    expect(body.job?.preflight_result?.warnings.map((w) => w.code)).toEqual(['color_mismatch']);
    expect(body.job?.preflight_result?.print_mapping).toEqual(SLOT_0);

    // The person saw the warning; it goes away again before the release: nothing new, released.
    const seenWithWarning = body.job!.preflight_fingerprint;
    spool.color = '#FFFFFFFF';
    const released = await release(uploaded.id, seenWithWarning);
    expect(released.status).toBe(200);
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
