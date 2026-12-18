import { describe, expect, it } from 'vitest';
import { decodeFeed, decodeStatus, unpackTemperature } from '../../src/services/printer/model.ts';
import { classifyMessage, mergeReport, type JsonObject } from '../../src/services/printer/report.ts';
import {
  initialPrinterState,
  readingOf,
  reducePrinterState,
  type PrinterEvent,
} from '../../src/services/printer/state.ts';
import { formatHmsCode, hmsSeverity, PrinterReadingSchema } from '../../src/shared/printer.ts';

const bambuTray = {
  id: '0',
  state: 11,
  tray_type: 'PLA',
  tray_sub_brands: 'PLA Basic',
  tray_color: 'FFAA00FF',
  tray_info_idx: 'GFA00',
  tag_uid: 'TAG-1',
  tray_uuid: 'TAG-2',
  remain: 80,
};

const base: JsonObject = {
  command: 'push_status',
  gcode_state: 'RUNNING',
  mc_percent: 40,
  nozzle_temper: 220,
  nozzle_target_temper: 220,
  bed_temper: 55,
  bed_target_temper: 55,
  ams: {
    tray_exist_bits: '1',
    tray_now: '0',
    ams: [{ id: '0', humidity_raw: '19', temp: '25.0', tray: [bambuTray] }],
  },
};

const run = (...events: PrinterEvent[]) => events.reduce(reducePrinterState, initialPrinterState(null));
const report = (print: JsonObject, at = '2026-12-17T10:00:00.000Z'): PrinterEvent => ({
  type: 'message',
  at,
  payload: { print },
});

describe('merging reports', () => {
  it('merges objects key by key and leaves both arguments unchanged', () => {
    const state = { a: 1, nested: { b: 2, c: 3 } };
    const patch = { nested: { c: 4 }, d: 5 };

    expect(mergeReport(state, patch)).toEqual({ a: 1, nested: { b: 2, c: 4 }, d: 5 });
    expect(state).toEqual({ a: 1, nested: { b: 2, c: 3 } });
    expect(patch).toEqual({ nested: { c: 4 }, d: 5 });
  });

  it('replaces arrays whole, so a pulled tray loses the spool that left', () => {
    const pulled = mergeReport(base, {
      ams: { tray_exist_bits: '0', ams: [{ id: '0', tray: [{ id: '0', state: 10 }] }] },
    });

    const tray = decodeStatus(pulled).ams[0]?.trays[0];
    expect(tray).toMatchObject({ present: false, material: null, filament_id: null, bambu_spool: null });
  });

  it('keeps what a partial report leaves out', () => {
    const state = run(report(base), report({ command: 'push_status', nozzle_temper: 221 }));

    expect(readingOf(state).temperatures.nozzle).toEqual({ current: 221, target: 220 });
    expect(readingOf(state).job?.progress_percent).toBe(40);
    expect(readingOf(state).ams[0]?.trays[0]?.material).toBe('PLA');
  });

  it('never merges the answer to a command, which carries fields with the names of a report', () => {
    const answer = { print: { command: 'project_file', subtask_name: 'other', result: 'success' } };
    const state = run(report({ ...base, subtask_name: 'bracket' }), {
      type: 'message',
      at: '2026-12-17T10:00:01.000Z',
      payload: answer,
    });

    expect(classifyMessage(answer)).toEqual({ kind: 'other' });
    expect(state.report.result).toBeUndefined();
    expect(readingOf(state).job?.name).toBe('bracket');
    expect(state.connection.last_report_at).toBe('2026-12-17T10:00:00.000Z');
  });

  it('reads the firmware from the answer to get_version, without serial numbers', () => {
    const message = classifyMessage({
      info: {
        command: 'get_version',
        module: [
          { name: 'ota', product_name: 'Bambu Lab P2S', sw_ver: '01.03.00.00', sn: 'SN-0' },
          { name: 'n3f/0', product_name: 'AMS 2 Pro (1)', sw_ver: '05.00.22.22', sn: 'SN-1' },
          { name: 'th', product_name: '', sw_ver: '03.00.25.84' },
        ],
      },
    });

    expect(message).toEqual({
      kind: 'version',
      modules: [
        { name: 'ota', product: 'Bambu Lab P2S', version: '01.03.00.00' },
        { name: 'n3f/0', product: 'AMS 2 Pro (1)', version: '05.00.22.22' },
        { name: 'th', product: null, version: '03.00.25.84' },
      ],
    });
  });
});

describe('the state model', () => {
  it('maps every known gcode_state and calls anything else unknown', () => {
    const states = [
      'IDLE',
      'PREPARE',
      'SLICING',
      'RUNNING',
      'PAUSE',
      'FINISH',
      'FAILED',
      'INIT',
      undefined,
    ].map((gcode_state) => decodeStatus({ ...base, gcode_state: gcode_state ?? null }).state);

    expect(states).toEqual([
      'idle',
      'preparing',
      'preparing',
      'printing',
      'paused',
      'finished',
      'failed',
      'unknown',
      'unknown',
    ]);
  });

  it('has no job while idle and takes the plate from the G-code file', () => {
    expect(decodeStatus({ ...base, gcode_state: 'IDLE' }).job).toBeNull();
    expect(decodeStatus({ ...base, gcode_file: '/data/Metadata/plate_3.gcode' }).job?.plate).toBe(3);
    expect(decodeStatus({ ...base, gcode_file: 'model.gcode' }).job?.plate).toBeNull();
  });

  it('tells a Bambu spool by its tag, not by tray_is_bbl_bits', () => {
    const thirdParty = { ...bambuTray, tag_uid: '0000000000000000', tray_uuid: '0'.repeat(32), remain: -1 };
    const status = decodeStatus({ ...base, ams: { ...(base.ams as JsonObject), tray_is_bbl_bits: '1' } });
    const third = decodeStatus({
      ...base,
      ams: { tray_exist_bits: '1', tray_is_bbl_bits: '1', ams: [{ id: '0', tray: [thirdParty] }] },
    });

    expect(status.ams[0]?.trays[0]).toMatchObject({
      bambu_spool: true,
      remain_percent: 80,
      filament_id: 'GFA00',
    });
    expect(third.ams[0]?.trays[0]).toMatchObject({
      bambu_spool: false,
      remain_percent: null,
      filament_id: 'GFA00',
    });
  });

  it("keeps the spool's tag ids in the slot details and out of the reading, which the slicer's key reads", () => {
    const state = run({ type: 'connected', at: '2026-12-17T10:00:00.000Z' }, report(base));

    expect(state.status?.slots[0]).toMatchObject({ tray_uuid: 'TAG-2', tag_uid: 'TAG-1' });
    const reading = JSON.stringify(readingOf(state));
    expect(reading).not.toContain('TAG-2');
    expect(reading).not.toContain('TAG-1');
  });

  it('gives no remaining filament while a Bambu spool is still estimated (-1)', () => {
    const status = decodeStatus({
      ...base,
      ams: { tray_exist_bits: '1', ams: [{ id: '0', tray: [{ ...bambuTray, remain: -1 }] }] },
    });

    expect(status.ams[0]?.trays[0]?.remain_percent).toBeNull();
  });

  it('decodes the feed from snow first and from tray_now without it', () => {
    const snow = (value: number) =>
      decodeFeed({ device: { extruder: { info: [{ snow: value }] } }, ams: { tray_now: '0' } });

    expect(snow(0xff00)).toEqual({ kind: 'external' });
    expect(snow(0xffff)).toEqual({ kind: 'none' });
    expect(snow(0x0102)).toEqual({ kind: 'ams', unit: 1, slot: 2 });
    expect(decodeFeed({ ams: { tray_now: '6' } })).toEqual({ kind: 'ams', unit: 1, slot: 2 });
    expect(decodeFeed({ ams: { tray_now: '254' } })).toEqual({ kind: 'external' });
    expect(decodeFeed({ ams: { tray_now: '255' } })).toEqual({ kind: 'none' });
    expect(decodeFeed({})).toBeNull();
  });

  it('does not call AMS slot 0 in use while the external spool is loaded (tray_now "0")', () => {
    const status = decodeStatus({
      ...base,
      device: { extruder: { info: [{ snow: 0xff00 }] } },
      vir_slot: [
        { id: '255', tray_type: 'PETG', tray_color: '161616FF', tag_uid: '0'.repeat(16), remain: 0 },
      ],
    });

    expect(status.ams[0]?.trays[0]?.in_use).toBe(false);
    expect(status.external_spool).toMatchObject({
      present: true,
      in_use: true,
      material: 'PETG',
      bambu_spool: false,
    });
    expect(status.external_spool?.remain_percent).toBeNull();
  });

  it('does not claim a spool on the external holder while it is not loaded', () => {
    const status = decodeStatus({ ...base, vt_tray: { id: '254', tray_type: 'PLA', tag_uid: '0' } });

    expect(status.external_spool).toMatchObject({ present: null, in_use: false, material: 'PLA' });
  });

  it('unpacks a packed temperature: target in the high 16 bits, current in the low 16 bits', () => {
    expect(unpackTemperature(16711934)).toEqual({ current: 254, target: 255 });
    expect(unpackTemperature(47)).toEqual({ current: 47, target: 0 });
    expect(unpackTemperature(-1)).toBeNull();
    const status = decodeStatus({
      device: { extruder: { info: [{ temp: 9175137 }] }, bed: { info: { temp: 4587576 } } },
    });
    expect(status.temperatures).toMatchObject({
      nozzle: { current: 97, target: 140 },
      bed: { current: 56, target: 70 },
    });
  });

  it('reads the door from bit 0x00800000 of stat, also past 32 bits', () => {
    expect(decodeStatus({ stat: '40258000' }).door_open).toBe(false);
    expect(decodeStatus({ stat: '40A58000' }).door_open).toBe(true);
    expect(decodeStatus({ stat: '1001040A180F0' }).door_open).toBe(true);
    expect(decodeStatus({ stat: '10010402180F0' }).door_open).toBe(false);
    expect(decodeStatus({}).door_open).toBeNull();
  });

  it('gives the space of the USB stick only with a stick', () => {
    const ipcam = { tl_external_free_kb: 1000, tl_external_total_kb: 4000 };

    expect(decodeStatus({ sdcard: true, ipcam }).usb_stick_space).toEqual({
      free_bytes: 1024000,
      total_bytes: 4096000,
    });
    expect(decodeStatus({ sdcard: false, ipcam }).usb_stick_space).toBeNull();
    expect(decodeStatus({}).usb_stick).toBeNull();
  });

  it('decodes detected_plate_id, detected_plate_type, print_error, toolhead_z_mm and homing', () => {
    const textured = run(
      report({
        ...base,
        print_error: 0,
        print_real_action: 0,
        device: { plate: { cur_id: 'P0101' }, toolhead: { pos_z: 0.05 } },
      }),
    );
    expect(textured.status?.detected_plate_id).toBe('P0101');
    expect(textured.status?.detected_plate_type).toBe('textured_plate');
    expect(textured.status?.toolhead_z_mm).toBe(50);
    expect(textured.status?.homing).toBe(false);
    expect(readingOf(textured).detected_plate_id).toBe('P0101');
    expect(readingOf(textured).detected_plate_type).toBe('textured_plate');
    expect(readingOf(textured).print_error).toBeNull();

    const eng = run(
      report({
        ...base,
        gcode_state: 'PAUSE',
        print_error: 83_918_929,
        print_real_action: 1,
        device: { plate: { cur_id: 'P0501' }, toolhead: { pos_z: 0.1499 } },
      }),
    );
    expect(eng.status?.detected_plate_id).toBe('P0501');
    expect(eng.status?.detected_plate_type).toBe('eng_plate');
    expect(eng.status?.toolhead_z_mm).toBe(149.9);
    expect(eng.status?.homing).toBe(true);
    expect(readingOf(eng).detected_plate_id).toBe('P0501');
    expect(readingOf(eng).detected_plate_type).toBe('eng_plate');
    expect(readingOf(eng).print_error).toBe(83_918_929);

    const unread = run(report({ ...base, device: { plate: { cur_id: '00000' } } }));
    expect(unread.status?.detected_plate_id).toBe('00000');
    expect(unread.status?.detected_plate_type).toBeNull();
    expect(readingOf(unread).detected_plate_id).toBe('00000');
    expect(readingOf(unread).detected_plate_type).toBeNull();
  });

  it('decodes speed_level, chamber_light and filament_changing from reports', () => {
    const status = decodeStatus({
      ...base,
      spd_lvl: 3,
      lights_report: [
        { node: 'chamber_light', mode: 'off' },
        { node: 'work_light', mode: 'flashing' },
      ],
      ams_status: 263,
    });
    expect(status.speed_level).toBe('sport');
    expect(status.chamber_light).toBe(false);
    expect(status.ams_status).toBe(263);
    expect(status.filament_changing).toBe(true);

    // spd_lvl 0 is transient and decodes to null; ams_status 768 is loaded/idle, not changing
    const idle = decodeStatus({
      ...base,
      spd_lvl: 0,
      lights_report: [{ node: 'chamber_light', mode: 'on' }],
      ams_status: 768,
    });
    expect(idle.speed_level).toBeNull();
    expect(idle.chamber_light).toBe(true);
    expect(idle.filament_changing).toBe(false);
  });
});

describe('the printer state over time', () => {
  const t = (s: number) => `2026-12-17T10:00:${String(s).padStart(2, '0')}.000Z`;

  it('is unreachable since the start of the bridge until it connects, and knows nothing', () => {
    const reading = readingOf(initialPrinterState('2026-12-17T09:00:00Z'));

    expect(PrinterReadingSchema.safeParse(reading).success).toBe(true);
    expect(reading).toMatchObject({
      state: 'unknown',
      connection: { reachable: false, since: '2026-12-17T09:00:00Z' },
    });
  });

  it('says since when it is reachable and since when not, and keeps the last values while not', () => {
    const state = run(
      { type: 'connected', at: t(1) },
      report(base, t(2)),
      { type: 'connected', at: t(3) },
      { type: 'disconnected', at: t(4) },
    );
    const reading = readingOf(state);

    expect(reading.connection).toEqual({ reachable: false, since: t(4), last_report_at: t(2) });
    expect(reading.state).toBe('unknown');
    expect(reading.temperatures.nozzle.current).toBe(220);
    expect(
      readingOf(run({ type: 'connected', at: t(1) }, { type: 'connected', at: t(3) })).connection.since,
    ).toBe(t(1));
  });

  it('knows when a print began only if it saw it begin', () => {
    const idle = { ...base, gcode_state: 'IDLE' };
    const print = { ...base, task_id: 'ID-1', gcode_state: 'PREPARE' };
    const seen = run(
      report(idle, t(1)),
      report(print, t(2)),
      report({ ...print, gcode_state: 'RUNNING' }, t(3)),
    );
    const ended = reducePrinterState(seen, report({ ...print, gcode_state: 'FINISH' }, t(4)));
    const next = reducePrinterState(
      ended,
      report({ ...print, task_id: 'ID-2', gcode_state: 'RUNNING' }, t(5)),
    );
    const joined = run(report({ ...print, gcode_state: 'RUNNING' }, t(1)));

    expect(readingOf(seen).job?.started_at).toBe(t(2));
    expect(readingOf(ended).job?.started_at).toBe(t(2));
    expect(readingOf(next).job?.started_at).toBe(t(5));
    expect(readingOf(joined).job?.started_at).toBeNull();
  });

  it('puts the firmware of printer and AMS units into the reading', () => {
    const state = run(report(base), {
      type: 'message',
      at: t(1),
      payload: {
        info: {
          command: 'get_version',
          module: [
            { name: 'ota', sw_ver: '01.03.00.00' },
            { name: 'n3f/0', sw_ver: '05.00.22.22' },
          ],
        },
      },
    });

    expect(readingOf(state).firmware.printer).toBe('01.03.00.00');
    expect(readingOf(state).ams[0]?.firmware).toBe('05.00.22.22');
  });
});

describe('HMS entries', () => {
  it('formats attr and code as the printer screen shows them', () => {
    expect(formatHmsCode(50_370_048, 196_609)).toBe('0300-9600-0003-0001');
    expect(formatHmsCode(0x07ff_2000, 0x0002_0002)).toBe('07FF-2000-0002-0002');
    expect(formatHmsCode(0, 0)).toBe('0000-0000-0000-0000');
    expect(formatHmsCode(0xffff_ffff, 0xffff_ffff)).toBe('FFFF-FFFF-FFFF-FFFF');
  });

  it('reads the severity from the upper half of the code', () => {
    expect([1, 2, 3, 4].map((level) => hmsSeverity(level * 0x1_0000 + 1))).toEqual([
      'fatal',
      'serious',
      'common',
      'info',
    ]);
    expect(hmsSeverity(0x0000_0001)).toBeNull();
    expect(hmsSeverity(0x0005_0001)).toBeNull();
  });

  it('decodes the list of a report, each code once, and leaves malformed entries (or attr or code 0) out', () => {
    const status = decodeStatus({
      ...base,
      hms: [
        { attr: 50_370_048, code: 196_609, ts_boot: 1, ts_unix: '20261217071931' },
        { attr: 50_370_048, code: 196_609 },
        { attr: 0x07ff_2000, code: 0x0002_0002 },
        { attr: '50370048', code: 196_609 },
        { attr: -1, code: 1 },
        { attr: 2 ** 32, code: 1 },
        { attr: 1.5, code: 1 },
        { code: 196_609 },
        { attr: 0, code: 196_609 },
        { attr: 50_370_048, code: 0 },
        { attr: 0, code: 0 },
        'not an entry',
      ],
    });

    expect(status.hms).toEqual([
      { code: '0300-9600-0003-0001', severity: 'common' },
      { code: '07FF-2000-0002-0002', severity: 'serious' },
    ]);
  });

  it('has none without a list, and none after the printer cleared it', () => {
    expect(decodeStatus(base).hms).toEqual([]);
    expect(decodeStatus({ ...base, hms: 'none' }).hms).toEqual([]);

    const state = run(report({ ...base, hms: [{ attr: 50_370_048, code: 196_609 }] }), report({ hms: [] }));

    expect(readingOf(state).hms).toEqual([]);
  });

  it('keeps the list of an earlier report when a partial report has none', () => {
    const state = run(
      report({ ...base, hms: [{ attr: 50_370_048, code: 196_609 }] }),
      report({ mc_percent: 41 }),
    );

    expect(readingOf(state).hms).toEqual([{ code: '0300-9600-0003-0001', severity: 'common' }]);
  });
});
