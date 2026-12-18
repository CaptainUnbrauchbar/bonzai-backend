import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { createMqttPrinterConnection, type MqttPrinterConnection } from '../../src/adapters/printer/mqtt.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import {
  createPrinterControlService,
  createReadOnlyPrinterControl,
  REPORT_STALE_MS,
  type PlateView,
  type PrinterControlService,
} from '../../src/services/printer/control.ts';
import type { HeatHoldStore, StoredHeatHold } from '../../src/services/printer/extended-control.ts';
import { createPrinterStateStore, type PrinterStateStore } from '../../src/services/printer/state.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { capturingLogger } from '../helpers.ts';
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
function harness(
  initialPlate: PlateView = { state: 'clear', type: 'textured_plate' },
  log: Logger = silentLogger,
  heatHolds?: HeatHoldStore,
) {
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
    log,
    timers: clock.timers,
    now: () => at(),
    nowMs: () => nowMs,
    ...(heatHolds ? { heatHolds } : {}),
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

type Harness = ReturnType<typeof harness>;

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

const HOLD = 30 * 60_000;

describe('temperatures', () => {
  it('sends M104, confirms only with a report of the new target, and names when the bridge switches it off', async () => {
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
      reported_target: 220,
      confirmed_at: '2026-12-18T12:00:03.000Z',
      off_at: '2026-12-18T12:30:03.000Z',
    });
    expect(h.control.busy()).toBe(false);
  });

  it('answers what happened when the printer sets another target than the one sent', async () => {
    const h = harness();
    const pending = h.control.setTemperature('nozzle', 300);
    await flush();
    h.report({ nozzle_target_temper: 290 });
    expect(await pending).toMatchObject({ target: 300, reported_target: 290 });
  });

  it('heats only over a plate confirmed clear; switching off is always possible', async () => {
    const h = harness({ state: 'occupied', type: 'textured_plate' });
    await expect(h.control.setTemperature('bed', 60)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('confirm it clear first') as unknown,
    });
    h.setPlate({ state: 'unknown', type: null });
    await expect(h.control.setTemperature('nozzle', 200)).rejects.toMatchObject({ status: 409 });
    expect(h.published).toEqual([]);
    const off = h.control.setTemperature('nozzle', 0);
    await flush();
    h.report();
    expect(await off).toMatchObject({ target: 0, reported_target: 0, off_at: null });
  });

  it('times out (504) with a text that says the command went out and what the printer reports', async () => {
    const h = harness();
    const pending = h.control.setTemperature('bed', 60);
    await flush();
    h.report({ bed_target_temper: 0 });
    h.clock.fire(10_000);
    const error = await pending.catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 504, code: 'timeout' });
    const text = (error as AppError).text(API_MESSAGES.en);
    expect(text).toContain('went to the printer');
    expect(text).toContain('reports 0 °C');
    expect((error as AppError).text(API_MESSAGES.de)).toContain('ging an den Drucker');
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
    await expect(h.control.setTemperature('nozzle', 0)).rejects.toMatchObject({ status: 409 });
    h.report({ gcode_state: 'FINISH' });
    h.setQueueActive(true);
    await expect(h.control.setTemperature('nozzle', 200)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('job of the queue') as unknown,
    });
    await flush();
    expect(h.published).toEqual([]);
  });

  it('switches off outside a print whatever else goes on: a queue job, another command, a filament change', async () => {
    const h = harness({ state: 'occupied', type: 'textured_plate' });
    h.setQueueActive(true);
    h.report({ ams_status: 261, nozzle_target_temper: 255 });
    const other = h.control.setFan('part', 50);
    const off = h.control.setTemperature('nozzle', 0);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ param: 'M104 S0\n' });
    h.report({ ams_status: 261, nozzle_target_temper: 0, cooling_fan_speed: '8' });
    expect(await off).toMatchObject({ target: 0, reported_target: 0, off_at: null });
    await other;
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

  it('logs what it set, never more', async () => {
    const { log, lines } = capturingLogger();
    const h = harness(undefined, log);
    const pending = h.control.setTemperature('bed', 60);
    await flush();
    h.report({ bed_target_temper: 60 });
    await pending;
    expect(lines).toContainEqual(
      expect.objectContaining({ msg: 'Setting a heater target', heater: 'bed', target: 60 }),
    );
  });
});

/** A file of heater holds in memory: what was saved last, and what a restart loads. */
function memoryHolds(initial: StoredHeatHold[] = []) {
  let saved: StoredHeatHold[] = initial;
  const store: HeatHoldStore = {
    load: () => saved,
    save: (holds) => {
      saved = [...holds];
    },
  };
  return { store, saved: () => saved };
}

describe('the time limit of a target the bridge set', () => {
  /** A harness with the nozzle at 220, set and confirmed by the bridge. */
  async function heated(holds?: HeatHoldStore) {
    const h = harness(undefined, silentLogger, holds);
    const pending = h.control.setTemperature('nozzle', 220);
    await flush();
    h.report({ nozzle_target_temper: 220 });
    await pending;
    h.published.length = 0;
    return h;
  }

  it('sets it back to 0 after 30 minutes and confirms that by a report', async () => {
    const h = await heated();
    h.report({ nozzle_target_temper: 220 });
    h.clock.fire(HOLD);
    await flush();
    expect(h.published).toEqual([
      { print: { sequence_id: expect.any(String) as unknown, command: 'gcode_line', param: 'M104 S0\n' } },
    ]);
    expect(h.control.busy()).toBe(true);
    h.report({ nozzle_target_temper: 0 });
    await flush();
    expect(h.control.busy()).toBe(false);
    expect(h.clock.pending).toEqual([]);
  });

  it('lets go only for a print that runs or a target that is no longer the bridge’s', async () => {
    for (const situation of [
      (h: Harness) => h.report({ gcode_state: 'RUNNING', nozzle_target_temper: 220 }),
      // The printer sets the nozzle itself during a filament change, and 0 at its end.
      (h: Harness) => h.report({ ams_status: 261, nozzle_target_temper: 255 }),
      // A target set at the screen, or a print that began and ended meanwhile.
      (h: Harness) => h.report({ nozzle_target_temper: 200 }),
      (h: Harness) => h.report({ nozzle_target_temper: 0 }),
    ]) {
      const h = await heated();
      situation(h);
      h.clock.fire(HOLD);
      await flush();
      expect(h.published).toEqual([]);
      expect(h.clock.pending).toEqual([]);
    }
  });

  it('tries again in a minute, never lets go, for a queue job not printing yet', async () => {
    const h = await heated();
    h.report({ nozzle_target_temper: 220 });
    h.setQueueActive(true);
    h.clock.fire(HOLD);
    await flush();
    expect(h.published).toEqual([]);
    expect(h.clock.pending.map((p) => p.ms)).toEqual([60_000]);
    // The start failed: the job is back on hold, the heater still on.
    h.setQueueActive(false);
    h.report({ nozzle_target_temper: 220 });
    h.clock.fire(60_000);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ param: 'M104 S0\n' });
  });

  it('tries again in a minute for the bed during a filament change', async () => {
    const h = harness();
    const pending = h.control.setTemperature('bed', 100);
    await flush();
    h.report({ bed_target_temper: 100 });
    await pending;
    h.report({ ams_status: 261, bed_target_temper: 100 });
    h.clock.fire(HOLD);
    await flush();
    expect(h.published.filter((p) => p.print?.param === 'M140 S0\n')).toEqual([]);
    expect(h.clock.pending.map((p) => p.ms)).toEqual([60_000]);
    h.report({ ams_status: 768, bed_target_temper: 100 });
    h.clock.fire(60_000);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ param: 'M140 S0\n' });
  });

  it('tries again every minute while the printer is not reachable', async () => {
    const h = await heated();
    h.advance(REPORT_STALE_MS + 1);
    h.clock.fire(HOLD);
    await flush();
    expect(h.published).toEqual([]);
    h.report({ nozzle_target_temper: 220 });
    h.clock.fire(60_000);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ param: 'M104 S0\n' });
  });

  it('switches off any target after a command no report confirmed: it may have taken late', async () => {
    const h = harness();
    const pending = h.control.setTemperature('bed', 60);
    await flush();
    h.clock.fire(10_000);
    await expect(pending).rejects.toMatchObject({ status: 504 });
    // The printer took it after all.
    h.report({ bed_target_temper: 60 });
    h.clock.fire(HOLD);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ param: 'M140 S0\n' });
  });

  it('ends with an off from the admin, and is replaced by a new target', async () => {
    const h = await heated();
    const off = h.control.setTemperature('nozzle', 0);
    await flush();
    h.report({ nozzle_target_temper: 0 });
    await off;
    expect(h.clock.pending).toEqual([]);

    const first = h.control.setTemperature('bed', 50);
    await flush();
    h.report({ bed_target_temper: 50 });
    await first;
    const second = h.control.setTemperature('bed', 60);
    await flush();
    h.report({ bed_target_temper: 60 });
    expect(await second).toMatchObject({ off_at: '2026-12-18T12:30:05.000Z' });
    expect(h.clock.pending.map((p) => p.ms)).toEqual([HOLD]);
  });

  it('never touches a target the bridge did not set', async () => {
    const h = harness();
    // The printer reports a heater on, set at the screen.
    h.report({ nozzle_target_temper: 220, bed_target_temper: 60 });
    expect(h.clock.pending).toEqual([]);
    expect(h.published).toEqual([]);
  });

  it('keeps every hold in the file while it lasts', async () => {
    const file = memoryHolds();
    const h = await heated(file.store);
    expect(file.saved()).toEqual([{ heater: 'nozzle', expected: 220, off_at: '2026-12-18T12:30:02.000Z' }]);
    h.report({ nozzle_target_temper: 220 });
    h.clock.fire(HOLD);
    await flush();
    h.report({ nozzle_target_temper: 0 });
    await flush();
    expect(file.saved()).toEqual([]);
  });

  it('arms a hold of the file again after a restart, for the time it has left', async () => {
    const file = memoryHolds([{ heater: 'bed', expected: 60, off_at: '2026-12-18T12:20:00.000Z' }]);
    const h = harness(undefined, silentLogger, file.store);
    h.report({ bed_target_temper: 60 });
    await flush();
    expect(h.published).toEqual([]);
    expect(h.clock.pending.map((p) => p.ms)).toEqual([20 * 60_000]);
    h.clock.fire(20 * 60_000);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ param: 'M140 S0\n' });
  });

  it('never arms a restored hold for longer than the limit from now', async () => {
    // A clock that jumped back, or a file written by hand: five hours ahead.
    const file = memoryHolds([{ heater: 'bed', expected: 60, off_at: '2026-12-18T17:00:00.000Z' }]);
    const h = harness(undefined, silentLogger, file.store);
    expect(h.clock.pending.map((p) => p.ms)).toEqual([HOLD]);
  });

  it('switches a past hold off as soon as the printer is in sight after a restart', async () => {
    const file = memoryHolds([{ heater: 'nozzle', expected: null, off_at: '2026-12-18T11:50:00.000Z' }]);
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-18T12:00:00.000Z' });
    const published: Record<string, Record<string, unknown>>[] = [];
    let nowMs = T0;
    createPrinterControlService({
      store,
      transport: { publish: async (payload) => void published.push(payload as never) },
      plate: () => ({ state: 'clear', type: null }),
      queueActive: () => false,
      log: silentLogger,
      timers: manualTimers().timers,
      nowMs: () => nowMs,
      heatHolds: file.store,
    });
    store.handle({ type: 'connected', at: '2026-12-18T12:00:00.000Z' });
    nowMs += 1000;
    store.handle({
      type: 'message',
      at: '2026-12-18T12:00:01.000Z',
      payload: { print: { ...IDLE, nozzle_target_temper: 220 } },
    });
    await flush();
    expect(published.at(-1)?.print).toMatchObject({ param: 'M104 S0\n' });
  });

  it('switches the held heaters off at a graceful stop, and keeps in the file what it could not', async () => {
    const file = memoryHolds();
    const h = await heated(file.store);
    h.report({ nozzle_target_temper: 220 });
    const release = h.control.releaseHeat();
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ param: 'M104 S0\n' });
    h.report({ nozzle_target_temper: 0 });
    await release;
    expect(file.saved()).toEqual([]);
    expect(h.clock.pending).toEqual([]);

    // The printer away at the stop: the hold stays in the file for the next start.
    const away = memoryHolds();
    const g = await heated(away.store);
    g.advance(REPORT_STALE_MS + 1);
    await g.control.releaseHeat();
    expect(g.published).toEqual([]);
    expect(away.saved()).toHaveLength(1);
    expect(g.clock.pending).toEqual([]);
  });
});

describe('only this connection’s values: after a reconnect nothing goes out before a report carried them', () => {
  it('refuses every command until a report of the new connection carried what its rule reads', async () => {
    const h = harness();
    h.store.handle({ type: 'disconnected', at: '2026-12-18T12:00:02.000Z' });
    h.store.handle({ type: 'connected', at: '2026-12-18T12:00:02.500Z' });
    // A fresh but partial first report: temperatures only. The merged report still says IDLE, from before.
    h.advance(1000);
    h.store.handle({
      type: 'message',
      at: '2026-12-18T12:00:03.000Z',
      payload: { print: { command: 'push_status', nozzle_temper: 26 } },
    });
    for (const attempt of [
      () => h.control.setTemperature('nozzle', 0),
      () => h.control.setFan('part', 0),
      () => h.control.setAirduct('heating'),
      () => h.control.sendGcodeLine('M400', true),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining('has not reported its state since the connection') as unknown,
      });
    }
    // The state alone: enough to switch a heater off, not to heat (the filament change), not for the fan or the
    // air duct (their values come with `device.airduct`).
    h.advance(1000);
    h.store.handle({
      type: 'message',
      at: '2026-12-18T12:00:04.000Z',
      payload: { print: { command: 'push_status', gcode_state: 'IDLE' } },
    });
    await expect(h.control.setTemperature('nozzle', 60)).rejects.toMatchObject({ status: 503 });
    await expect(h.control.setFan('part', 0)).rejects.toMatchObject({ status: 503 });
    await expect(h.control.setAirduct('heating')).rejects.toMatchObject({ status: 503 });
    const off = h.control.setTemperature('nozzle', 0);
    await flush();
    h.report();
    await off;
    // That full report carried everything.
    const fan = h.control.setFan('part', 0);
    await flush();
    h.report();
    await fan;
    expect(h.published).toHaveLength(2);
  });
});

describe('the part cooling fan', () => {
  const parts = (state: number, tar_state: number) => ({
    device: {
      ...IDLE.device,
      airduct: {
        ...IDLE.device.airduct,
        parts: [
          { func: 0, id: 16, state, tar_state },
          { func: 8, id: 32, state: 0, tar_state: 0 },
        ],
      },
    },
  });

  it('sends M106 P1 and confirms by the printer’s target for the fan, answering the speed it measured', async () => {
    const h = harness();
    h.report({ gcode_state: 'RUNNING' });
    const pending = h.control.setFan('part', 50);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ command: 'gcode_line', param: 'M106 P1 S128\n' });
    // The fan passing 50 % on the way elsewhere proves nothing.
    h.report({ gcode_state: 'RUNNING', ...parts(50, 100) });
    expect((await peek(pending)).status).toBe('pending');
    h.report({ gcode_state: 'RUNNING', ...parts(20, 50) });
    expect(await pending).toMatchObject({ fan: 'part', percent: 50, reported_percent: 20 });
  });

  it('without the parts entry confirms by exactly the step the request maps to', async () => {
    const h = harness();
    const pending = h.control.setFan('part', 50);
    await flush();
    // 50 % is S128, step 8: step 7 is one off and proves nothing.
    h.report({ cooling_fan_speed: '7' });
    expect((await peek(pending)).status).toBe('pending');
    h.report({ cooling_fan_speed: '8' });
    expect(await pending).toMatchObject({ reported_percent: 53 });
  });

  it('gives up after 15 s and refuses another fan', async () => {
    const h = harness();
    const pending = h.control.setFan('part', 100);
    await flush();
    h.report({ cooling_fan_speed: '14' });
    h.clock.fire(15_000);
    await expect(pending).rejects.toMatchObject({ status: 504 });
    await expect(h.control.setFan('aux' as never, 50)).rejects.toMatchObject({ status: 400 });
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
    expect(await pending).toMatchObject({ mode: 'cooling', mode_id: 0 });
  });

  it('refuses a mode the printer does not list, and a printer without an airduct', async () => {
    const h = harness();
    h.report({ device: { airduct: { modeCur: 1, modeList: [{ modeId: 1 }] } } });
    await expect(h.control.setAirduct('cooling')).rejects.toMatchObject({ status: 409 });
    // A printer whose report names an airduct without a mode.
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
      payload: { print: { command: 'push_status', gcode_state: 'IDLE', device: { airduct: {} } } },
    });
    await expect(control.setAirduct('heating')).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('no air duct') as unknown,
    });
  });
});

describe('a free G-code line', () => {
  it('sends the line as it is and answers sent, with the printer’s success or none', async () => {
    const h = harness();
    const withAnswer = h.control.sendGcodeLine('M400', true);
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({ command: 'gcode_line', param: 'M400\n' });
    h.answer({ result: 'SUCCESS', reason: 'SUCCESS', return_code: '73' });
    expect(await withAnswer).toEqual({
      status: 'sent',
      command: 'gcode_line',
      sent_at: '2026-12-18T12:00:01.000Z',
      printer_reply: 'success',
    });

    const silent = h.control.sendGcodeLine('M17', true);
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

  it('goes out only with the confirmation, enforced by the service itself', async () => {
    const h = harness();
    await expect(h.control.sendGcodeLine('M400', false)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('confirm: true') as unknown,
    });
    await expect(h.control.sendGcodeLine('M400', undefined as never)).rejects.toMatchObject({ status: 400 });
    expect(h.published).toEqual([]);
  });

  it('refuses a FAIL answer, lines that are not exactly one line, and an unclear plate or a print', async () => {
    const h = harness();
    const pending = h.control.sendGcodeLine('M400', true);
    await flush();
    h.answer({ result: 'FAIL', reason: 'ERROR STATE' });
    await expect(pending).rejects.toMatchObject({ status: 409 });
    await expect(h.control.sendGcodeLine('M400\nG28', true)).rejects.toMatchObject({ status: 400 });
    // Off the allowlist: refused before anything is sent.
    await expect(h.control.sendGcodeLine('G1 Z-20', true)).rejects.toMatchObject({ status: 400 });
    await expect(h.control.sendGcodeLine('M140 S110', true)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('POST /api/printer/temperature') as unknown,
    });
    h.setPlate({ state: 'occupied', type: 'textured_plate' });
    await expect(h.control.sendGcodeLine('M400', true)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('a G-code line can move') as unknown,
    });
    h.setPlate({ state: 'clear', type: 'textured_plate' });
    h.report({ gcode_state: 'PAUSE' });
    await expect(h.control.sendGcodeLine('M400', true)).rejects.toMatchObject({ status: 409 });
    expect(h.published).toHaveLength(1);
  });

  it('logs that a line went out and its length, never the line', async () => {
    const { log, lines } = capturingLogger();
    const h = harness(undefined, log);
    const pending = h.control.sendGcodeLine('M400 ; secret-word', true);
    await flush();
    h.answer({ result: 'SUCCESS' });
    await pending;
    expect(JSON.stringify(lines)).not.toContain('secret-word');
    expect(lines).toContainEqual(
      expect.objectContaining({ msg: 'Sending a G-code line of the admin', length: 18 }),
    );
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
    h.report({ ams: { ...IDLE.ams, tray_tar: '1' } });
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

  it('confirms only by a change that names our slot, not by any change', async () => {
    const h = harness();
    const pending = h.control.loadFilament({ amsId: 0, trayId: 1 });
    await flush();
    // A change towards slot 0 (started at the screen at the same moment) is not ours.
    h.report({ ams_status: 261, ams: { ...IDLE.ams, tray_tar: '0' } });
    expect((await peek(pending)).status).toBe('pending');
    h.report({ ams_status: 261, ams: { ...IDLE.ams, tray_tar: '1' } });
    expect(await pending).toMatchObject({ action: 'load', tray_id: 1 });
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
    h.report({ ams_status: 261, ams: { ...IDLE.ams, tray_tar: '0' } });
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

  it('refuses a load and an unload while the AMS reads another slot', async () => {
    const h = harness();
    const reading = {
      ...IDLE.ams,
      tray_reading_bits: '1',
      ams: [{ id: '0', tray: [tray(0, { state: 5 }), tray(1, { tray_type: 'PETG' })] }],
    };
    h.report({ ams: reading });
    await expect(h.control.loadFilament({ amsId: 0, trayId: 1 })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('reading or moving a slot') as unknown,
    });
    h.report({ ams: reading, device: { ...IDLE.device, extruder: { info: [{ snow: 1 }] } } });
    await expect(h.control.unloadFilament()).rejects.toMatchObject({ status: 409 });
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
    // A change away from another slot is not ours.
    h.report({ ams_status: 258, ams: { ...IDLE.ams, tray_now: '0', tray_tar: '255' } });
    expect((await peek(pending)).status).toBe('pending');
    h.report({ ams_status: 258, ams: { ...IDLE.ams, tray_now: '1', tray_tar: '255' } });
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
        message: expect.stringContaining('has not yet reported what is in the AMS') as unknown,
      });
    }
    // The other commands wait too: no report of this connection has carried the state yet.
    await expect(h.control.setFan('part', 0)).rejects.toMatchObject({ status: 503 });
    h.report({ device: { extruder: { info: [{ snow: 0 }] } } });

    // That full report carried the slots: the unload of slot 0 goes out.
    const unload = h.control.unloadFilament();
    await flush();
    expect(h.published.at(-1)?.print).toMatchObject({
      command: 'ams_change_filament',
      ams_id: 0,
      slot_id: 255,
    });
    h.report({
      ams_status: 258,
      ams: { ...IDLE.ams, tray_now: '0', tray_tar: '255' },
      device: { extruder: { info: [{ snow: 0 }] } },
    });
    expect(await unload).toMatchObject({ action: 'unload', tray_id: 0 });
    expect(h.published.filter((p) => p.print?.command === 'ams_change_filament')).toHaveLength(1);
  });

  it('holds the print start and the slot commands while a change runs', async () => {
    const h = harness();
    const load = h.control.loadFilament({ amsId: 0, trayId: 0 });
    await flush();
    h.report({ ams_status: 261, ams: { ...IDLE.ams, tray_tar: '0' } });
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
      () => control.sendGcodeLine('M400', true),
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
    // Built before the connection starts, as src/index.ts does: it counts what this connection's reports carry.
    const control = createPrinterControlService({
      store,
      transport: conn,
      plate: () => ({ state: 'clear', type: null }),
      queueActive: () => false,
      log: silentLogger,
    });
    conn.start();
    const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 15 });
    await waitFor(() => expect(store.current().firmware.printer).not.toBeNull());
    // The fake's own answer to pushall carries the state but no AMS status: wait for the full report.
    fake.report({ print: IDLE });
    await waitFor(() => expect(store.state().report.ams_status).toBe(0));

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
    expect(await pending).toEqual({
      heater: 'bed',
      target: 0,
      reported_target: 0,
      confirmed_at: '2026-12-16T23:22:48.758Z',
      off_at: null,
    });
  });

  it('print-ams: the part cooling fan at full speed is confirmed by its target, the fan still on its way', async () => {
    const r = replayInto('print-ams');
    r.feed('22:31:20.000');
    const pending = r.control.setFan('part', 100);
    await flush();
    r.feed('22:31:22.900');
    // Steps 1 and 3 with the target at 0: not ours.
    expect((await peek(pending)).status).toBe('pending');
    r.feed();
    const result = await pending;
    expect(result).toMatchObject({ percent: 100, reported_percent: 40 });
    expect(result.confirmed_at.slice(11, 19)).toBe('22:31:23');
  });
});
