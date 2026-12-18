import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { createMqttPrinterConnection, type MqttPrinterConnection } from '../../src/adapters/printer/mqtt.ts';
import { silentLogger } from '../../src/lib/log.ts';
import {
  createPrinterControlService,
  createReadOnlyPrinterControl,
  REPORT_STALE_MS,
  type PlateView,
  type PrinterControlService,
} from '../../src/services/printer/control.ts';
import { createPrinterStateStore, type PrinterStateStore } from '../../src/services/printer/state.ts';
import { ACCESS_CODE, type FakePrinter, SERIAL, startFakePrinter } from './fake-printer.ts';
import { readRecording, recordingFile } from './recordings.ts';

// The extended control (AP-42) of the real control service, against a state store fed by hand, the in-process aedes
// fake printer, and replays of the P2S recordings. Never a real printer.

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
  /** Runs the waiting timer of that length. */
  const fire = (ms: number) => {
    const entry = pending.find((p) => p.ms === ms);
    if (!entry) throw new Error(`no timer of ${ms} ms waiting (${pending.map((p) => p.ms).join(', ')})`);
    pending.splice(pending.indexOf(entry), 1);
    entry.run();
  };
  return { timers, pending, fire };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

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
  ...patch,
});

/** An idle P2S as the recordings show it: nothing loaded, the airduct in heating, two filled slots. */
const IDLE = {
  command: 'push_status',
  gcode_state: 'IDLE',
  nozzle_temper: 25,
  nozzle_target_temper: 0,
  bed_temper: 24,
  bed_target_temper: 0,
  cooling_fan_speed: '0',
  big_fan1_speed: '0',
  big_fan2_speed: '0',
  ams_status: 0,
  device: {
    airduct: { modeCur: 1, modeList: [{ modeId: 0 }, { modeId: 1 }] },
    extruder: { info: [{ snow: 65535 }] },
  },
  ams: {
    tray_exist_bits: '3',
    tray_reading_bits: '0',
    tray_hall_out_bits: '0',
    tray_now: '255',
    ams: [
      {
        id: '0',
        tray: [tray(0), tray(1, { tray_type: 'PETG', nozzle_temp_min: '230', nozzle_temp_max: '260' })],
      },
    ],
  },
};

const T0 = Date.parse('2026-12-18T12:00:00.000Z');

/** The control on a store fed by hand; the clock moves with every report, so the last one is always fresh. */
function harness(initialPlate: PlateView = { state: 'clear', type: 'textured_plate' }) {
  const store = createPrinterStateStore({ kind: 'printer', startedAt: new Date(T0).toISOString() });
  const published: Record<string, Record<string, unknown>>[] = [];
  const clock = manualTimers();
  let nowMs = T0;
  let plate = initialPlate;
  let queueActive = false;
  let publishFails = false;
  const at = () => new Date(nowMs).toISOString();
  const control = createPrinterControlService({
    store,
    transport: {
      publish: async (payload) => {
        if (publishFails) throw Object.assign(new Error('offline'), { code: 'ECONNRESET' });
        published.push(payload as Record<string, Record<string, unknown>>);
      },
    },
    plate: () => plate,
    queueActive: () => queueActive,
    log: silentLogger,
    timers: clock.timers,
    now: () => at(),
    nowMs: () => nowMs,
  });
  store.handle({ type: 'connected', at: at() });
  const report = (patch: Record<string, unknown> = {}) => {
    nowMs += 1000;
    store.handle({ type: 'message', at: at(), payload: { print: { ...IDLE, ...patch } } });
  };
  report();
  /** The answer of the printer to the last published command. */
  const answer = (patch: Record<string, unknown>) => {
    const last = published.at(-1);
    const body = last?.print ?? last?.system ?? {};
    store.handle({
      type: 'message',
      at: at(),
      payload: { print: { command: body.command, sequence_id: body.sequence_id, ...patch } },
    });
  };
  return {
    store,
    control,
    published,
    clock,
    report,
    answer,
    setPlate: (next: PlateView) => {
      plate = next;
    },
    setQueueActive: (active: boolean) => {
      queueActive = active;
    },
    failPublish: () => {
      publishFails = true;
    },
    /** Moves the control's clock ahead of the reports. */
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

/** The settled outcome of a promise so far: `pending`, or its value or error. */
async function peek<T>(promise: Promise<T>) {
  let state: { status: 'pending' } | { status: 'ok'; value: T } | { status: 'error'; error: unknown } = {
    status: 'pending',
  };
  promise.then(
    (value) => {
      state = { status: 'ok', value };
    },
    (error: unknown) => {
      state = { status: 'error', error };
    },
  );
  await flush();
  return state;
}

describe('temperatures', () => {
  it('sends M104 and confirms only with a report of the new target', async () => {
    const h = harness();
    const pending = h.control.setTemperature('nozzle', 220);
    await flush();
    expect(h.published).toEqual([
      { print: { sequence_id: expect.any(String) as unknown, command: 'gcode_line', param: 'M104 S220\n' } },
    ]);
    // A success answer and a report without the target confirm nothing.
    h.answer({ result: 'SUCCESS', reason: 'SUCCESS' });
    h.report({ nozzle_temper: 30 });
    expect((await peek(pending)).status).toBe('pending');

    h.report({ nozzle_temper: 31, nozzle_target_temper: 220 });
    expect(await pending).toEqual({
      heater: 'nozzle',
      target: 220,
      confirmed_at: '2026-12-18T12:00:03.000Z',
    });
    expect(h.control.busy()).toBe(false);
  });

  it('times out (504) when no report shows the target', async () => {
    const h = harness();
    const pending = h.control.setTemperature('bed', 60);
    await flush();
    h.report({ bed_target_temper: 0 });
    h.clock.fire(10_000);
    await expect(pending).rejects.toMatchObject({ status: 504, code: 'timeout' });
    expect(h.control.busy()).toBe(false);
  });

  it('refuses during a print, during a queue job and above the limit, and sends nothing', async () => {
    const h = harness();
    await expect(h.control.setTemperature('bed', 111)).rejects.toMatchObject({ status: 400 });
    h.report({ gcode_state: 'RUNNING' });
    await expect(h.control.setTemperature('nozzle', 200)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('sets the temperatures itself') as unknown,
    });
    h.report({ gcode_state: 'FINISH' });
    h.setQueueActive(true);
    await expect(h.control.setTemperature('nozzle', 0)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('job of the queue') as unknown,
    });
    await flush();
    expect(h.published).toEqual([]);
  });

  it('refuses a printer that has gone quiet, and fails fast on FAIL, a lost connection or a failed publish', async () => {
    const h = harness();
    h.advance(REPORT_STALE_MS + 1);
    await expect(h.control.setTemperature('nozzle', 0)).rejects.toMatchObject({ status: 503 });
    h.report();

    const refused = h.control.setTemperature('nozzle', 0);
    await flush();
    h.answer({ result: 'FAIL', reason: 'ERROR STATE' });
    await expect(refused).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('refused') as unknown,
    });

    const dropped = h.control.setTemperature('nozzle', 0);
    await flush();
    h.store.handle({ type: 'disconnected', at: '2026-12-18T12:00:09.000Z' });
    await expect(dropped).rejects.toMatchObject({ status: 503, code: 'unavailable' });

    h.store.handle({ type: 'connected', at: '2026-12-18T12:00:10.000Z' });
    h.report();
    h.failPublish();
    await expect(h.control.setTemperature('nozzle', 0)).rejects.toMatchObject({ status: 503 });
    expect(h.control.busy()).toBe(false);
  });
});

describe('fans', () => {
  it('sends M106 and confirms when the reported step is within one of the speed, also during a print', async () => {
    const h = harness();
    h.report({ gcode_state: 'RUNNING' });
    const pending = h.control.setFan('aux', 50);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ command: 'gcode_line', param: 'M106 P2 S128\n' });
    // The fan speeds up: 5 is too far from 7.5.
    h.report({ gcode_state: 'RUNNING', big_fan1_speed: '5' });
    expect((await peek(pending)).status).toBe('pending');
    h.report({ gcode_state: 'RUNNING', big_fan1_speed: '7' });
    expect(await pending).toMatchObject({ fan: 'aux', percent: 50, reported_percent: 47 });
  });

  it('reads the part cooling fan from cooling_fan_speed and gives up after 15 s', async () => {
    const h = harness();
    const pending = h.control.setFan('part', 100);
    await flush();
    h.report({ big_fan1_speed: '15' });
    h.clock.fire(15_000);
    await expect(pending).rejects.toMatchObject({ status: 504 });
  });
});

describe('airduct', () => {
  it('sends set_airduct and confirms with the new modeCur', async () => {
    const h = harness();
    const pending = h.control.setAirduct('cooling');
    await flush();
    expect(h.published.at(-1)).toEqual({
      print: { sequence_id: expect.any(String) as unknown, command: 'set_airduct', modeId: 0, submode: -1 },
    });
    h.report();
    expect((await peek(pending)).status).toBe('pending');
    h.report({ device: { airduct: { modeCur: 0 } } });
    expect(await pending).toMatchObject({ mode: 'cooling' });
  });

  it('refuses a mode the printer does not list, and a printer without an airduct', async () => {
    const h = harness();
    h.report({ device: { airduct: { modeCur: 1, modeList: [{ modeId: 1 }] } } });
    await expect(h.control.setAirduct('cooling')).rejects.toMatchObject({ status: 409 });
    // A printer whose report names no airduct.
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-18T12:00:00.000Z' });
    const control = createPrinterControlService({
      store,
      transport: { publish: async () => undefined },
      plate: () => ({ state: 'clear', type: null }),
      queueActive: () => false,
      log: silentLogger,
      nowMs: () => Date.parse('2026-12-18T12:00:01.500Z'),
    });
    store.handle({ type: 'connected', at: '2026-12-18T12:00:00.000Z' });
    store.handle({
      type: 'message',
      at: '2026-12-18T12:00:01.000Z',
      payload: { print: { command: 'push_status', gcode_state: 'IDLE' } },
    });
    await expect(control.setAirduct('heating')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('no airduct') as unknown,
    });
  });
});

describe('commands no report confirms: G-code line, move, home', () => {
  it('sends the line as it is and answers sent, with the printer’s success or none', async () => {
    const h = harness();
    const withAnswer = h.control.sendGcodeLine('M400');
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ command: 'gcode_line', param: 'M400\n' });
    h.answer({ result: 'SUCCESS', reason: 'SUCCESS', return_code: '73' });
    expect(await withAnswer).toEqual({
      status: 'sent',
      command: 'gcode_line',
      sent_at: '2026-12-18T12:00:01.000Z',
      printer_reply: 'success',
    });

    const silent = h.control.sendGcodeLine('M17');
    await flush();
    // An answer to another sequence id (the printer's own lines) is not ours.
    h.store.handle({
      type: 'message',
      at: '2026-12-18T12:00:01.500Z',
      payload: { print: { command: 'gcode_line', sequence_id: '1185', result: 'SUCCESS' } },
    });
    expect(h.control.busy()).toBe(true);
    h.clock.fire(3_000);
    expect(await silent).toMatchObject({ status: 'sent', printer_reply: 'none' });
    expect(h.control.busy()).toBe(false);
  });

  it('refuses a FAIL answer and lines that are not exactly one line', async () => {
    const h = harness();
    const pending = h.control.sendGcodeLine('G28');
    await flush();
    h.answer({ result: 'FAIL', reason: 'ERROR STATE' });
    await expect(pending).rejects.toMatchObject({ status: 409 });
    await expect(h.control.sendGcodeLine('G28\nG1 Z200')).rejects.toMatchObject({ status: 400 });
    expect(h.published).toHaveLength(1);
  });

  it('moves and homes only over a clear plate and never during a print', async () => {
    const h = harness({ state: 'occupied', type: 'textured_plate' });
    await expect(h.control.moveAxis('z', 10)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('build plate is clear') as unknown,
    });
    await expect(h.control.home()).rejects.toMatchObject({ status: 409 });
    await expect(h.control.sendGcodeLine('M400')).rejects.toMatchObject({ status: 409 });

    h.setPlate({ state: 'clear', type: 'textured_plate' });
    h.report({ gcode_state: 'PAUSE' });
    await expect(h.control.moveAxis('x', 1)).rejects.toMatchObject({ status: 409 });
    h.report({ gcode_state: 'FAILED' });

    const move = h.control.moveAxis('z', 10);
    await flush();
    expect(h.published.at(-1)?.print?.param).toContain('G1 Z10.0 F600\n');
    h.clock.fire(3_000);
    expect(await move).toMatchObject({ status: 'sent', command: 'move' });
    const home = h.control.home();
    await flush();
    expect(h.published.at(-1)?.print?.param).toBe('G28\n');
    h.answer({ result: 'success' });
    expect(await home).toMatchObject({ status: 'sent', command: 'home', printer_reply: 'success' });
  });
});

describe('loading and unloading a slot', () => {
  it('confirms a load by the change running, ignores a plain FAIL, and stays busy until it is over', async () => {
    const h = harness();
    const pending = h.control.loadFilament({ amsId: 0, trayId: 1 });
    await flush();
    expect(h.published.at(-1)).toEqual({
      print: {
        sequence_id: expect.any(String) as unknown,
        command: 'ams_change_filament',
        ams_id: 0,
        slot_id: 1,
        target: 1,
        curr_temp: 245,
        tar_temp: 245,
      },
    });
    expect(h.control.busy()).toBe(true);
    // The screen's own load was answered `fail` and went on (recording `filament-change`).
    h.answer({ result: 'fail', errno: 0 });
    h.report({ ams: { tray_tar: '1' } });
    expect((await peek(pending)).status).toBe('pending');
    h.report({ ams_status: 261 });
    expect(await pending).toEqual({
      status: 'started',
      action: 'load',
      ams_id: 0,
      tray_id: 1,
      started_at: '2026-12-18T12:00:03.000Z',
    });

    // Meanwhile the control is busy: the queue runner waits, a second command is refused.
    expect(h.control.busy()).toBe(true);
    await expect(h.control.unloadFilament()).rejects.toMatchObject({ status: 409 });
    h.report({ ams_status: 263, device: { extruder: { info: [{ snow: 1 }] } } });
    expect(h.control.busy()).toBe(true);
    h.report({ ams_status: 768 });
    expect(h.control.busy()).toBe(false);
  });

  it('refuses a load with ERROR STATE, gives up after 15 s, and frees the lock either way', async () => {
    const h = harness();
    const refused = h.control.loadFilament({ amsId: 0, trayId: 0 });
    await flush();
    h.answer({ result: 'FAIL', reason: 'ERROR STATE' });
    await expect(refused).rejects.toMatchObject({ status: 409 });
    expect(h.control.busy()).toBe(false);

    const silent = h.control.loadFilament({ amsId: 0, trayId: 0 });
    await flush();
    h.clock.fire(15_000);
    await expect(silent).rejects.toMatchObject({ status: 504, code: 'timeout' });
    expect(h.control.busy()).toBe(false);
  });

  it('frees the lock when the change is never reported over (5 min) or the connection drops', async () => {
    const h = harness();
    const first = h.control.loadFilament({ amsId: 0, trayId: 0 });
    await flush();
    h.report({ ams_status: 261 });
    await first;
    h.clock.fire(300_000);
    expect(h.control.busy()).toBe(false);

    h.report({ ams_status: 0 });
    const second = h.control.loadFilament({ amsId: 0, trayId: 0 });
    await flush();
    h.report({ ams_status: 262 });
    await second;
    h.store.handle({ type: 'disconnected', at: '2026-12-18T12:01:00.000Z' });
    expect(h.control.busy()).toBe(false);
  });

  it('refuses a load while filament is loaded or a queue job is under way, and the external spool', async () => {
    const h = harness();
    await expect(h.control.loadFilament({ amsId: 255, trayId: 254 })).rejects.toMatchObject({ status: 400 });
    await expect(h.control.loadFilament({ amsId: 0, trayId: 3 })).rejects.toMatchObject({ status: 404 });
    h.setQueueActive(true);
    await expect(h.control.loadFilament({ amsId: 0, trayId: 0 })).rejects.toMatchObject({ status: 409 });
    h.setQueueActive(false);
    h.report({ device: { extruder: { info: [{ snow: 0 }] } } });
    await expect(h.control.loadFilament({ amsId: 0, trayId: 1 })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Unload it first') as unknown,
    });
    await flush();
    expect(h.published).toEqual([]);
  });

  it('unloads the loaded AMS slot and refuses the external spool', async () => {
    const h = harness();
    await expect(h.control.unloadFilament()).rejects.toMatchObject({ status: 409 });
    h.report({ device: { extruder: { info: [{ snow: 65280 }] } } });
    await expect(h.control.unloadFilament()).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('by hand') as unknown,
    });
    h.report({ device: { extruder: { info: [{ snow: 1 }] } } });
    const pending = h.control.unloadFilament();
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({
      command: 'ams_change_filament',
      ams_id: 0,
      slot_id: 255,
      target: 255,
      curr_temp: 245,
      tar_temp: 245,
    });
    h.report({ ams_status: 258 });
    expect(await pending).toMatchObject({ status: 'started', action: 'unload', ams_id: 0, tray_id: 1 });
    h.report({ ams_status: 0, device: { extruder: { info: [{ snow: 65535 }] } } });
    expect(h.control.busy()).toBe(false);
  });

  it('waits after a reconnect until a report of this connection carried the slots (slots-fresh rule)', async () => {
    const h = harness();
    // Slot 0 loaded before the outage.
    h.report({ device: { extruder: { info: [{ snow: 0 }] } } });
    h.store.handle({ type: 'disconnected', at: '2026-12-18T12:00:03.000Z' });
    h.store.handle({ type: 'connected', at: '2026-12-18T12:00:03.500Z' });
    // A fresh but partial first report: temperatures only, no AMS, no feed. The merged report still shows slot 0
    // loaded and slot 1 ready, both of before the outage.
    h.advance(2000);
    h.store.handle({
      type: 'message',
      at: '2026-12-18T12:00:04.000Z',
      payload: { print: { command: 'push_status', nozzle_temper: 26 } },
    });
    for (const attempt of [
      () => h.control.unloadFilament(),
      () => h.control.loadFilament({ amsId: 0, trayId: 1 }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        status: 503,
        code: 'unavailable',
        message: expect.stringContaining('does not know what is in the slots') as unknown,
      });
    }
    // The other commands decide on no slot value: the 10 s rule is enough for them.
    const fan = h.control.setFan('part', 0);
    await flush();
    h.report({ device: { extruder: { info: [{ snow: 0 }] } } });
    await fan;

    // That full report carried the slots: the unload of slot 0 goes out.
    const unload = h.control.unloadFilament();
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({
      command: 'ams_change_filament',
      ams_id: 0,
      slot_id: 255,
    });
    h.report({ ams_status: 258, device: { extruder: { info: [{ snow: 0 }] } } });
    expect(await unload).toMatchObject({ action: 'unload', tray_id: 0 });
    expect(h.published.filter((p) => p.print?.command === 'ams_change_filament')).toHaveLength(1);
  });

  it('holds the print start and the slot commands while a change runs', async () => {
    const h = harness();
    const load = h.control.loadFilament({ amsId: 0, trayId: 0 });
    await flush();
    h.report({ ams_status: 261 });
    await load;
    await expect(h.control.checkSlotFeed({ amsId: 0, trayId: 1 })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Another printer command') as unknown,
    });
    await expect(h.control.setTemperature('bed', 60)).rejects.toMatchObject({ status: 409 });
    // A fan is no move, no heat, no feed: still taken.
    const fan = h.control.setFan('part', 0);
    await flush();
    h.report({ ams_status: 262 });
    expect(await fan).toMatchObject({ fan: 'part' });
  });
});

describe('the read-only replay', () => {
  it('refuses every extended command', async () => {
    const control: PrinterControlService = createReadOnlyPrinterControl(silentLogger);
    for (const attempt of [
      () => control.setTemperature('nozzle', 0),
      () => control.setFan('part', 0),
      () => control.setAirduct('cooling'),
      () => control.moveAxis('x', 1),
      () => control.home(),
      () => control.sendGcodeLine('M400'),
      () => control.loadFilament({ amsId: 0, trayId: 0 }),
      () => control.unloadFilament(),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ status: 503 });
    }
  });
});

describe('over MQTT (aedes fake printer)', () => {
  let fake: FakePrinter | null = null;
  let conn: MqttPrinterConnection | null = null;
  afterEach(async () => {
    await conn?.stop();
    await fake?.close();
    conn = null;
    fake = null;
  });

  it('publishes compact JSON on the request topic and confirms from the report topic', async () => {
    fake = await startFakePrinter();
    const store: PrinterStateStore = createPrinterStateStore({
      kind: 'printer',
      startedAt: '2026-12-18T12:00:00Z',
    });
    conn = createMqttPrinterConnection({
      printer: { host: '127.0.0.1', serial: SERIAL, accessCode: ACCESS_CODE },
      log: silentLogger,
      onEvent: store.handle,
      port: fake.port,
    });
    conn.start();
    const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 15 });
    await waitFor(() => expect(store.current().firmware.printer).not.toBeNull());
    fake.report({ print: IDLE });
    await waitFor(() => expect(store.current().temperatures.bed.target).toBe(0));
    const control = createPrinterControlService({
      store,
      transport: conn,
      plate: () => ({ state: 'clear', type: null }),
      queueActive: () => false,
      log: silentLogger,
    });

    const pending = control.setTemperature('bed', 55);
    await waitFor(() => expect(fake?.requests).toHaveLength(3));
    expect(fake.requests[2]).toEqual({
      print: { sequence_id: expect.any(String) as unknown, command: 'gcode_line', param: 'M140 S55\n' },
    });
    fake.report({ print: { ...IDLE, bed_target_temper: 55 } });
    expect(await pending).toMatchObject({ heater: 'bed', target: 55 });
  });
});

/**
 * A replay of a recording into the control: the reports up to a time of day, then a command, then the rest. The
 * clock follows the reports, so the last one is always fresh; nothing is published anywhere but into a list.
 */
function replayInto(label: string) {
  const lines = readRecording(recordingFile(label)).filter((line) => line.topic.endsWith('/report'));
  const store = createPrinterStateStore({ kind: 'printer', startedAt: lines[0]?.t ?? null });
  store.handle({ type: 'connected', at: lines[0]?.t ?? '' });
  const clock = manualTimers();
  const published: Record<string, Record<string, unknown>>[] = [];
  let nowMs = Date.parse(lines[0]?.t ?? '');
  let next = 0;
  const control = createPrinterControlService({
    store,
    transport: { publish: async (payload) => void published.push(payload as never) },
    plate: () => ({ state: 'clear', type: 'textured_plate' }),
    queueActive: () => false,
    log: silentLogger,
    timers: clock.timers,
    nowMs: () => nowMs,
  });
  /** Feeds the reports before `time` (`hh:mm:ss.mmm`, UTC) – or all that are left. */
  const feed = (time = '99') => {
    while (next < lines.length && (lines[next]?.t.slice(11, 23) ?? '') < time) {
      const line = lines[next++]!;
      nowMs = Date.parse(line.t);
      store.handle({ type: 'message', at: line.t, payload: line.payload });
    }
  };
  return { control, published, feed, store };
}

describe('replays of the recordings', () => {
  it('filament-change: a load of slot 3 is confirmed when the AMS starts it and holds the lock to 768', async () => {
    const r = replayInto('filament-change');
    // Just before the screen sent its own load (23:28:53): slot 0 unloaded, the extruder empty, state FAILED.
    r.feed('23:28:53.000');
    const pending = r.control.loadFilament({ amsId: 0, trayId: 3 });
    await flush();
    expect(r.published[0]?.print).toMatchObject({ ams_id: 0, slot_id: 3, target: 3, tar_temp: 245 });
    r.feed('23:29:00.000');
    // The screen's own echo (answered `fail`, another sequence id) is not ours; the first report with 261 is.
    expect(await pending).toMatchObject({ action: 'load', started_at: '2026-12-16T23:28:55.864Z' });
    r.feed('23:31:28.000');
    expect(r.control.busy()).toBe(true);
    r.feed();
    expect(r.control.busy()).toBe(false);
    expect(r.store.current().ams[0]?.trays[3]?.in_use).toBe(true);
  });

  it('filament-change: an unload of slot 0 at 255 °C, the heat the screen used, running at 258 and over at 0', async () => {
    const r = replayInto('filament-change');
    r.feed('23:26:29.000');
    const pending = r.control.unloadFilament();
    await flush();
    // Slot 0 holds 240–270 °C: the middle is the 255 °C the printer heated to for the screen's unload.
    expect(r.published[0]?.print).toMatchObject({ ams_id: 0, slot_id: 255, target: 255, curr_temp: 255 });
    r.feed('23:26:31.000');
    expect(await pending).toMatchObject({
      action: 'unload',
      ams_id: 0,
      tray_id: 0,
      started_at: '2026-12-16T23:26:30.557Z',
    });
    r.feed('23:27:34.000');
    expect(r.control.busy()).toBe(true);
    r.feed('23:27:35.000');
    expect(r.control.busy()).toBe(false);
  });

  it('pause-resume-stop: after the stop the bed off (0) is confirmed when the printer reports it', async () => {
    const r = replayInto('pause-resume-stop');
    // FAILED since 23:22:33 with the heaters still on; they went off at 23:22:48.
    r.feed('23:22:34.000');
    const pending = r.control.setTemperature('bed', 0);
    await flush();
    r.feed();
    expect(await pending).toEqual({ heater: 'bed', target: 0, confirmed_at: '2026-12-16T23:22:48.758Z' });
  });

  it('print-ams: the part cooling fan at full speed is confirmed when its report reaches 14 of 15', async () => {
    const r = replayInto('print-ams');
    r.feed('22:31:20.000');
    const pending = r.control.setFan('part', 100);
    await flush();
    r.feed('22:31:25.500');
    // 1, 3, 8, 13 are not full speed yet.
    expect((await peek(pending)).status).toBe('pending');
    r.feed();
    expect(await pending).toMatchObject({ reported_percent: 100, confirmed_at: '2026-12-16T22:31:26.082Z' });
  });
});
