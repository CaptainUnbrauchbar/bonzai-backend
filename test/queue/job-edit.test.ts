// A person changes a job on hold (to-do `bridge-job-edit-api`): the slots chosen by hand, which every pre-flight of
// the job then maps with (release, start, the automatic re-check), the print options of `project_file`, and the
// link to a print request of the app.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { prepareStart, startInputForJob } from '../../src/services/printer/control.ts';
import type { PrinterStateSource } from '../../src/services/printer/source.ts';
import { createPrinterService, type PrinterService } from '../../src/services/printer/snapshot.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { releasePreflightCheck } from '../../src/services/queue/intake.ts';
import { createQueueRevision } from '../../src/services/queue/revision.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import type { AmsTray } from '../../src/shared/printer.ts';
import { JobSchema, type Job } from '../../src/shared/queue.ts';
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
/** The AMS: two PLA slots in other colours than the file's green (ambiguous) and a PETG slot. */
let trays: AmsTray[];

const tray = (slot: number, material: string, color: string | null): AmsTray => ({
  slot,
  present: true,
  material,
  name: null,
  color_hex: color,
  remain_percent: 80,
  bambu_spool: true,
  in_use: false,
  filament_id: null,
});

function amsSource(): PrinterStateSource {
  const base = readyP2sSource();
  return {
    ...base,
    current: () => {
      const snapshot = base.current();
      snapshot.ams[0]!.trays = trays.map((t) => ({ ...t }));
      return snapshot;
    },
  };
}

function newQueue() {
  return createQueueService({ db, log: capturingLogger().log, now: () => '2026-12-18T10:00:00Z' });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bonzai-job-edit-'));
  db = openDatabase(':memory:');
  migrate(db);
  jobFiles = createJobFileStore(dataDir);
  trays = [tray(0, 'PLA', '#000000FF'), tray(1, 'PETG', '#00AE42FF'), tray(2, 'PLA', '#FFFFFFFF')];
  queue = newQueue();
  printer = createPrinterService({
    source: amsSource(),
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

/** A green PLA job as OrcaSlicer uploads it: two PLA slots, neither green, so the automatic mapping is ambiguous. */
async function upload(): Promise<Job> {
  const mp = buildMultipart([
    {
      kind: 'file',
      name: 'file',
      filename: 'clip.gcode.3mf',
      data: makeOrcaThreeMf([1], { material: 'PLA', color: '#00AE42', plateType: 'textured_plate' }),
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

const patch = (id: number, body: unknown, kind: 'admin' | 'panel' | 'slicer' = 'admin', language = 'en') =>
  app.request(`/api/jobs/${id}`, {
    method: 'PATCH',
    headers:
      kind === 'slicer'
        ? { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': 'application/json' }
        : as(kind, { 'Content-Type': 'application/json', 'Accept-Language': language }),
    body: JSON.stringify(body),
  });

const release = (id: number, seen: string) =>
  app.request(`/api/jobs/${id}/release`, {
    method: 'POST',
    headers: as('panel', { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ preflight_fingerprint: seen }),
  });

const slot = (s: number) => ({ kind: 'ams' as const, unit: 0, slot: s });
const bySlot2 = { filament_overrides: [{ filament_id: 1, target: slot(2) }] };

/** The `project_file` command the start would send for the job, against the printer as it is now. */
function startCommand(id: number) {
  const snapshot = printer.snapshot();
  const command = prepareStart(startInputForJob(queue.job(id), 'bonzai-1-clip.gcode.3mf', '123456789'), '1', {
    reading: snapshot,
    plate: { state: 'clear', type: 'textured_plate' },
    filamentChanging: false,
    spoolIds: printer.spoolIds(),
  });
  return (command.payload as { print: Record<string, unknown> }).print;
}

describe('slots chosen by hand', () => {
  it('resolve an ambiguous job: it passes, is released and starts with the chosen slot', async () => {
    const uploaded = await upload();
    expect(uploaded.preflight).toBe('blocked');
    expect(uploaded.preflight_result?.blockers.map((b) => b.code)).toEqual(['filament_ambiguous']);
    expect(uploaded.filament_overrides).toEqual([]);

    const res = await patch(uploaded.id, bySlot2, 'panel');
    expect(res.status).toBe(200);
    const edited = JobSchema.parse(await res.json());
    expect(edited).toMatchObject({
      on_hold: true,
      preflight: 'passed',
      filament_overrides: bySlot2.filament_overrides,
    });
    expect(edited.preflight_result?.print_mapping?.ams_mapping).toEqual([2]);
    expect(edited.preflight_result?.filaments?.[0]).toMatchObject({ match_kind: 'manual', target: slot(2) });
    // White for green: a strong colour deviation warns, it does not block.
    expect(edited.preflight_result?.warnings.map((w) => w.code)).toEqual(['color_mismatch']);
    expect(edited.preflight_fingerprint).not.toBe(uploaded.preflight_fingerprint);

    expect((await release(uploaded.id, edited.preflight_fingerprint)).status).toBe(200);
    expect(queue.job(uploaded.id)).toMatchObject({ onHold: false, printMapping: { ams_mapping: [2] } });

    // The start's own pre-flight maps with the same hand choice: the released mapping, nothing changed.
    const print = startCommand(uploaded.id);
    expect(print.ams_mapping).toEqual([2]);
    expect(print.ams_mapping2).toEqual([{ ams_id: 0, slot_id: 2 }]);
  });

  it('keep a slot with another material blocked, and an empty slot blocked with its reason', async () => {
    const uploaded = await upload();

    const petg = JobSchema.parse(
      await (await patch(uploaded.id, { filament_overrides: [{ filament_id: 1, target: slot(1) }] })).json(),
    );
    expect(petg.preflight).toBe('blocked');
    expect(petg.preflight_result?.blockers).toMatchObject([
      { code: 'filament_material_mismatch', filament_id: 1, expected: 'PLA', actual: 'PETG' },
    ]);
    expect((await release(uploaded.id, petg.preflight_fingerprint)).status).toBe(409);

    const empty = JobSchema.parse(
      await (await patch(uploaded.id, { filament_overrides: [{ filament_id: 1, target: slot(3) }] })).json(),
    );
    expect(empty.preflight_result?.blockers.map((b) => b.code)).toEqual(['filament_target_empty']);
    expect(queue.job(uploaded.id).onHold).toBe(true);
  });

  it('survive a restart and the automatic re-check, follow a spool swap in the slot, and can be taken back', async () => {
    const uploaded = await upload();
    await patch(uploaded.id, bySlot2);

    // A restart: a new service over the same database.
    queue = newQueue();
    expect(queue.job(uploaded.id).filamentOverrides).toEqual(bySlot2.filament_overrides);
    const [rechecked] = queue.recheckQueued(releasePreflightCheck(printer));
    expect(rechecked).toMatchObject({ preflight: 'passed', printMapping: { ams_mapping: [2] } });

    // Another spool in the chosen slot: the choice stays, the pre-flight judges the new spool.
    trays[2] = tray(2, 'PETG', '#FFFFFFFF');
    const [swapped] = queue.recheckQueued(releasePreflightCheck(printer));
    expect(swapped?.preflightResult?.blockers.map((b) => b.code)).toEqual(['filament_material_mismatch']);
    expect(swapped?.filamentOverrides).toEqual(bySlot2.filament_overrides);
    trays[2] = tray(2, 'PLA', '#FFFFFFFF');

    // Automatic again: ambiguous as before.
    app = testApp({}, undefined, printer, { queue, jobFiles });
    const automatic = JobSchema.parse(await (await patch(uploaded.id, { filament_overrides: null })).json());
    expect(automatic.filament_overrides).toEqual([]);
    expect(automatic.preflight_result?.blockers.map((b) => b.code)).toEqual(['filament_ambiguous']);
  });

  it("are a person's decision under the colour rules: no ambiguity, a warning only for another colour family", async () => {
    const uploaded = await upload();
    const choose = async (s: number) =>
      JobSchema.parse(
        await (
          await patch(uploaded.id, { filament_overrides: [{ filament_id: 1, target: slot(s) }] })
        ).json(),
      );

    // White for green (another family): mapped as chosen, with the warning the panel shows; never ambiguous.
    const white = await choose(2);
    expect(white).toMatchObject({ preflight: 'passed' });
    expect(white.preflight_result?.blockers).toEqual([]);
    expect(white.preflight_result?.warnings).toMatchObject([
      { code: 'color_mismatch', filament_id: 1, target: slot(2), expected: '#00AE42', actual: '#FFFFFF' },
    ]);

    // A dark green for green (similar): no warning at all.
    trays[0] = tray(0, 'PLA', '#1F6C3FFF');
    const dark = await choose(0);
    expect(dark.preflight_result?.warnings).toEqual([]);
    expect(dark.preflight_result?.filaments?.[0]).toMatchObject({ match_kind: 'manual', target: slot(0) });

    // A slot that reports no colour: nothing proves the colour, so `color_unknown`.
    trays[0] = tray(0, 'PLA', null);
    expect((await choose(0)).preflight_result?.warnings.map((w) => w.code)).toEqual(['color_unknown']);

    // A read of another slot does not hold a hand choice up; a read of the chosen slot does (`ams_reading`).
    trays[0] = tray(0, 'PLA', '#1F6C3FFF');
    trays[3] = { ...tray(3, 'PLA', '#FFFFFFFF'), material: null, color_hex: null, reading: true };
    expect((await choose(0)).preflight).toBe('passed');
    expect((await choose(3)).preflight_result?.blockers.map((b) => b.code)).toEqual(['ams_reading']);
  });

  it('refuse a slot for a filament the print does not use (not in the file, or 0 g), or two for one filament', async () => {
    const uploaded = await upload();
    // A second filament of the file that the plate does not use: 0 g and 0 m, padded as unused by the pre-flight.
    const [used] = queue.job(uploaded.id).filaments;
    db.run(
      'UPDATE jobs SET filaments_json = ? WHERE id = ?',
      JSON.stringify([used, { ...used, id: 2, used_grams: 0, used_meters: 0 }]),
      uploaded.id,
    );

    for (const [overrides, text] of [
      [
        [{ filament_id: 4, target: slot(2) }],
        'Filament 4 is not used by this print, so it cannot be given a slot.',
      ],
      [
        [{ filament_id: 2, target: slot(2) }],
        'Filament 2 is not used by this print, so it cannot be given a slot.',
      ],
      [
        [
          { filament_id: 1, target: slot(0) },
          { filament_id: 1, target: slot(2) },
        ],
        'Filament 1 was given more than one slot.',
      ],
    ] as const) {
      const res = await patch(uploaded.id, { filament_overrides: overrides });
      expect(res.status).toBe(400);
      const { error } = (await res.json()) as ErrorResponse;
      expect(error).toMatchObject({ code: 'validation_error', message: text });
    }
    expect(queue.job(uploaded.id).filamentOverrides).toEqual([]);

    const german = await patch(
      uploaded.id,
      { filament_overrides: [{ filament_id: 2, target: slot(2) }] },
      'admin',
      'de',
    );
    expect(((await german.json()) as ErrorResponse).error.message).toBe(
      'Filament 2 wird in diesem Druck nicht verwendet, deshalb kann ihm kein Fach zugewiesen werden.',
    );
  });
});

describe('print options', () => {
  it('start with the defaults, and reach the start command once changed', async () => {
    const uploaded = await upload();
    expect(uploaded.print_options).toEqual({ bed_leveling: 'auto', flow_cali: 'auto', timelapse: false });

    const edited = JobSchema.parse(
      await (
        await patch(uploaded.id, {
          ...bySlot2,
          print_options: { bed_leveling: 'on', flow_cali: 'off', timelapse: true },
        })
      ).json(),
    );
    expect(edited.print_options).toEqual({ bed_leveling: 'on', flow_cali: 'off', timelapse: true });

    const print = startCommand(uploaded.id);
    expect(print).toMatchObject({
      bed_leveling: true,
      auto_bed_leveling: 1,
      flow_cali: false,
      extrude_cali_flag: 0,
      timelapse: true,
      // Fixed, whatever the options say.
      layer_inspect: true,
      vibration_cali: false,
      nozzle_offset_cali: 2,
    });

    // A key left out keeps its value.
    const partly = JobSchema.parse(
      await (await patch(uploaded.id, { print_options: { timelapse: false } })).json(),
    );
    expect(partly.print_options).toEqual({ bed_leveling: 'on', flow_cali: 'off', timelapse: false });
  });

  it('are part of what a release applies to: a value seen before a change is refused', async () => {
    const uploaded = await upload();
    const seen = JobSchema.parse(await (await patch(uploaded.id, bySlot2)).json()).preflight_fingerprint;

    // Someone else turns the timelapse on before the release.
    const changed = JobSchema.parse(
      await (await patch(uploaded.id, { print_options: { timelapse: true } })).json(),
    );
    const refused = await release(uploaded.id, seen);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as ErrorResponse).error.message).toBe(
      'The print options of this job were changed since it was shown. Check the job and release it again.',
    );
    expect((await release(uploaded.id, changed.preflight_fingerprint)).status).toBe(200);
  });

  it('answer a value from before the options were part of it with the neutral text, not "options changed"', async () => {
    const uploaded = await upload();
    const current = JSON.parse(await (await patch(uploaded.id, bySlot2)).text()) as Job;
    // The value as the bridge gave it before print options: the mapping, the slots, the warnings.
    const [mapping, slots, , ...warnings] = current.preflight_fingerprint.split('.');
    const old = [mapping, slots, ...warnings].join('.');

    const refused = await release(uploaded.id, old);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as ErrorResponse).error.message).toBe(
      "The pre-flight check's result changed since it was shown. Look at the job again and release it.",
    );
    expect((await release(uploaded.id, current.preflight_fingerprint)).status).toBe(200);
  });

  it('refuse an unknown key or value', async () => {
    const uploaded = await upload();
    for (const body of [
      { print_options: { bed_leveling: 'maybe' } },
      { print_options: { speed: 'fast' } },
      { x: 1 },
    ]) {
      expect((await patch(uploaded.id, body)).status).toBe(400);
    }
  });
});

describe('who and when', () => {
  it('only a job on hold: released, active and ended jobs are refused with the reason', async () => {
    const uploaded = await upload();
    const passed = JobSchema.parse(await (await patch(uploaded.id, bySlot2)).json());
    expect((await release(uploaded.id, passed.preflight_fingerprint)).status).toBe(200);

    const released = await patch(uploaded.id, { print_options: { timelapse: true } }, 'admin', 'de');
    expect(released.status).toBe(409);
    expect(((await released.json()) as ErrorResponse).error.message).toBe(
      'Ändern lässt sich nur ein Auftrag, der angehalten wartet. Halte ihn zuerst an; ein Auftrag, der druckt oder beendet ist, lässt sich nicht ändern.',
    );

    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    expect(queue.beginStart()).toMatchObject({ started: { id: uploaded.id, status: 'UPLOADING' } });
    expect((await patch(uploaded.id, bySlot2)).status).toBe(409);

    queue.cancel(uploaded.id);
    expect(queue.job(uploaded.id).status).toBe('CANCELLED');
    expect((await patch(uploaded.id, bySlot2)).status).toBe(409);
    expect(queue.job(uploaded.id)).toMatchObject({ printOptions: { timelapse: false } });
  });

  it('never releases or starts a job by itself', async () => {
    const uploaded = await upload();
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();

    await patch(uploaded.id, bySlot2);

    expect(queue.job(uploaded.id)).toMatchObject({ status: 'QUEUED', onHold: true, preflight: 'passed' });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'nothing_released' });
  });

  it('keeps the slicer out of an edit', async () => {
    const uploaded = await upload();
    expect((await patch(uploaded.id, bySlot2, 'slicer')).status).toBe(403);
  });
});

describe('PUT /api/jobs/{id}/request', () => {
  const link = (id: number, body: unknown, kind: 'admin' | 'panel' = 'admin') =>
    app.request(`/api/jobs/${id}/request`, {
      method: 'PUT',
      headers: as(kind, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });

  it('links a job on hold to a print request and removes the link; admin only, a positive whole number', async () => {
    const uploaded = await upload();
    expect(uploaded.request_id).toBeNull();

    const linked = await link(uploaded.id, { request_id: 42 });
    expect(linked.status).toBe(200);
    expect(JobSchema.parse(await linked.json()).request_id).toBe(42);
    expect(newQueue().job(uploaded.id).requestId).toBe(42);

    const removed = await link(uploaded.id, { request_id: null });
    expect(JobSchema.parse(await removed.json()).request_id).toBeNull();

    expect((await link(uploaded.id, { request_id: 42 }, 'panel')).status).toBe(403);
    for (const body of [
      { request_id: 0 },
      { request_id: 1.5 },
      { request_id: '42' },
      {},
      { request_id: 1, x: 1 },
    ]) {
      expect((await link(uploaded.id, body)).status).toBe(400);
    }
  });

  it('is refused for a job that is not on hold', async () => {
    const uploaded = await upload();
    const passed = JobSchema.parse(await (await patch(uploaded.id, bySlot2)).json());
    await release(uploaded.id, passed.preflight_fingerprint);

    expect((await link(uploaded.id, { request_id: 7 })).status).toBe(409);
    expect(queue.job(uploaded.id).requestId).toBeNull();
  });
});

describe('power off after the print (AP-44, the owner’s decision of 2026-12-19)', () => {
  const powerOffAfter = (id: number, body: unknown, kind: 'admin' | 'panel' | 'slicer' = 'panel') =>
    app.request(`/api/jobs/${id}/power-off-after`, {
      method: 'PUT',
      headers:
        kind === 'slicer'
          ? { 'X-API-Key': TEST_TOKENS.slicer, 'Content-Type': 'application/json' }
          : as(kind, { 'Content-Type': 'application/json', 'Accept-Language': 'de' }),
      body: JSON.stringify(body),
    });
  const releaseWith = (id: number, body: unknown) =>
    app.request(`/api/jobs/${id}/release`, {
      method: 'POST',
      headers: as('panel', { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
  /** A job that passes: the ambiguous green PLA in slot 2. */
  async function passing(): Promise<Job> {
    const uploaded = await upload();
    return JobSchema.parse(await (await patch(uploaded.id, bySlot2)).json());
  }
  const setStatus = (id: number, status: 'PRINTING' | 'COMPLETED' | 'FAILED' | 'CANCELLED') =>
    db.run(
      "UPDATE jobs SET status = ?, queue_position = NULL, on_hold = 0, started_at = '2026-12-18T10:10:00Z', " +
        'failure_reason = ? WHERE id = ?',
      status,
      status === 'FAILED' ? 'printer_lost_print' : null,
      id,
    );

  it('is off for a new job and set with the release', async () => {
    const job = await passing();
    expect(job.power_off_after).toBe(false);
    const res = await releaseWith(job.id, {
      preflight_fingerprint: job.preflight_fingerprint,
      power_off_after: true,
    });
    expect(res.status).toBe(200);
    expect(JobSchema.parse(await res.json())).toMatchObject({ on_hold: false, power_off_after: true });
    expect(newQueue().job(job.id).powerOffAfter).toBe(true);
    // In the queue's list as in every job answer.
    const list = (await (await app.request('/api/jobs', { headers: as('panel') })).json()) as { jobs: Job[] };
    expect(list.jobs.find((entry) => entry.id === job.id)?.power_off_after).toBe(true);
  });

  it('is kept only when the release goes through, and left as it was without the field', async () => {
    const job = await passing();
    // A value seen before a change: refused, nothing kept.
    const refused = await releaseWith(job.id, { preflight_fingerprint: 'stale', power_off_after: true });
    expect(refused.status).toBe(409);
    expect(queue.job(job.id).powerOffAfter).toBe(false);

    expect((await powerOffAfter(job.id, { value: true })).status).toBe(200);
    const released = await releaseWith(job.id, { preflight_fingerprint: job.preflight_fingerprint });
    expect(JobSchema.parse(await released.json()).power_off_after).toBe(true);
  });

  it('changes until the job ends, also while it prints; the queue revision moves with it', async () => {
    const revision = createQueueRevision({ db, queue });
    const job = await passing();
    const before = revision.current().revision;
    const on = await powerOffAfter(job.id, { value: true });
    expect(on.status).toBe(200);
    expect(JobSchema.parse(await on.json()).power_off_after).toBe(true);
    expect(revision.current().revision).not.toBe(before);

    setStatus(job.id, 'PRINTING');
    const off = await powerOffAfter(job.id, { value: false }, 'admin');
    expect(off.status).toBe(200);
    expect(JobSchema.parse(await off.json())).toMatchObject({ status: 'PRINTING', power_off_after: false });
    revision.stop();
  });

  it.each(['COMPLETED', 'FAILED', 'CANCELLED'] as const)(
    'is refused for a job that ended %s (409)',
    async (status) => {
      const job = await passing();
      setStatus(job.id, status);
      const res = await powerOffAfter(job.id, { value: true });
      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorResponse).error).toMatchObject({
        code: 'conflict',
        message: 'Dieser Auftrag ist beendet: „Nach dem Druck ausschalten“ lässt sich nicht mehr ändern.',
      });
    },
  );

  it('refuses a body that is not { value: boolean }, an unknown job, and the slicer', async () => {
    const job = await passing();
    for (const body of [{}, { value: 'yes' }, { value: true, x: 1 }, true]) {
      expect((await powerOffAfter(job.id, body)).status).toBe(400);
    }
    expect((await powerOffAfter(9999, { value: true })).status).toBe(404);
    expect((await powerOffAfter(job.id, { value: true }, 'slicer')).status).toBe(403);
    expect((await releaseWith(job.id, { power_off_after: 'yes' })).status).toBe(400);
  });
});
