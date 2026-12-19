// `writeSlot` of the control service (AP-33) with a fake transport, the state store fed by hand and manual timers:
// the slot written with `ams_filament_setting` and confirmed by a report, then the K profile – `extrusion_cali_get`,
// the choice, `extrusion_cali_sel` confirmed by a report – and every refusal. Also the simulated printer's write.
// Then the feed check (`ams_select_slot`) and the re-read (`ams_get_rfid`) with their confirmations and refusals,
// the re-read against the one the printer's screen started in the recording `slot-insert`, and both on the
// simulated printer.

import { describe, expect, it } from 'vitest';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import {
  createSimulatedPrinterControl,
  MOCK_INSERTED_TRAY_UUID,
  MOCK_TRAY_UUIDS,
  slotsOfReading,
} from '../../src/adapters/printer/control-mock.ts';
import { createPrinterSimulation, SIMULATION_TIMELINE } from '../../src/adapters/printer/simulation.ts';
import { readRecording, recordingFile } from './recordings.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import type { SlotSetting } from '../../src/services/printer/commands.ts';
import {
  createPrinterControlService,
  createReadOnlyPrinterControl,
  REPORT_STALE_MS,
} from '../../src/services/printer/control.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';

const BAMBU_UUID = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const ZEROS_UUID = '00000000000000000000000000000000';

type Tray = Record<string, unknown>;

/** Slot 0 a third-party spool (ready), 1 an original Bambu spool, 2 empty, 3 being read. */
const TRAYS: Tray[] = [
  {
    id: '0',
    state: 11,
    tray_type: 'PLA',
    tray_info_idx: 'GFL99',
    tray_color: '161616FF',
    nozzle_temp_min: '190',
    nozzle_temp_max: '230',
    tray_uuid: ZEROS_UUID,
    tag_uid: '0000000000000000',
    cali_idx: -1,
    remain: -1,
  },
  {
    id: '1',
    state: 11,
    tray_type: 'PETG',
    tray_info_idx: 'GFG00',
    tray_color: 'FFFFFFFF',
    tray_uuid: BAMBU_UUID,
    tag_uid: '1122334455667788',
    cali_idx: 0,
    remain: 80,
  },
  { id: '2', state: 10 },
  { id: '3', state: 5 },
];

const PETG: SlotSetting = {
  tray_type: 'PETG',
  tray_info_idx: 'GFG00',
  tray_color: 'FFAA00FF',
  nozzle_temp_min: 220,
  nozzle_temp_max: 260,
};

const PROFILES = [
  {
    cali_idx: 0,
    extruder_id: 0,
    filament_id: 'GFG00',
    k_value: '0.029000',
    name: 'Bambu PETG Basic',
    nozzle_diameter: '0.4',
  },
  {
    cali_idx: 5,
    extruder_id: 0,
    filament_id: 'GFG00',
    k_value: '0.031000',
    name: 'PETG 0.6',
    nozzle_diameter: '0.6',
  },
];

function manualTimers() {
  const pending: { run: () => void; ms: number }[] = [];
  const timers: Timers = {
    setTimeout: (run, ms) => {
      const entry = { run, ms };
      pending.push(entry);
      return entry;
    },
    clearTimeout: (handle) => {
      const idx = pending.indexOf(handle as (typeof pending)[number]);
      if (idx >= 0) pending.splice(idx, 1);
    },
  };
  return {
    timers,
    pending,
    fireNext() {
      const next = pending.shift();
      if (!next) throw new Error('no timer waiting');
      next.run();
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function harness(options: { publish?: (payload: Record<string, unknown>) => Promise<void> } = {}) {
  const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-18T10:00:00Z' });
  const published: Record<string, Record<string, unknown>>[] = [];
  const clock = manualTimers();
  let second = 1;
  let nowMs = Date.parse('2026-12-18T10:00:05Z');
  let trays = structuredClone(TRAYS);
  let extra: Record<string, unknown> = {};
  let amsExtra: Record<string, unknown> = {};

  const control = createPrinterControlService({
    store,
    transport: {
      publish:
        options.publish ??
        (async (payload) => {
          published.push(payload as Record<string, Record<string, unknown>>);
        }),
    },
    plate: () => ({ state: 'clear', type: 'textured_plate' }),
    log: silentLogger,
    timers: clock.timers,
    nowMs: () => nowMs,
  });

  const at = () => {
    second += 1;
    return `2026-12-18T10:00:${String(second).padStart(2, '0')}Z`;
  };
  /** A full status report with the trays as they are now. */
  const report = () =>
    store.handle({
      type: 'message',
      at: at(),
      payload: {
        print: {
          command: 'push_status',
          gcode_state: 'IDLE',
          nozzle_diameter: 0.4,
          device: { extruder: { info: [{ snow: 0xffff }] } },
          ams: { tray_exist_bits: 'b', ...amsExtra, ams: [{ id: '0', tray: trays }] },
          vir_slot: [
            { id: '255', tray_type: 'PLA', tray_info_idx: 'GFL99', tray_color: 'FFFFFFFF', cali_idx: -1 },
          ],
          ...extra,
        },
      },
    });
  const reply = (body: Record<string, unknown>) =>
    store.handle({ type: 'message', at: at(), payload: { print: body } });

  store.handle({ type: 'connected', at: '2026-12-18T10:00:00Z' });
  report();

  return {
    store,
    control,
    clock,
    published,
    commands: () => published.map((payload) => payload.print?.command),
    last: () => published.at(-1)?.print ?? {},
    report,
    reply,
    setTray: (index: number, change: Tray) => {
      trays = trays.map((tray, i) => (i === index ? { ...tray, ...change } : tray));
    },
    setExtra: (next: Record<string, unknown>) => {
      extra = next;
    },
    /** Fields of `ams` besides the trays, such as `tray_reading_bits`. */
    setAms: (next: Record<string, unknown>) => {
      amsExtra = next;
    },
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

type Harness = ReturnType<typeof harness>;

/** Lets the printer show the values `PETG` wrote into slot 0. */
function showWritten(h: Harness, change: Tray = {}) {
  h.setTray(0, {
    tray_type: 'PETG',
    tray_info_idx: 'GFG00',
    tray_color: 'FFAA00FF',
    nozzle_temp_min: '220',
    nozzle_temp_max: '260',
    ...change,
  });
  h.report();
}

/** Answers the last `extrusion_cali_get` with the given profiles. */
function answerProfiles(h: Harness, filaments: unknown[] = PROFILES) {
  const request = h.last();
  expect(request.command).toBe('extrusion_cali_get');
  h.reply({
    command: 'extrusion_cali_get',
    filament_id: '',
    filaments,
    nozzle_diameter: '0.4',
    reason: '',
    result: 'success',
    sequence_id: request.sequence_id,
  });
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  const error = await promise.then(
    () => {
      throw new Error('did not fail');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  return error as AppError;
}

const text = (error: AppError) => error.text(API_MESSAGES.en);

describe('writeSlot: the filament values', () => {
  it('sends ams_filament_setting and confirms it only by a report showing the values', async () => {
    const h = harness();
    let done = false;
    const pending = control(h).finally(() => {
      done = true;
    });
    await flush();

    expect(h.published[0]).toEqual({
      print: {
        sequence_id: expect.any(String) as unknown,
        command: 'ams_filament_setting',
        ams_id: 0,
        tray_id: 0,
        tray_info_idx: 'GFG00',
        tray_color: 'FFAA00FF',
        nozzle_temp_min: 220,
        nozzle_temp_max: 260,
        tray_type: 'PETG',
      },
    });
    // A SUCCESS reply alone confirms nothing; nor does a report with the old values.
    h.reply({ command: 'ams_filament_setting', sequence_id: h.last().sequence_id, result: 'success' });
    h.report();
    await flush();
    expect(h.commands()).toEqual(['ams_filament_setting']);
    expect(done).toBe(false);

    // Another alpha value does not matter: colours are compared by RGB.
    showWritten(h, { tray_color: 'FFAA0080' });
    await flush();
    expect(h.commands()).toEqual(['ams_filament_setting', 'extrusion_cali_get']);
    expect(h.last()).toMatchObject({ filament_id: '', nozzle_diameter: '0.4' });

    answerProfiles(h);
    await flush();
    expect(h.last()).toMatchObject({
      command: 'extrusion_cali_sel',
      tray_id: 0,
      ams_id: 0,
      slot_id: 0,
      cali_idx: 0,
      filament_id: 'GFG00',
      nozzle_diameter: '0.4',
    });
    h.report();
    await flush();
    expect(done).toBe(false);

    h.setTray(0, { cali_idx: 0 });
    h.report();
    expect(await pending).toEqual({
      confirmed_at: '2026-12-18T10:00:05Z',
      k_profile: { status: 'set', cali_idx: 0, name: 'Bambu PETG Basic', reason: 'matched' },
      // The nozzle the profile was chosen for, kept by the slot assignment.
      nozzle_diameter: 0.4,
    });
    expect(h.clock.pending).toEqual([]);
  });

  it('fails with timeout when no report shows the values, and selects no K profile', async () => {
    const h = harness();
    const pending = rejection(control(h));
    await flush();
    h.report();
    h.clock.fireNext();

    const error = await pending;
    expect(error.status).toBe(504);
    expect(text(error)).toContain('new values of the slot');
    expect(h.commands()).toEqual(['ams_filament_setting']);
  });

  it('fails fast on a FAIL answer and on a lost connection', async () => {
    const refused = harness();
    const first = rejection(control(refused));
    await flush();
    refused.reply({
      command: 'ams_filament_setting',
      sequence_id: refused.last().sequence_id,
      result: 'FAIL',
    });
    expect((await first).status).toBe(503);

    const dropped = harness();
    const second = rejection(control(dropped));
    await flush();
    dropped.store.handle({ type: 'disconnected', at: '2026-12-18T10:00:30Z' });
    expect(text(await second)).toContain('connection to the printer dropped');
  });

  it('fails when the command cannot be published', async () => {
    const h = harness({ publish: () => Promise.reject(Object.assign(new Error('x'), { code: 'EPIPE' })) });

    expect((await rejection(control(h))).status).toBe(503);
  });
});

describe('writeSlot: the K profile', () => {
  it('sends nothing more when the matched profile is selected already', async () => {
    const h = harness();
    h.setTray(0, { cali_idx: 0 });
    h.report();
    const pending = control(h);
    await flush();
    showWritten(h);
    await flush();
    answerProfiles(h);

    expect(await pending).toMatchObject({
      k_profile: { status: 'unchanged', cali_idx: 0, reason: 'matched' },
    });
    expect(h.commands()).toEqual(['ams_filament_setting', 'extrusion_cali_get']);
  });

  it('keeps the printer default when no profile fits, sending nothing if it is set already', async () => {
    const h = harness();
    const pending = control(h, { ...PETG, tray_info_idx: 'GFG99' });
    await flush();
    showWritten(h, { tray_info_idx: 'GFG99' });
    await flush();
    answerProfiles(h);

    expect(await pending).toMatchObject({
      k_profile: { status: 'default', cali_idx: -1, name: null, reason: 'none' },
    });
    expect(h.commands()).toEqual(['ams_filament_setting', 'extrusion_cali_get']);
  });

  it('takes the answer "Not find" with an empty list as no profile, not as a failure', async () => {
    const h = harness();
    h.setTray(0, { cali_idx: 3 });
    h.report();
    const pending = control(h);
    await flush();
    showWritten(h);
    await flush();
    // As the printer answered a query that found nothing (recording print-external, 00:06:53).
    h.reply({
      command: 'extrusion_cali_get',
      extruder_id: 0,
      filament_id: '',
      filaments: [],
      nozzle_diameter: '0.4',
      reason: 'Not find',
      result: 'fail',
      sequence_id: h.last().sequence_id,
    });
    await flush();
    expect(h.last()).toMatchObject({ command: 'extrusion_cali_sel', cali_idx: -1 });
    h.setTray(0, { cali_idx: -1 });
    h.report();

    expect(await pending).toMatchObject({ k_profile: { status: 'default', cali_idx: -1, reason: 'none' } });
  });

  it('sets the printer default back when several profiles fit and the slot has another one', async () => {
    const h = harness();
    h.setTray(0, { cali_idx: 7 });
    h.report();
    const pending = control(h);
    await flush();
    showWritten(h);
    await flush();
    answerProfiles(h, [...PROFILES, { ...PROFILES[0], cali_idx: 9, name: 'Second' }]);
    await flush();
    expect(h.last()).toMatchObject({ command: 'extrusion_cali_sel', cali_idx: -1 });
    h.setTray(0, { cali_idx: -1 });
    h.report();

    expect(await pending).toMatchObject({
      k_profile: { status: 'default', cali_idx: -1, reason: 'ambiguous' },
    });
  });

  it.each([
    [
      'no answer to extrusion_cali_get',
      (h: Harness) => {
        h.clock.fireNext();
      },
    ],
    [
      'a FAIL answer to extrusion_cali_get',
      (h: Harness) => {
        h.reply({ command: 'extrusion_cali_get', sequence_id: h.last().sequence_id, result: 'fail' });
      },
    ],
  ])('reports the K step failed after %s and keeps the written values', async (_name, fail) => {
    const h = harness();
    const pending = control(h);
    await flush();
    showWritten(h);
    await flush();
    fail(h);

    expect(await pending).toEqual({
      confirmed_at: expect.any(String) as unknown,
      k_profile: { status: 'failed', cali_idx: null, name: null, reason: null },
      nozzle_diameter: 0.4,
    });
    expect(h.commands()).toEqual(['ams_filament_setting', 'extrusion_cali_get']);
  });

  it('reports the K step failed when no report shows the selected profile', async () => {
    const h = harness();
    const pending = control(h);
    await flush();
    showWritten(h);
    await flush();
    answerProfiles(h);
    await flush();
    h.report();
    h.clock.fireNext();

    expect(await pending).toMatchObject({ k_profile: { status: 'failed', cali_idx: null } });
    expect(h.commands()).toEqual(['ams_filament_setting', 'extrusion_cali_get', 'extrusion_cali_sel']);
  });

  it('reports the K step failed without a known nozzle', async () => {
    const h = harness();
    h.setExtra({ nozzle_diameter: null });
    h.report();
    const pending = control(h);
    await flush();
    showWritten(h);

    expect(await pending).toMatchObject({ k_profile: { status: 'failed' } });
    expect(h.commands()).toEqual(['ams_filament_setting']);
  });
});

describe('writeSlot: refusals', () => {
  it.each([
    [1, 409, 'original Bambu spool'],
    [2, 409, 'no spool in this slot'],
    [3, 409, 'still reading'],
  ])('refuses slot %i (%i) and sends nothing', async (trayId, status, words) => {
    const h = harness();
    const error = await rejection(h.control.writeSlot({ amsId: 0, trayId, setting: PETG }));

    expect(error.status).toBe(status);
    expect(text(error)).toContain(words);
    expect(h.published).toEqual([]);
  });

  it('refuses a ready slot whose tag fields are not reported yet', async () => {
    const h = harness();
    h.setTray(3, { state: 11 });
    h.report();

    expect(text(await rejection(h.control.writeSlot({ amsId: 0, trayId: 3, setting: PETG })))).toContain(
      'still reading',
    );
  });

  it('refuses a slot the printer does not report (404) and an address that is none (400)', async () => {
    const h = harness();

    expect((await rejection(h.control.writeSlot({ amsId: 1, trayId: 0, setting: PETG }))).status).toBe(404);
    expect((await rejection(h.control.writeSlot({ amsId: 0, trayId: 7, setting: PETG }))).status).toBe(400);
    expect((await rejection(control(h, { ...PETG, tray_color: 'red' }))).status).toBe(400);
    expect(h.published).toEqual([]);
  });

  it('refuses the slot that feeds the extruder', async () => {
    const h = harness();
    h.setExtra({ device: { extruder: { info: [{ snow: 0x0000 }] } } });
    h.report();

    expect(text(await rejection(control(h)))).toContain('feeding filament from this slot');
  });

  it('refuses during a filament change and while another command waits', async () => {
    const h = harness();
    h.setExtra({ ams_status: 0x0100 });
    h.report();
    expect(text(await rejection(control(h)))).toContain('filament change');

    // Reports merge: the field must be reported anew.
    h.setExtra({ ams_status: 0 });
    h.report();
    expect(h.control.busy()).toBe(false);
    const first = control(h);
    await flush();
    // The queue runner waits on this before a start.
    expect(h.control.busy()).toBe(true);
    expect(text(await rejection(control(h)))).toContain('still waiting for its confirmation');
    expect((await rejection(h.control.detectPlate())).status).toBe(409);
    h.clock.fireNext();
    await first.catch(() => undefined);
    expect(h.control.busy()).toBe(false);
  });

  it('refuses a printer that has not reported for too long', async () => {
    const h = harness();
    h.advance(REPORT_STALE_MS + 1);

    expect((await rejection(control(h))).status).toBe(503);
  });

  it('writes the external holder, which has no sensor', async () => {
    const h = harness();
    const pending = h.control.writeSlot({ amsId: 255, trayId: 254, setting: PETG });
    await flush();
    // Written as Bambu Studio writes the external holder (recording print-external).
    expect(h.last()).toMatchObject({ command: 'ams_filament_setting', ams_id: 255, tray_id: 0, slot_id: 0 });
    h.setExtra({
      vir_slot: [
        {
          id: '255',
          tray_type: 'PETG',
          tray_info_idx: 'GFG00',
          tray_color: 'FFAA00FF',
          nozzle_temp_min: '220',
          nozzle_temp_max: '260',
          cali_idx: 0,
        },
      ],
    });
    h.report();
    await flush();
    answerProfiles(h);

    expect(await pending).toMatchObject({ k_profile: { status: 'unchanged', cali_idx: 0 } });
  });

  it('is refused in read-only mode', async () => {
    const error = await rejection(
      createReadOnlyPrinterControl(silentLogger).writeSlot({ amsId: 0, trayId: 0, setting: PETG }),
    );
    expect(error.status).toBe(503);
    expect(createReadOnlyPrinterControl(silentLogger).busy()).toBe(false);
  });
});

describe('writeSlot on the simulated printer', () => {
  function simulated() {
    const start = new Date('2026-12-16T12:00:00Z');
    return createSimulatedPrinterControl({
      source: createPrinterSimulation({ now: () => start }),
      plate: () => ({ state: 'unknown', type: null }),
      log: silentLogger,
      now: () => '2026-12-16T12:00:00Z',
    });
  }

  it('derives slot details from the reading, with the spool IDs of its Bambu spools', () => {
    const { source, slots } = simulated();
    const details = slotsOfReading(source.current());

    expect(details.map((slot) => [slot.ams_id, slot.tray_id, slot.state, slot.bambu])).toEqual([
      [0, 0, 11, true],
      [0, 1, 11, false],
      [0, 2, 11, true],
      [0, 3, 10, null],
      [255, 254, null, null],
    ]);
    expect(details[0]?.tray_uuid).toBe(MOCK_TRAY_UUIDS['0/0']);
    expect(slots()).toMatchObject({ fresh: true });
  });

  it('writes a third-party slot, chooses the K profile and shows it in every reading afterwards', async () => {
    const { control: mock, source, slots } = simulated();
    const setting = { ...PETG, tray_info_idx: 'GFG99', tray_color: '1a1a1aff' };

    expect(await mock.writeSlot({ amsId: 0, trayId: 1, setting })).toEqual({
      confirmed_at: '2026-12-16T12:00:00Z',
      k_profile: { status: 'set', cali_idx: 1, name: 'Generic PETG', reason: 'matched' },
      nozzle_diameter: 0.4,
    });
    expect(source.current().ams[0]?.trays[1]).toMatchObject({
      material: 'PETG',
      color_hex: '#1A1A1AFF',
      filament_id: 'GFG99',
    });
    expect(slots()?.slots[1]).toMatchObject({ tray_info_idx: 'GFG99', cali_idx: 1, nozzle_temp_min: 220 });
    expect(await mock.writeSlot({ amsId: 0, trayId: 1, setting })).toMatchObject({
      k_profile: { status: 'unchanged' },
    });
    expect(
      await mock.writeSlot({ amsId: 0, trayId: 1, setting: { ...setting, tray_info_idx: 'GFL99' } }),
    ).toMatchObject({ k_profile: { status: 'default', cali_idx: -1 } });
  });

  it('applies the same refusals', async () => {
    const { control: mock } = simulated();

    expect((await rejection(mock.writeSlot({ amsId: 0, trayId: 0, setting: PETG }))).status).toBe(409);
    expect((await rejection(mock.writeSlot({ amsId: 0, trayId: 3, setting: PETG }))).status).toBe(409);
    expect(
      (await rejection(mock.writeSlot({ amsId: 0, trayId: 1, setting: { ...PETG, tray_color: 'x' } })))
        .status,
    ).toBe(400);
  });
});

/** Starts writing `setting` (PETG unless given) into AMS 0 slot 0. */
function control(h: Harness, setting: SlotSetting = PETG) {
  return h.control.writeSlot({ amsId: 0, trayId: 0, setting });
}

const SLOT_0 = { amsId: 0, trayId: 0 };

describe('checkSlotFeed', () => {
  it('sends ams_select_slot and answers once the feeder moved and the slot is ready again', async () => {
    const h = harness();
    let done = false;
    const pending = h.control.checkSlotFeed(SLOT_0).finally(() => {
      done = true;
    });
    await flush();

    expect(h.published).toEqual([
      {
        print: {
          sequence_id: expect.any(String) as unknown,
          command: 'ams_select_slot',
          ams_id: 0,
          slot_id: 0,
        },
      },
    ]);
    // The queue runner waits on this before a start.
    expect(h.control.busy()).toBe(true);
    // A SUCCESS answer and an unchanged report confirm nothing.
    h.reply({ command: 'ams_select_slot', sequence_id: h.last().sequence_id, result: 'success' });
    h.report();
    await flush();
    expect(done).toBe(false);

    // HARDWARE.md: state 11 → 27 → 11, and the slot's hall bit for about 1.3 s.
    h.setTray(0, { state: 27 });
    h.setAms({ tray_hall_out_bits: '1' });
    h.report();
    await flush();
    expect(done).toBe(false);
    h.setTray(0, { state: 11 });
    h.setAms({ tray_hall_out_bits: '0' });
    h.report();

    const result = await pending;
    expect(result.moved_at < result.finished_at).toBe(true);
    expect(h.control.busy()).toBe(false);
    expect(h.clock.pending).toEqual([]);
  });

  it('takes the hall bit alone as the move', async () => {
    const h = harness();
    const pending = h.control.checkSlotFeed({ amsId: 0, trayId: 1 });
    await flush();
    h.setAms({ tray_hall_out_bits: '2' });
    h.report();
    h.setAms({ tray_hall_out_bits: '0' });
    h.report();

    expect(await pending).toEqual({ moved_at: expect.any(String), finished_at: expect.any(String) });
  });

  it('fails with timeout when the feeder never moves, and fast on a FAIL answer', async () => {
    const h = harness();
    const pending = rejection(h.control.checkSlotFeed(SLOT_0));
    await flush();
    h.report();
    h.clock.fireNext();
    const error = await pending;
    expect(error.status).toBe(504);
    expect(text(error)).toContain('feed check');
    expect(h.control.busy()).toBe(false);

    const refused = harness();
    const second = rejection(refused.control.checkSlotFeed(SLOT_0));
    await flush();
    refused.reply({ command: 'ams_select_slot', sequence_id: refused.last().sequence_id, result: 'FAIL' });
    expect((await second).status).toBe(503);
  });

  it.each([
    ['the external holder', { amsId: 255, trayId: 254 }, 400, 'Only an AMS slot'],
    ['an address that is none', { amsId: 0, trayId: 7 }, 400, 'neither'],
    ['a slot the printer does not report', { amsId: 1, trayId: 0 }, 404, 'reports no slot'],
    ['an empty slot', { amsId: 0, trayId: 2 }, 409, 'no spool in this slot'],
    ['a slot being read', { amsId: 0, trayId: 3 }, 409, 'still reading'],
  ])('refuses %s (%o) and sends nothing', async (_name, address, status, words) => {
    const h = harness();
    const error = await rejection(h.control.checkSlotFeed(address));

    expect(error.status).toBe(status);
    expect(text(error)).toContain(words);
    expect(h.published).toEqual([]);
  });

  it('refuses during a print, a filament change, for the loaded slot and while another command waits', async () => {
    const h = harness();
    h.setExtra({ gcode_state: 'RUNNING' });
    h.report();
    expect(text(await rejection(h.control.checkSlotFeed(SLOT_0)))).toContain('print is running');

    h.setExtra({ gcode_state: 'IDLE', ams_status: 0x0100 });
    h.report();
    expect(text(await rejection(h.control.checkSlotFeed(SLOT_0)))).toContain('filament change');

    h.setExtra({ ams_status: 0, device: { extruder: { info: [{ snow: 0x0000 }] } } });
    h.setTray(0, { state: 27 });
    h.setAms({ tray_hall_out_bits: '1' });
    h.report();
    expect(text(await rejection(h.control.checkSlotFeed(SLOT_0)))).toContain('feeding filament');
    expect(h.published).toEqual([]);

    // Another slot while the extruder is loaded: allowed (HARDWARE.md), and busy meanwhile.
    const first = h.control.checkSlotFeed({ amsId: 0, trayId: 1 });
    await flush();
    expect(text(await rejection(h.control.checkSlotFeed({ amsId: 0, trayId: 1 })))).toContain(
      'still waiting',
    );
    expect(text(await rejection(control(h)))).toContain('still waiting');
    h.clock.fireNext();
    await first.catch(() => undefined);
  });

  it('refuses a printer that has not reported for too long, and in read-only mode', async () => {
    const h = harness();
    h.advance(REPORT_STALE_MS + 1);
    expect((await rejection(h.control.checkSlotFeed(SLOT_0))).status).toBe(503);
    expect((await rejection(createReadOnlyPrinterControl(silentLogger).checkSlotFeed(SLOT_0))).status).toBe(
      503,
    );
  });
});

describe('rereadSlot', () => {
  it('sends ams_get_rfid, sees the read begin and answers with the slot once it is ready again', async () => {
    const h = harness();
    let done = false;
    const pending = h.control.rereadSlot(SLOT_0).finally(() => {
      done = true;
    });
    await flush();

    expect(h.published).toEqual([
      {
        print: { sequence_id: expect.any(String) as unknown, command: 'ams_get_rfid', ams_id: 0, slot_id: 0 },
      },
    ]);
    h.reply({ command: 'ams_get_rfid', sequence_id: h.last().sequence_id, result: 'success' });
    h.report();
    await flush();
    expect(h.clock.pending.map((timer) => timer.ms)).toEqual([10_000]);

    // As recorded: 1, then 21 with the read bit while snow names the slot (no feed), then ready.
    h.setTray(0, { state: 1 });
    h.report();
    await flush();
    expect(h.clock.pending.map((timer) => timer.ms)).toEqual([60_000]);
    h.setTray(0, { state: 21 });
    h.setAms({ tray_reading_bits: '1', tray_hall_out_bits: '1' });
    h.setExtra({ device: { extruder: { info: [{ snow: 0x0000 }] } } });
    h.report();
    expect(h.store.state().status?.feed).toEqual({ kind: 'none' });
    await flush();
    expect(done).toBe(false);
    expect(h.control.busy()).toBe(true);

    h.setTray(0, { state: 11 });
    h.setAms({ tray_reading_bits: '0', tray_hall_out_bits: '0' });
    h.setExtra({});
    h.report();
    const result = await pending;
    expect(result.slot).toMatchObject({ ams_id: 0, tray_id: 0, state: 11, bambu: false, tray_type: 'PLA' });
    expect(result.started_at < result.finished_at).toBe(true);
    expect(h.control.busy()).toBe(false);
    expect(h.clock.pending).toEqual([]);
  });

  it('waits through the fill-level estimation of a Bambu spool and answers its new remain', async () => {
    const h = harness();
    const pending = h.control.rereadSlot({ amsId: 0, trayId: 1 });
    await flush();
    h.setTray(1, { state: 5 });
    h.setAms({ tray_reading_bits: '2' });
    h.report();
    h.setTray(1, { state: 27, remain: -1 });
    h.setAms({ tray_reading_bits: '0', tray_hall_out_bits: '2' });
    h.report();
    await flush();
    h.setTray(1, { state: 11, remain: 69 });
    h.setAms({ tray_hall_out_bits: '0' });
    h.report();

    expect((await pending).slot).toMatchObject({ bambu: true, tray_uuid: BAMBU_UUID, remain: 69 });
  });

  it('does not stop at a Bambu spool ready before its fill level, and answers the last read when none comes', async () => {
    // As in `slot-insert`: ready with the tag fields and remain -1, then rotating (27), then the fill level.
    const h = harness();
    let done = false;
    const pending = h.control.rereadSlot({ amsId: 0, trayId: 1 }).finally(() => {
      done = true;
    });
    await flush();
    h.setTray(1, { state: 5 });
    h.setAms({ tray_reading_bits: '2' });
    h.report();
    await flush();
    h.setTray(1, { state: 11, remain: -1 });
    h.setAms({ tray_reading_bits: '0' });
    h.report();
    await flush();
    expect(done).toBe(false);
    expect(h.control.busy()).toBe(true);
    h.setTray(1, { state: 27, remain: -1 });
    h.report();
    await flush();
    h.setTray(1, { state: 11, remain: 73 });
    h.report();
    expect((await pending).slot).toMatchObject({ bambu: true, remain: 73 });

    // No fill level within the time: the slot as last read, not a time-out.
    const h2 = harness();
    const late = h2.control.rereadSlot({ amsId: 0, trayId: 1 });
    await flush();
    h2.setTray(1, { state: 5 });
    h2.setAms({ tray_reading_bits: '2' });
    h2.report();
    await flush();
    h2.setTray(1, { state: 11, remain: -1 });
    h2.setAms({ tray_reading_bits: '0' });
    h2.report();
    await flush();
    h2.clock.fireNext();
    expect((await late).slot).toMatchObject({ bambu: true, remain: -1 });
    expect(h2.control.busy()).toBe(false);
  });

  it('times out when the read does not begin and when it does not end', async () => {
    const h = harness();
    const notStarted = rejection(h.control.rereadSlot(SLOT_0));
    await flush();
    h.clock.fireNext();
    expect(text(await notStarted)).toContain('did not start reading');

    const h2 = harness();
    const notDone = rejection(h2.control.rereadSlot(SLOT_0));
    await flush();
    h2.setTray(0, { state: 5 });
    h2.report();
    await flush();
    h2.clock.fireNext();
    const error = await notDone;
    expect(error.status).toBe(504);
    expect(text(error)).toContain('did not finish reading');
    expect(h2.control.busy()).toBe(false);
  });

  it('fails when the spool is pulled out during the read, or the connection drops', async () => {
    const h = harness();
    const pulled = rejection(h.control.rereadSlot(SLOT_0));
    await flush();
    h.setTray(0, { state: 5 });
    h.report();
    await flush();
    h.setTray(0, { state: 10 });
    h.setAms({ tray_exist_bits: 'a' });
    h.report();
    expect(text(await pulled)).toContain('pulled out');

    const h2 = harness();
    const dropped = rejection(h2.control.rereadSlot(SLOT_0));
    await flush();
    h2.setTray(0, { state: 5 });
    h2.report();
    await flush();
    h2.store.handle({ type: 'disconnected', at: '2026-12-18T10:00:50Z' });
    expect((await dropped).status).toBe(503);
  });

  it.each([
    ['another AMS slot', 0x0001],
    ['the external spool', 0xff00],
  ])('refuses unless the extruder is empty: %s loaded', async (_name, snow) => {
    const h = harness();
    h.setExtra({ device: { extruder: { info: [{ snow }] } } });
    h.report();

    const error = await rejection(h.control.rereadSlot(SLOT_0));
    expect(error.status).toBe(409);
    expect(text(error)).toContain('reads a tag only while nothing is loaded');
    expect(h.published).toEqual([]);
  });

  it('refuses when the extruder is not known, and the refusals of the feed check', async () => {
    const h = harness();
    h.setExtra({ device: { extruder: { info: [{}] } } });
    h.report();
    expect(text(await rejection(h.control.rereadSlot(SLOT_0)))).toContain('nothing is loaded');

    h.setExtra({ gcode_state: 'PAUSE' });
    h.report();
    expect(text(await rejection(h.control.rereadSlot(SLOT_0)))).toContain('print is running');
    expect((await rejection(h.control.rereadSlot({ amsId: 255, trayId: 254 }))).status).toBe(400);
    h.setExtra({});
    h.report();
    expect((await rejection(h.control.rereadSlot({ amsId: 0, trayId: 2 }))).status).toBe(409);
    expect((await rejection(createReadOnlyPrinterControl(silentLogger).rereadSlot(SLOT_0))).status).toBe(503);
    expect(h.published).toEqual([]);
  });

  it('keeps a slot write and a start out while it runs', async () => {
    const h = harness();
    const pending = h.control.rereadSlot(SLOT_0);
    await flush();
    h.setTray(0, { state: 5 });
    h.report();
    await flush();
    // Between the confirmation of the start and the end no command waits, but the re-read is still busy.
    expect(h.control.busy()).toBe(true);
    expect(text(await rejection(control(h)))).toContain('still waiting');
    expect(text(await rejection(h.control.detectPlate()))).toContain('still waiting');
    h.clock.fireNext();
    await pending.catch(() => undefined);
  });

  it('reads slot 0 as the printer’s screen did in slot-insert (ams_get_rfid at 23:43:18)', async () => {
    const reports = readRecording(recordingFile('slot-insert')).filter((line) =>
      line.topic.endsWith('/report'),
    );
    const store = createPrinterStateStore({ kind: 'printer', startedAt: reports[0]?.t ?? '' });
    const clock = manualTimers();
    let nowMs = Date.parse(reports[0]?.t ?? '');
    const published: unknown[] = [];
    const recorded = createPrinterControlService({
      store,
      transport: {
        publish: async (payload) => {
          published.push(payload);
        },
      },
      plate: () => ({ state: 'clear', type: 'textured_plate' }),
      log: silentLogger,
      timers: clock.timers,
      nowMs: () => nowMs,
    });
    const feed = (line: (typeof reports)[number]) => {
      nowMs = Date.parse(line.t);
      store.handle({ type: 'message', at: line.t, payload: line.payload });
    };
    const time = (line: (typeof reports)[number]) => line.t.slice(11, 23);
    store.handle({ type: 'connected', at: reports[0]?.t ?? '' });
    for (const line of reports.filter((l) => time(l) < '23:43:18.000')) feed(line);

    const pending = recorded.rereadSlot(SLOT_0);
    await flush();
    expect(published).toHaveLength(1);
    for (const line of reports.filter((l) => time(l) >= '23:43:18.000' && time(l) < '23:44:00.000')) {
      feed(line);
      await flush();
    }

    const result = await pending;
    expect(result.started_at.slice(11, 19)).toBe('23:43:19');
    expect(result.finished_at.slice(11, 19)).toBe('23:43:39');
    expect(result.slot).toMatchObject({
      state: 11,
      present: true,
      bambu: false,
      reading: false,
      in_use: false,
    });
  });
});

describe('the slot commands after a reconnect', () => {
  /** The connection is lost and made again; the first report of the new one says nothing of the AMS. */
  function reconnected(h: Harness) {
    h.store.handle({ type: 'disconnected', at: '2026-12-18T10:00:02Z' });
    h.store.handle({ type: 'connected', at: '2026-12-18T10:00:03Z' });
    // A partial status report: recent enough for a command, and of this connection.
    h.reply({ command: 'push_status', nozzle_temper: 31 });
  }

  it('never write a slot on the strength of what it held before the outage', async () => {
    const h = harness();
    // During the outage the third-party spool of slot 0 gave way to an original Bambu spool.
    h.setTray(0, { tray_uuid: BAMBU_UUID, tag_uid: '1122334455667788', remain: 90 });
    reconnected(h);
    expect(h.store.state().status?.slots[0]).toMatchObject({ bambu: false, present: true, state: 11 });

    const refused = await rejection(control(h));

    expect(refused.status).toBe(503);
    // Its own text and code, not the one of a printer that is out of reach.
    expect(refused.code).toBe('unavailable');
    expect(refused.details?.map((detail) => detail.path)).toEqual(['slots.awaiting_slots']);
    expect(text(refused)).toContain(
      'The printer is connected, but since the connection was made it has not yet',
    );
    expect(text(refused)).toContain('what is in the AMS and on the external holder');
    expect(refused.text(API_MESSAGES.de)).toContain(
      'Der Drucker ist verbunden, hat aber seit dem Verbindungsaufbau',
    );
    expect(refused.toBody(API_MESSAGES.de).error.details?.[0]).toMatchObject({
      path: 'slots.awaiting_slots',
      message: expect.stringContaining('Bis dahin macht die Bridge nichts mit den Fächern') as unknown,
    });
    expect(h.published).toEqual([]);
    expect(h.control.busy()).toBe(false);

    // The full report says what is there: the bridge never writes an original Bambu spool's slot.
    h.report();
    const bambu = await rejection(control(h));
    expect(bambu.status).toBe(409);
    expect(text(bambu)).toContain('original Bambu spool');
    expect(h.published).toEqual([]);
  });

  it('send no feed check and no re-read until a report of the new connection has carried the slots', async () => {
    const h = harness();
    reconnected(h);

    expect((await rejection(h.control.checkSlotFeed(SLOT_0))).status).toBe(503);
    expect((await rejection(h.control.rereadSlot(SLOT_0))).status).toBe(503);
    expect(h.published).toEqual([]);

    // A report that carries the trays but not whether they are there, read or feeding is not enough either.
    h.reply({ command: 'push_status', ams: { ams: [{ id: '0', tray: structuredClone(TRAYS) }] } });
    expect(text(await rejection(h.control.rereadSlot(SLOT_0)))).toContain(
      'has not yet reported what is in the AMS',
    );
    expect(h.published).toEqual([]);

    h.report();
    const pending = h.control.rereadSlot(SLOT_0);
    await flush();
    expect(h.commands()).toEqual(['ams_get_rfid']);
    h.clock.fireNext();
    await pending.catch(() => undefined);
  });

  it('wait for the filament-change state of the new connection, which keeps them away from a loading AMS', async () => {
    const h = harness();
    // Before the outage the printer was at rest; its reports carried `ams_status`.
    h.setExtra({ ams_status: 0 });
    h.report();
    h.store.handle({ type: 'disconnected', at: '2026-12-18T10:00:03Z' });
    h.store.handle({ type: 'connected', at: '2026-12-18T10:00:04Z' });
    // The slots, new – but not whether a filament change is under way (one is, started at the printer's screen).
    h.setExtra({});
    h.report();

    const refused = await rejection(h.control.checkSlotFeed(SLOT_0));
    expect(refused.status).toBe(503);
    expect(refused.details?.[0]?.path).toBe('slots.awaiting_slots');
    expect(h.published).toEqual([]);

    h.setExtra({ ams_status: 256 });
    h.report();
    const changing = await rejection(h.control.checkSlotFeed(SLOT_0));
    expect(changing.status).toBe(409);
    expect(h.published).toEqual([]);
  });

  it('go on as before when the first report of the new connection is a full one', async () => {
    const h = harness();
    h.store.handle({ type: 'disconnected', at: '2026-12-18T10:00:02Z' });
    h.store.handle({ type: 'connected', at: '2026-12-18T10:00:03Z' });
    h.report();

    const pending = control(h);
    await flush();

    expect(h.commands()).toEqual(['ams_filament_setting']);
    h.clock.fireNext();
    await pending.catch(() => undefined);
  });
});

describe('the feed check and the re-read on the simulated printer', () => {
  function simulated() {
    const start = new Date('2026-12-16T12:00:00Z');
    let release: (() => void) | null = null;
    const sim = createSimulatedPrinterControl({
      source: createPrinterSimulation({ now: () => start }),
      plate: () => ({ state: 'unknown', type: null }),
      log: silentLogger,
      now: () => '2026-12-16T12:00:00Z',
      sleep: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    return { ...sim, finish: () => release?.() };
  }

  it('reads a slot for a while: state 5 with its read bit, busy, then ready with its values', async () => {
    const sim = simulated();
    const pending = sim.control.rereadSlot({ amsId: 0, trayId: 0 });
    await flush();

    expect(sim.control.busy()).toBe(true);
    expect(sim.slots()?.slots[0]).toMatchObject({ state: 5, reading: true });
    expect((await rejection(sim.control.checkSlotFeed({ amsId: 0, trayId: 1 }))).status).toBe(409);
    sim.finish();
    expect(await pending).toMatchObject({
      slot: { state: 11, reading: false, bambu: true, tray_uuid: MOCK_TRAY_UUIDS['0/0'] },
    });
    expect(sim.control.busy()).toBe(false);
  });

  it('checks the feed: state 27 with the hall bit for a while', async () => {
    const sim = simulated();
    const pending = sim.control.checkSlotFeed({ amsId: 0, trayId: 1 });
    await flush();
    expect(sim.slots()?.slots[1]).toMatchObject({ state: 27, hall_out: true });
    sim.finish();
    expect(await pending).toEqual({ moved_at: expect.any(String), finished_at: expect.any(String) });
  });

  it('applies the same refusals', async () => {
    const sim = simulated();

    expect((await rejection(sim.control.rereadSlot({ amsId: 255, trayId: 254 }))).status).toBe(400);
    expect((await rejection(sim.control.checkSlotFeed({ amsId: 0, trayId: 3 }))).status).toBe(409);
    expect((await rejection(sim.control.rereadSlot({ amsId: 1, trayId: 0 }))).status).toBe(404);
  });
});

describe('spools out of the simulated AMS and into it', () => {
  /** The simulated printer `elapsedMs` into its cycle (idle at first, printing from 1:30), with a clock to move. */
  function simulated(elapsedMs = 0) {
    let now = Date.parse('2026-12-16T12:00:00Z');
    // The simulation starts at its first look at the clock.
    const source = createPrinterSimulation({ now: () => new Date(now) });
    now += elapsedMs;
    const sim = createSimulatedPrinterControl({
      source,
      plate: () => ({ state: 'unknown', type: null }),
      log: silentLogger,
      now: () => '2026-12-16T12:00:00Z',
      nowMs: () => now,
    });
    return {
      ...sim,
      slot: (trayId: number) => sim.slots()?.slots[trayId],
      tray: (trayId: number) => sim.source.current().ams[0]?.trays[trayId],
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  const at = (trayId: number) => ({ amsId: 0, trayId });
  const refusal = (run: () => unknown): AppError => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      return error as AppError;
    }
    throw new Error('did not fail');
  };

  it('shows a third-party spool pushed into an empty slot: a read, then ready without a Bambu tag', () => {
    const sim = simulated();
    expect(sim.slot(3)).toMatchObject({ state: 10, present: false });

    sim.slotControls.insert(at(3));
    expect(sim.slot(3)).toMatchObject({
      state: 5,
      present: true,
      reading: true,
      bambu: null,
      tray_type: null,
      tray_uuid: null,
    });
    expect(sim.tray(3)).toMatchObject({ present: true, material: null });

    sim.advance(5_000);
    expect(sim.slot(3)).toMatchObject({
      state: 11,
      present: true,
      reading: false,
      bambu: false,
      tray_type: null,
      tray_uuid: null,
      tag_uid: null,
    });
  });

  it('shows an original Bambu spool with its spool ID, its tag and its values once it is read', () => {
    const sim = simulated();

    sim.slotControls.insert(at(3), {
      bambu: true,
      trayUuid: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
      tagUid: 'a1b2c3d4',
      material: 'PETG',
      colorHex: '#112233',
      filamentId: 'GFG00',
      remainPercent: 73,
    });
    expect(sim.slot(3)).toMatchObject({ state: 5, reading: true, bambu: null, tray_uuid: null });
    sim.advance(5_000);

    expect(sim.slot(3)).toMatchObject({
      state: 11,
      bambu: true,
      tray_uuid: BAMBU_UUID,
      tag_uid: 'A1B2C3D400000100',
      tray_type: 'PETG',
      tray_info_idx: 'GFG00',
      tray_color: '112233FF',
      remain: 73,
    });
    expect(sim.tray(3)).toMatchObject({ material: 'PETG', bambu_spool: true, remain_percent: 73 });

    // Without values: a full green PLA spool no spool of the fake app has.
    const plain = simulated();
    plain.slotControls.insert(at(3), { bambu: true });
    plain.advance(5_000);
    expect(plain.slot(3)).toMatchObject({ bambu: true, tray_uuid: MOCK_INSERTED_TRAY_UUID, tag_uid: null });
  });

  it('empties a slot, and a third-party spool pushed in again keeps the slot’s manual values', async () => {
    const sim = simulated();
    await sim.control.writeSlot({ amsId: 0, trayId: 1, setting: { ...PETG, tray_info_idx: 'GFG99' } });

    sim.slotControls.remove(at(1));
    expect(sim.slot(1)).toMatchObject({
      state: 10,
      present: false,
      tray_type: null,
      bambu: null,
      cali_idx: null,
    });
    expect(sim.tray(1)).toMatchObject({ present: false, material: null });
    // Again: it stays empty.
    sim.slotControls.remove(at(1));

    sim.slotControls.insert(at(1));
    expect(sim.slot(1)).toMatchObject({ state: 5, tray_type: null });
    sim.advance(5_000);
    expect(sim.slot(1)).toMatchObject({
      state: 11,
      bambu: false,
      tray_type: 'PETG',
      tray_info_idx: 'GFG99',
      cali_idx: 1,
    });
  });

  it('forgets what was written for the spool before when a Bambu spool is pushed in', async () => {
    const sim = simulated();
    await sim.control.writeSlot({ amsId: 0, trayId: 1, setting: { ...PETG, tray_info_idx: 'GFG99' } });
    sim.slotControls.remove(at(1));

    sim.slotControls.insert(at(1), { bambu: true });
    sim.advance(5_000);

    expect(sim.slot(1)).toMatchObject({
      bambu: true,
      tray_type: 'PLA',
      tray_info_idx: 'GFA00',
      cali_idx: -1,
    });
  });

  it('reads no tag during a print: the slot is back at once with the values of before', () => {
    const sim = simulated(SIMULATION_TIMELINE.printing + 1_000);
    expect(sim.source.current().state).toBe('printing');
    // Slot 0 feeds the print: it stays where it is.
    expect(refusal(() => sim.slotControls.remove(at(0))).status).toBe(409);

    sim.slotControls.remove(at(2));
    sim.slotControls.insert(at(2), { bambu: true, trayUuid: BAMBU_UUID });

    // The Bambu spool before, with its spool ID: nothing was read.
    expect(sim.slot(2)).toMatchObject({
      state: 11,
      reading: false,
      bambu: true,
      tray_uuid: MOCK_TRAY_UUIDS['0/2'],
      tray_type: 'PLA',
    });
    sim.slotControls.insert(at(3));
    expect(sim.slot(3)).toMatchObject({ state: 11, present: true, bambu: false, tray_type: null });
  });

  it('refuses a slot that holds a spool, the external holder and a slot it does not have', () => {
    const sim = simulated();

    const occupied = refusal(() => sim.slotControls.insert(at(1)));
    expect(occupied.status).toBe(409);
    expect(text(occupied)).toContain('Take it out first');
    expect(occupied.text(API_MESSAGES.de)).toContain('Nimm sie zuerst heraus');
    expect(refusal(() => sim.slotControls.insert({ amsId: 255, trayId: 254 })).status).toBe(400);
    expect(refusal(() => sim.slotControls.remove({ amsId: 1, trayId: 0 })).status).toBe(404);
  });
});
