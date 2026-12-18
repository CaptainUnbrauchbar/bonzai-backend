import { describe, expect, it } from 'vitest';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { silentLogger } from '../../src/lib/log.ts';
import {
  createPrinterControlService,
  DEFAULT_K_PROFILE_RESELECT_BUDGET_MS,
  type PlateView,
  type StartNotes,
  type StartPrintInput,
} from '../../src/services/printer/control.ts';
import {
  formatStartWarning,
  kProfileStep,
  kProfileWarning,
  planKProfileReselection,
  slotsOfMapping,
  type AssignedSlotProfile,
} from '../../src/services/printer/kprofile.ts';
import type { SlotDetail } from '../../src/services/printer/model.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';
import { readRecording, recordingFile } from './recordings.ts';

// AP-33 step 3: before a print starts, the K profile of every used slot with a spool the bridge wrote is selected
// again where the printer lost it. The plan as pure functions, then the control service against a state store fed by
// hand and a fake transport, and a replay of a recorded start. Never a real printer.

// --- the plan ----------------------------------------------------------------------------------------------------

const detail = (amsId: number, trayId: number, patch: Partial<SlotDetail> = {}): SlotDetail => ({
  ams_id: amsId,
  tray_id: trayId,
  state: amsId === 255 ? null : 11,
  present: true,
  tray_type: 'PLA',
  tray_info_idx: 'GFL99',
  tray_color: 'FFFFFFFF',
  nozzle_temp_min: 190,
  nozzle_temp_max: 230,
  tray_uuid: null,
  tag_uid: null,
  cali_idx: -1,
  remain: null,
  bambu: false,
  in_use: false,
  reading: amsId === 255 ? null : false,
  hall_out: false,
  ...patch,
});

const assigned = (
  amsId: number,
  trayId: number,
  caliIdx: number | null,
  filamentId: string | null = 'GFL99',
) => ({ amsId, trayId, caliIdx, filamentId }) satisfies AssignedSlotProfile;

const AMS_0_2: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [0, -1, 2, 0],
  ams_mapping2: [
    { ams_id: 0, slot_id: 0 },
    { ams_id: 255, slot_id: 255 },
    { ams_id: 0, slot_id: 2 },
    { ams_id: 0, slot_id: 0 },
  ],
};
const EXTERNAL: PrintAmsMapping = {
  use_ams: false,
  ams_mapping: [-1],
  ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
};

describe('the slots a mapping uses', () => {
  it('lists each AMS slot once and skips the filaments the plate does not use', () => {
    expect(slotsOfMapping(AMS_0_2)).toEqual([
      { amsId: 0, trayId: 0 },
      { amsId: 0, trayId: 2 },
    ]);
  });

  it('names the external holder for a print from it', () => {
    expect(slotsOfMapping(EXTERNAL)).toEqual([{ amsId: 255, trayId: 254 }]);
  });
});

describe('the step for one slot', () => {
  it.each<[string, AssignedSlotProfile, SlotDetail | undefined, ReturnType<typeof kProfileStep>]>([
    [
      'the printer shows the choice',
      assigned(0, 0, 3),
      detail(0, 0, { cali_idx: 3 }),
      { kind: 'leave', why: 'same' },
    ],
    ['the printer default kept', assigned(0, 0, -1), detail(0, 0), { kind: 'leave', why: 'same' }],
    [
      'the profile lost',
      assigned(0, 0, 3),
      detail(0, 0),
      { kind: 'select', caliIdx: 3, filamentId: 'GFL99' },
    ],
    [
      'another profile selected on the screen',
      assigned(0, 0, -1),
      detail(0, 0, { cali_idx: 5 }),
      { kind: 'select', caliIdx: -1, filamentId: 'GFL99' },
    ],
    ['no choice kept', assigned(0, 0, null), detail(0, 0), { kind: 'choose', filamentId: 'GFL99' }],
    [
      'the spool unknown: the filament ID the slot shows',
      assigned(0, 0, 3, null),
      detail(0, 0, { tray_info_idx: 'GFG99' }),
      { kind: 'select', caliIdx: 3, filamentId: 'GFG99' },
    ],
    [
      'an original Bambu spool, whatever is kept',
      assigned(0, 0, 3),
      detail(0, 0, { bambu: true, tray_uuid: '0123456789ABCDEF0123456789ABCDEF' }),
      { kind: 'leave', why: 'bambu' },
    ],
    [
      'a slot the report does not name',
      assigned(0, 0, 3),
      undefined,
      { kind: 'unknown', why: 'slot_unreported' },
    ],
    [
      'no cali_idx reported',
      assigned(0, 0, 3),
      detail(0, 0, { cali_idx: null }),
      { kind: 'unknown', why: 'cali_unreported' },
    ],
    [
      'no filament ID anywhere',
      assigned(0, 0, 3, null),
      detail(0, 0, { tray_info_idx: null }),
      { kind: 'unknown', why: 'filament_unknown' },
    ],
  ])('%s', (_name, spool, slot, step) => {
    expect(kProfileStep(spool, slot)).toEqual(step);
  });
});

describe('the plan of a start', () => {
  it('takes only the used slots that hold a spool the bridge wrote', () => {
    const plan = planKProfileReselection(
      AMS_0_2,
      [assigned(0, 0, 3), assigned(0, 1, 3), assigned(255, 254, 2)],
      [detail(0, 0), detail(0, 1), detail(0, 2), detail(255, 254)],
    );
    // Slot 2 is used but holds no spool of the bridge; slot 1 and the external holder are not used.
    expect(plan).toEqual([
      { address: { amsId: 0, trayId: 0 }, step: { kind: 'select', caliIdx: 3, filamentId: 'GFL99' } },
    ]);
  });

  it('takes the external holder for a print from it', () => {
    expect(planKProfileReselection(EXTERNAL, [assigned(255, 254, 2)], [detail(255, 254)])).toEqual([
      { address: { amsId: 255, trayId: 254 }, step: { kind: 'select', caliIdx: 2, filamentId: 'GFL99' } },
    ]);
  });
});

describe('the warning on the job', () => {
  it('names the slot as the panel does, in English and German', () => {
    const ams = kProfileWarning({ amsId: 1, trayId: 2 });
    expect(ams).toEqual({
      code: 'k_profile_not_selected',
      scope: 'moment',
      target: { kind: 'ams', unit: 1, slot: 2 },
    });
    expect(formatStartWarning(ams, API_MESSAGES.en)).toBe(
      'The K profile of slot B3 could not be checked or selected again before the start: the printer may print this filament with its default K value.',
    );
    expect(formatStartWarning(kProfileWarning({ amsId: 255, trayId: 254 }), API_MESSAGES.de)).toBe(
      'Das K-Profil von der externen Spule konnte vor dem Start nicht geprüft oder erneut gewählt werden: Der Drucker druckt dieses Filament womöglich mit seinem Standard-K-Wert.',
    );
    expect(formatStartWarning(kProfileWarning({ amsId: 128, trayId: 0 }), API_MESSAGES.en)).toContain(
      'slot HT1',
    );
  });
});

// --- the control service -----------------------------------------------------------------------------------------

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
  /** Runs the first waiting timer of that length. */
  const fire = (ms: number) => {
    const entry = pending.find((p) => p.ms === ms);
    if (!entry) throw new Error(`no timer of ${ms} ms waiting (${pending.map((p) => p.ms).join(', ')})`);
    pending.splice(pending.indexOf(entry), 1);
    entry.run();
  };
  return { timers, pending, fire };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const VALID_MD5 = '6C196557369032C6C4DD846594A41BD5';
const TASK_ID = '700000007';
const SLOT_0: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [0],
  ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
};

/** One white PLA in AMS 0 slot 0, sliced for the fake printer (`Fake P2S`, 0.4 mm, textured plate). */
const START: StartPrintInput = {
  fileName: 'bonzai-7-cube.gcode.3mf',
  plate: 1,
  md5: VALID_MD5,
  taskId: TASK_ID,
  file: {
    printer_model_id: null,
    printer_model: 'Fake P2S',
    nozzle_diameter: 0.4,
    plate_type: 'textured_plate',
    filaments: [
      { id: 1, type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'GFL99', used_grams: 12, used_meters: 4 },
    ],
  },
  releasedMapping: SLOT_0,
  bedLeveling: 'auto',
  flowCali: 'off',
  timelapse: false,
};

/** White PLA in slots 0 and 2: a start that uses both. */
const START_TWO: StartPrintInput = {
  ...START,
  file: {
    ...START.file,
    filaments: [
      { id: 1, type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'GFL99', used_grams: 12, used_meters: 4 },
      { id: 2, type: 'PETG', color_hex: '#000000', tray_info_idx: 'GFG99', used_grams: 3, used_meters: 1 },
    ],
  },
  releasedMapping: {
    use_ams: true,
    ams_mapping: [0, 2],
    ams_mapping2: [
      { ams_id: 0, slot_id: 0 },
      { ams_id: 0, slot_id: 2 },
    ],
  },
};

/** The same print from the external holder. */
const START_EXTERNAL: StartPrintInput = {
  ...START,
  overrides: [{ filament_id: 1, target: { kind: 'external' } }],
  releasedMapping: EXTERNAL,
};

const tray = (id: number, patch: Record<string, unknown> = {}) => ({
  id: String(id),
  state: 11,
  tray_type: 'PLA',
  tray_color: 'FFFFFFFF',
  tray_info_idx: 'GFL99',
  nozzle_temp_min: '190',
  nozzle_temp_max: '230',
  tag_uid: '0000000000000000',
  tray_uuid: '00000000000000000000000000000000',
  cali_idx: -1,
  ...patch,
});

/** An idle P2S ready for `START`: stick, nozzle, white PLA in slot 0, black PETG in slot 2, PLA on the holder. */
function ready(trays: Record<number, Record<string, unknown>> = {}, patch: Record<string, unknown> = {}) {
  return {
    command: 'push_status',
    gcode_state: 'IDLE',
    sdcard: true,
    nozzle_diameter: 0.4,
    ams: {
      tray_exist_bits: '5',
      tray_reading_bits: '0',
      tray_now: '255',
      ams: [
        {
          id: '0',
          tray: [
            tray(0, trays[0]),
            { id: '1', state: 10 },
            tray(2, { tray_type: 'PETG', tray_color: '000000FF', tray_info_idx: 'GFG99', ...trays[2] }),
            { id: '3', state: 10 },
          ],
        },
      ],
    },
    vir_slot: [
      {
        id: '255',
        tray_type: 'PLA',
        tray_color: 'FFFFFFFF',
        tray_info_idx: 'GFL99',
        nozzle_temp_min: '190',
        nozzle_temp_max: '230',
        cali_idx: -1,
        ...trays[254],
      },
    ],
    ...patch,
  };
}

const T0 = Date.parse('2026-12-18T12:00:00.000Z');

function harness(spools: AssignedSlotProfile[] = []) {
  const store = createPrinterStateStore({ kind: 'printer', startedAt: new Date(T0).toISOString() });
  const published: Record<string, Record<string, unknown>>[] = [];
  const clock = manualTimers();
  let nowMs = T0;
  let plate: PlateView = { state: 'clear', type: 'textured_plate' };
  let assignedSpools = spools;
  const at = () => new Date(nowMs).toISOString();
  const control = createPrinterControlService({
    store,
    transport: { publish: async (payload) => void published.push(payload as never) },
    plate: () => plate,
    assignedSlots: () => assignedSpools,
    log: silentLogger,
    timers: clock.timers,
    now: at,
    nowMs: () => nowMs,
  });
  store.handle({ type: 'connected', at: at() });
  store.handle({
    type: 'message',
    at: at(),
    payload: {
      info: { command: 'get_version', module: [{ name: 'ota', product_name: 'Fake P2S', sw_ver: '01.03' }] },
    },
  });
  /** A status report one second later: the control's clock follows, so it is always fresh. */
  const report = (print: Record<string, unknown>) => {
    nowMs += 1000;
    store.handle({ type: 'message', at: at(), payload: { print } });
  };
  report(ready());
  const notes: StartNotes[] = [];
  const hook = (n: StartNotes) => void notes.push(n);
  const commands = () => published.map((p) => p.print?.command);
  /** The printer's answer to the last published command. */
  const answer = (patch: Record<string, unknown>) => {
    const last = published.at(-1)?.print ?? {};
    store.handle({
      type: 'message',
      at: at(),
      payload: { print: { command: last.command, sequence_id: last.sequence_id, ...patch } },
    });
  };
  /** The report that confirms the start. */
  const confirmStart = () => report(ready({}, { gcode_state: 'PREPARE', job_id: TASK_ID, task_id: TASK_ID }));
  return {
    store,
    control,
    published,
    commands,
    clock,
    report,
    answer,
    notes,
    hook,
    confirmStart,
    setPlate: (next: PlateView) => {
      plate = next;
    },
    setAssigned: (next: AssignedSlotProfile[]) => {
      assignedSpools = next;
    },
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe('the start selects lost K profiles again', () => {
  it('selects a lost profile, waits for the report, then starts the print', async () => {
    const h = harness([assigned(0, 0, 3)]);
    const start = h.control.startPrint(START, h.hook);
    await flush();
    // The profile first, the start not yet: busy, and the hook not called.
    expect(h.published).toEqual([
      {
        print: {
          sequence_id: expect.any(String) as unknown,
          command: 'extrusion_cali_sel',
          tray_id: 0,
          ams_id: 0,
          slot_id: 0,
          cali_idx: 3,
          filament_id: 'GFL99',
          nozzle_diameter: '0.4',
        },
      },
    ]);
    expect(h.control.busy()).toBe(true);
    expect(h.notes).toEqual([]);
    // A success answer alone confirms nothing.
    h.answer({ result: 'success' });
    await flush();
    expect(h.commands()).toEqual(['extrusion_cali_sel']);

    h.report(ready({ 0: { cali_idx: 3 } }));
    await flush();
    expect(h.commands()).toEqual(['extrusion_cali_sel', 'project_file']);
    expect(h.notes).toEqual([{ warnings: [] }]);
    h.confirmStart();
    expect(await start).toMatchObject({ task_id: TASK_ID });
    expect(h.control.busy()).toBe(false);
  });

  it('sends nothing but project_file when the printer shows every profile, and calls the hook at once', async () => {
    const h = harness([assigned(0, 0, 3), assigned(0, 2, -1)]);
    h.report(ready({ 0: { cali_idx: 3 } }));
    const start = h.control.startPrint(START_TWO, h.hook);
    // Synchronously, as before: nothing to select, no wait.
    expect(h.notes).toEqual([{ warnings: [] }]);
    await flush();
    expect(h.commands()).toEqual(['project_file']);
    h.confirmStart();
    await start;
  });

  it('never touches an original Bambu spool, whatever is kept for its slot', async () => {
    const h = harness([assigned(0, 0, 3)]);
    h.report(ready({ 0: { tag_uid: '1122334455667788', tray_uuid: '0123456789ABCDEF0123456789ABCDEF' } }));
    const start = h.control.startPrint(START, h.hook);
    await flush();
    expect(h.commands()).toEqual(['project_file']);
    expect(h.notes).toEqual([{ warnings: [] }]);
    h.confirmStart();
    await start;
  });

  it('starts the print with a warning when the selection is not confirmed in time', async () => {
    const h = harness([assigned(0, 0, 3)]);
    const start = h.control.startPrint(START, h.hook);
    await flush();
    h.report(ready());
    h.clock.fire(10_000);
    await flush();
    expect(h.commands()).toEqual(['extrusion_cali_sel', 'project_file']);
    expect(h.notes).toEqual([
      {
        warnings: [
          { code: 'k_profile_not_selected', scope: 'moment', target: { kind: 'ams', unit: 0, slot: 0 } },
        ],
      },
    ]);
    h.confirmStart();
    await start;
  });

  it('starts with a warning when the printer refuses the selection', async () => {
    const h = harness([assigned(0, 0, 3)]);
    const start = h.control.startPrint(START, h.hook);
    await flush();
    h.answer({ result: 'fail', reason: 'unknown' });
    await flush();
    expect(h.commands()).toEqual(['extrusion_cali_sel', 'project_file']);
    expect(h.notes[0]?.warnings).toHaveLength(1);
    h.confirmStart();
    await start;
  });

  it('selects two slots one after the other and warns only of the one that failed', async () => {
    const h = harness([assigned(0, 0, 3), assigned(0, 2, 4, 'GFG99')]);
    const start = h.control.startPrint(START_TWO, h.hook);
    await flush();
    expect(h.published.map((p) => [p.print?.command, p.print?.tray_id, p.print?.cali_idx])).toEqual([
      ['extrusion_cali_sel', 0, 3],
    ]);
    h.report(ready({ 0: { cali_idx: 3 } }));
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ tray_id: 2, cali_idx: 4, filament_id: 'GFG99' });
    h.clock.fire(10_000);
    await flush();
    expect(h.commands()).toEqual(['extrusion_cali_sel', 'extrusion_cali_sel', 'project_file']);
    expect(h.notes[0]?.warnings.map((w) => w.target)).toEqual([{ kind: 'ams', unit: 0, slot: 2 }]);
    h.confirmStart();
    await start;
  });

  it('selects the external holder’s profile for a print from it', async () => {
    const h = harness([assigned(255, 254, 2)]);
    const start = h.control.startPrint(START_EXTERNAL, h.hook);
    await flush();
    expect(h.published[0]?.print).toMatchObject({
      command: 'extrusion_cali_sel',
      tray_id: 254,
      ams_id: 255,
      slot_id: 0,
      cali_idx: 2,
    });
    h.report(ready({ 254: { cali_idx: 2 } }));
    await flush();
    expect(h.commands()).toEqual(['extrusion_cali_sel', 'project_file']);
    expect(h.published[1]?.print).toMatchObject({ use_ams: false });
    h.confirmStart();
    await start;
  });

  it('chooses again from the printer’s profiles when the bridge kept no choice', async () => {
    const h = harness([assigned(0, 0, null)]);
    const start = h.control.startPrint(START, h.hook);
    await flush();
    expect(h.published[0]?.print).toMatchObject({ command: 'extrusion_cali_get', nozzle_diameter: '0.4' });
    h.answer({
      result: 'success',
      filaments: [
        { cali_idx: 7, filament_id: 'GFL99', name: 'Generic PLA', k_value: '0.020', nozzle_diameter: '0.4' },
      ],
    });
    await flush();
    expect(h.published[1]?.print).toMatchObject({ command: 'extrusion_cali_sel', cali_idx: 7 });
    h.report(ready({ 0: { cali_idx: 7 } }));
    await flush();
    expect(h.commands()).toEqual(['extrusion_cali_get', 'extrusion_cali_sel', 'project_file']);
    expect(h.notes).toEqual([{ warnings: [] }]);
    h.confirmStart();
    await start;
  });

  it('warns and selects nothing after a reconnect until a report of this connection carried the slots', async () => {
    const h = harness([assigned(0, 0, 3)]);
    // Before the outage the printer showed the bridge's profile.
    h.report(ready({ 0: { cali_idx: 3 } }));
    h.store.handle({ type: 'disconnected', at: '2026-12-18T12:00:02.200Z' });
    h.store.handle({ type: 'connected', at: '2026-12-18T12:00:02.500Z' });
    // A fresh but partial first report: no AMS. The merged report still shows profile 3, of before the outage.
    h.report({ command: 'push_status', gcode_state: 'IDLE', nozzle_temper: 26 });
    const start = h.control.startPrint(START, h.hook);
    await flush();
    expect(h.commands()).toEqual(['project_file']);
    expect(h.notes[0]?.warnings).toEqual([kProfileWarning({ amsId: 0, trayId: 0 })]);
    h.confirmStart();
    await start;
  });

  it('ends the start as before when the printer goes away during a selection', async () => {
    const h = harness([assigned(0, 0, 3)]);
    const start = h.control.startPrint(START, h.hook);
    await flush();
    h.store.handle({ type: 'disconnected', at: '2026-12-18T12:00:02.000Z' });
    await expect(start).rejects.toMatchObject({ status: 503 });
    expect(h.commands()).toEqual(['extrusion_cali_sel']);
    expect(h.notes).toEqual([]);
    expect(h.control.busy()).toBe(false);
  });

  it('starts from a fresh pre-flight after the selections', async () => {
    const h = harness([assigned(0, 0, 3)]);
    const start = h.control.startPrint(START, h.hook);
    await flush();
    // Meanwhile the plate became occupied (it cannot through the queue during a start; the rule holds anyway).
    h.setPlate({ state: 'occupied', type: 'textured_plate' });
    h.report(ready({ 0: { cali_idx: 3 } }));
    await expect(start).rejects.toMatchObject({ status: 409, reason: 'preflight_blocked' });
    expect(h.commands()).toEqual(['extrusion_cali_sel']);
    expect(h.notes).toEqual([]);
  });

  it('is busy meanwhile: a slot write and a second start are refused', async () => {
    const h = harness([assigned(0, 0, 3)]);
    const start = h.control.startPrint(START, h.hook);
    await flush();
    await expect(h.control.startPrint(START, h.hook)).rejects.toMatchObject({ status: 409 });
    await expect(
      h.control.writeSlot({
        amsId: 0,
        trayId: 2,
        setting: {
          tray_type: 'PETG',
          tray_info_idx: 'GFG99',
          tray_color: '000000FF',
          nozzle_temp_min: 230,
          nozzle_temp_max: 250,
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
    h.report(ready({ 0: { cali_idx: 3 } }));
    await flush();
    h.confirmStart();
    await start;
  });

  it('leaves a slot it can no longer reach within the budget, with a warning', async () => {
    const h = harness([assigned(0, 0, 3), assigned(0, 2, 4, 'GFG99')]);
    const start = h.control.startPrint(START_TWO, h.hook);
    await flush();
    // The first selection took the whole budget.
    h.advance(DEFAULT_K_PROFILE_RESELECT_BUDGET_MS);
    h.report(ready({ 0: { cali_idx: 3 } }));
    await flush();
    expect(h.commands()).toEqual(['extrusion_cali_sel', 'project_file']);
    expect(h.notes[0]?.warnings.map((w) => w.target)).toEqual([{ kind: 'ams', unit: 0, slot: 2 }]);
    h.confirmStart();
    await start;
  });

  it('selects nothing without the slot assignment', async () => {
    const h = harness([]);
    const start = h.control.startPrint(START, h.hook);
    expect(h.notes).toEqual([{ warnings: [] }]);
    await flush();
    expect(h.commands()).toEqual(['project_file']);
    h.confirmStart();
    await start;
  });
});

describe('a replay of the recorded start (print-ams)', () => {
  it('sends only project_file when the slot shows the profile the bridge chose', async () => {
    // Slot 0 held a third-party PCTG with the printer default (-1), as every slot in every recording.
    const lines = readRecording(recordingFile('print-ams')).filter((line) => line.topic.endsWith('/report'));
    const store = createPrinterStateStore({ kind: 'printer', startedAt: lines[0]?.t ?? null });
    store.handle({ type: 'connected', at: lines[0]?.t ?? '' });
    let nowMs = 0;
    for (const line of lines) {
      if (line.t >= '2026-12-16T22:29:01') break;
      nowMs = Date.parse(line.t);
      store.handle({ type: 'message', at: line.t, payload: line.payload });
    }
    store.handle({
      type: 'message',
      at: new Date(nowMs).toISOString(),
      payload: { info: { command: 'get_version', module: [{ name: 'ota', product_name: 'Bambu Lab P2S' }] } },
    });
    const published: Record<string, Record<string, unknown>>[] = [];
    const control = createPrinterControlService({
      store,
      transport: { publish: async (payload) => void published.push(payload as never) },
      plate: () => ({ state: 'clear', type: 'textured_plate' }),
      assignedSlots: () => [assigned(0, 0, -1, 'GFG97')],
      log: silentLogger,
      timers: manualTimers().timers,
      nowMs: () => nowMs,
    });
    const notes: StartNotes[] = [];
    void control
      .startPrint(
        {
          ...START,
          file: {
            printer_model_id: null,
            printer_model: 'Bambu Lab P2S',
            nozzle_diameter: 0.4,
            plate_type: 'textured_plate',
            filaments: [
              {
                id: 1,
                type: 'PCTG',
                color_hex: '#161616',
                tray_info_idx: 'GFG97',
                used_grams: 10,
                used_meters: 3,
              },
            ],
          },
        },
        (n) => void notes.push(n),
      )
      .catch(() => undefined);
    await flush();
    expect(published.map((p) => p.print?.command)).toEqual(['project_file']);
    expect(published[0]?.print).toMatchObject({
      ams_mapping: [0],
      ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
    });
    expect(notes).toEqual([{ warnings: [] }]);
  });
});
