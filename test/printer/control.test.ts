import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createMqttPrinterConnection, type MqttPrinterConnection } from '../../src/adapters/printer/mqtt.ts';
import { createPrinterSimulation, SIMULATION_TIMELINE as T } from '../../src/adapters/printer/simulation.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError } from '../../src/lib/errors.ts';
import { createLogger, silentLogger } from '../../src/lib/log.ts';
import {
  createPrinterControlService,
  createReadOnlyPrinterControl,
} from '../../src/services/printer/control.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import type { PlateState } from '../../src/services/queue/machine.ts';
import { createQueueService } from '../../src/services/queue/service.ts';
import type { StartPrintInput } from '../../src/shared/control.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { as, testApp } from '../helpers.ts';
import { ACCESS_CODE, type FakePrinter, SERIAL, startFakePrinter } from './fake-printer.ts';

// Integration tests for AP-24 against the in-process aedes fake printer on 127.0.0.1; never the real printer.

const VALID_MD5 = '6C196557369032C6C4DD846594A41BD5';

const sampleStart: StartPrintInput = {
  fileName: 'bonzai-7-cube.gcode.3mf',
  plate: 1,
  md5: VALID_MD5,
  taskId: 'task-7',
  mapping: { kind: 'ams', trays: [0] },
  bedType: 'textured_plate',
  bedLeveling: 'auto',
  flowCali: 'off',
  timelapse: false,
};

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

let fake: FakePrinter | null = null;
let conn: MqttPrinterConnection | null = null;

afterEach(async () => {
  await conn?.stop();
  await fake?.close();
  conn = null;
  fake = null;
});

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 15 });

async function connectHarness(initialPlate: PlateState = 'clear') {
  fake = await startFakePrinter();
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', write: (line) => lines.push(line) });
  const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
  const clock = manualTimers();
  let plateState: PlateState = initialPlate;

  conn = createMqttPrinterConnection({
    printer: { host: '127.0.0.1', serial: SERIAL, accessCode: ACCESS_CODE },
    log,
    onEvent: store.handle,
    port: fake.port,
  });
  conn.start();
  await waitFor(() => expect(store.current().state).toBe('idle'));

  const control = createPrinterControlService({
    store,
    transport: conn,
    plate: () => ({ state: plateState }),
    log,
    timers: clock.timers,
    commandTimeoutMs: 5000,
    startTimeoutMs: 15000,
  });

  return {
    fake,
    store,
    control,
    clock,
    lines,
    setPlate: (next: PlateState) => {
      plateState = next;
    },
  };
}

describe('PrinterControlService over MQTT (fake printer)', () => {
  it('starts a print with AMS mapping and confirms only when a report shows the print running', async () => {
    const { fake, control } = await connectHarness('clear');

    const pending = control.startPrint(sampleStart);
    await waitFor(() => expect(fake.requests.length).toBe(3));

    const sent = fake.requests[2] as { print: Record<string, unknown> };
    expect(sent.print).toMatchObject({
      command: 'project_file',
      param: 'Metadata/plate_1.gcode',
      url: 'ftp:///bonzai-7-cube.gcode.3mf',
      md5: VALID_MD5,
      task_id: 'task-7',
      use_ams: true,
      ams_mapping: [0],
      ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
    });

    // A report for an older task_id must not confirm our start.
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', task_id: 'other-task' } });
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(resolved).toBe(false);

    // Report with matching task_id confirms the print start.
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', task_id: 'task-7' } });
    const result = await pending;
    expect(result).toMatchObject({ state: 'printing', task_id: 'task-7' });
  });

  it('starts a print from the external spool with use_ams:false, [-1] and [{255, 0}]', async () => {
    const { fake, control } = await connectHarness('clear');

    const pending = control.startPrint({
      ...sampleStart,
      taskId: 'task-ext',
      mapping: { kind: 'external' },
    });
    await waitFor(() => expect(fake.requests.length).toBe(3));

    const sent = fake.requests[2] as { print: Record<string, unknown> };
    expect(sent.print).toMatchObject({
      command: 'project_file',
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    });

    fake.report({ print: { command: 'push_status', gcode_state: 'PREPARE', task_id: 'task-ext' } });
    expect(await pending).toMatchObject({ state: 'preparing', task_id: 'task-ext' });
  });

  it('refuses to start a print unless the plate is clear (and works with the real queue service)', async () => {
    const { fake, store, lines } = await connectHarness('unknown');
    const db = openDatabase(':memory:');
    migrate(db);
    const queue = createQueueService({ db, log: silentLogger });
    const control = createPrinterControlService({
      store,
      transport: conn!,
      plate: () => queue.plate(),
      log: createLogger({ level: 'debug', write: (l) => lines.push(l) }),
    });

    // After bridge startup, plate is `unknown`: startPrint MUST refuse without publishing anything.
    await expect(control.startPrint(sampleStart)).rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect(fake.requests.length).toBe(2);

    // Once the queue sees the idle printer and a person confirms the plate clear, startPrint proceeds.
    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    const pending = control.startPrint(sampleStart);
    await waitFor(() => expect(fake.requests.length).toBe(3));
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', task_id: 'task-7' } });
    expect(await pending).toMatchObject({ state: 'printing', task_id: 'task-7' });
    db.close();
  });

  it('refuses startPrint when printer is busy, USB stick is missing, or filament change is running', async () => {
    const { fake, store, control } = await connectHarness('clear');

    // Busy printing
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING' } });
    await waitFor(() => expect(store.current().state).toBe('printing'));
    await expect(control.startPrint(sampleStart)).rejects.toMatchObject({ status: 409, code: 'conflict' });

    // Idle but no USB stick
    fake.report({ print: { command: 'push_status', gcode_state: 'IDLE', sdcard: false } });
    await waitFor(() => expect(store.current().usb_stick).toBe(false));
    await expect(control.startPrint(sampleStart)).rejects.toMatchObject({ status: 409, code: 'conflict' });

    // USB stick back, but filament load purge running (ams_status 263, seen in spike B)
    fake.report({ print: { command: 'push_status', gcode_state: 'FAILED', sdcard: true, ams_status: 263 } });
    await waitFor(() => expect(store.state().status?.filament_changing).toBe(true));
    await expect(control.startPrint(sampleStart)).rejects.toMatchObject({ status: 409, code: 'conflict' });

    // Nothing was ever published beyond pushall + get_version.
    expect(fake.requests.length).toBe(2);
  });

  it('fails fast when the printer answers project_file with FAIL / ERROR STATE', async () => {
    const { fake, control } = await connectHarness('clear');

    const pending = control.startPrint(sampleStart);
    await waitFor(() => expect(fake.requests.length).toBe(3));
    const seq = (fake.requests[2] as { print: { sequence_id: string } }).print.sequence_id;

    fake.report({
      print: {
        command: 'project_file',
        sequence_id: seq,
        result: 'FAIL',
        reason: 'ERROR STATE',
        err_code: 84033549,
      },
    });

    await expect(pending).rejects.toMatchObject({ status: 409, code: 'conflict' });
  });

  it('confirms pause, resume, stop, speed and light only when reports reflect the new state', async () => {
    const { fake, store, control } = await connectHarness('clear');

    // Light works even while idle
    const lightOff = control.setLight(false);
    await waitFor(() => expect(fake.requests.length).toBe(3));
    expect(fake.requests[2]).toMatchObject({
      system: { command: 'ledctrl', led_node: 'chamber_light', led_mode: 'off' },
    });
    fake.report({
      print: {
        command: 'push_status',
        gcode_state: 'IDLE',
        lights_report: [{ node: 'chamber_light', mode: 'off' }],
      },
    });
    expect(await lightOff).toMatchObject({ chamber_light: false });

    // Pause, resume, stop and speed refuse while idle
    await expect(control.pause()).rejects.toMatchObject({ status: 409 });
    await expect(control.resume()).rejects.toMatchObject({ status: 409 });
    await expect(control.stop()).rejects.toMatchObject({ status: 409 });
    await expect(control.setSpeed('sport')).rejects.toMatchObject({ status: 409 });

    // Move printer to RUNNING
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', spd_lvl: 2 } });
    await waitFor(() => expect(store.current().state).toBe('printing'));

    // Speed -> sport (3)
    const speedPromise = control.setSpeed('sport');
    await waitFor(() => expect(fake.requests.length).toBe(4));
    expect(fake.requests[3]).toMatchObject({ print: { command: 'print_speed', param: '3' } });
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', spd_lvl: 3 } });
    expect(await speedPromise).toMatchObject({ speed_level: 'sport' });

    // Pause
    const pausePromise = control.pause();
    await waitFor(() => expect(fake.requests.length).toBe(5));
    expect(fake.requests[4]).toMatchObject({ print: { command: 'pause', param: '' } });
    fake.report({ print: { command: 'push_status', gcode_state: 'PAUSE' } });
    expect(await pausePromise).toMatchObject({ state: 'paused' });
    await expect(control.pause()).rejects.toMatchObject({ status: 409 });

    // Resume
    const resumePromise = control.resume();
    await waitFor(() => expect(fake.requests.length).toBe(6));
    expect(fake.requests[5]).toMatchObject({ print: { command: 'resume', param: '' } });
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING' } });
    expect(await resumePromise).toMatchObject({ state: 'printing' });

    // Stop
    const stopPromise = control.stop();
    await waitFor(() => expect(fake.requests.length).toBe(7));
    expect(fake.requests[6]).toMatchObject({ print: { command: 'stop', param: '' } });
    fake.report({ print: { command: 'push_status', gcode_state: 'FAILED', print_error: 50348044 } });
    expect(await stopPromise).toMatchObject({ state: 'failed' });
  });

  it('times out (504) if the printer replies SUCCESS but never reports the new state (invariant #8)', async () => {
    const { fake, control, clock, lines } = await connectHarness('clear');

    const pending = control.setLight(false);
    await waitFor(() => expect(fake.requests.length).toBe(3));
    const seq = (fake.requests[2] as { system: { sequence_id: string } }).system.sequence_id;

    // A SUCCESS reply alone is NOT enough; state report still says chamber_light is on.
    fake.report({ system: { command: 'ledctrl', sequence_id: seq, result: 'success' } });
    fake.report({
      print: {
        command: 'push_status',
        gcode_state: 'IDLE',
        lights_report: [{ node: 'chamber_light', mode: 'on' }],
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(clock.pending).toHaveLength(1);

    clock.fireNext();
    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(504);
    expect((err as AppError).code).toBe('timeout');

    // Never log host, serial or access code.
    const logText = lines.join('\n');
    for (const secret of ['127.0.0.1', SERIAL, ACCESS_CODE]) expect(logText).not.toContain(secret);
  });

  it('fails fast with 503 if the printer disconnects while waiting for confirmation', async () => {
    const { fake, control } = await connectHarness('clear');

    const pending = control.setLight(false);
    await waitFor(() => expect(fake.requests.length).toBe(3));

    fake.dropClients();
    await expect(pending).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  });
});

describe('HTTP printer control routes and access rules', () => {
  function appInPrintingState() {
    const start = Date.parse('2026-12-16T12:00:00Z');
    let now = start;
    const baseSource = createPrinterSimulation({ now: () => new Date(now) });
    let plateState: PlateState = 'unknown';
    const simulated = createSimulatedPrinterControl({
      source: baseSource,
      plate: () => ({ state: plateState }),
      log: silentLogger,
      now: () => '2026-12-16T12:02:00Z',
    });
    now = start + T.printing + 10_000;
    const printer = createPrinterService({
      source: simulated.source,
      plate: () => ({ state: plateState, since: '2026-12-16T12:00:00Z', type: null }),
      now: () => '2026-12-16T12:02:00Z',
    });
    const app = testApp({}, silentLogger, printer, { control: simulated.control });
    return {
      app,
      printer,
      control: simulated.control,
      setPlate: (next: PlateState) => {
        plateState = next;
      },
    };
  }

  it('enforces token kinds: panel can pause/resume/stop/light, only admin can change speed, slicer gets none', async () => {
    const { app } = appInPrintingState();

    // Slicer is refused on every control route
    for (const [path, body] of [
      ['/api/printer/pause', undefined],
      ['/api/printer/resume', undefined],
      ['/api/printer/stop', undefined],
      ['/api/printer/speed', JSON.stringify({ level: 'sport' })],
      ['/api/printer/light', JSON.stringify({ on: false })],
    ] as const) {
      const res = await app.request(path, {
        method: 'POST',
        headers: as('slicer', body ? { 'Content-Type': 'application/json' } : {}),
        body,
      });
      expect(res.status, path).toBe(403);
    }

    // Panel cannot change speed, but can toggle light and pause/resume/stop
    const panelSpeed = await app.request('/api/printer/speed', {
      method: 'POST',
      headers: as('panel', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ level: 'sport' }),
    });
    expect(panelSpeed.status).toBe(403);

    const panelLight = await app.request('/api/printer/light', {
      method: 'POST',
      headers: as('panel', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ on: false }),
    });
    expect(panelLight.status).toBe(200);
    expect(await panelLight.json()).toEqual({
      chamber_light: false,
      confirmed_at: '2026-12-16T12:02:00Z',
    });
  });

  it('runs pause, resume, speed, light and stop end-to-end and reflects changes in GET /api/printer', async () => {
    const { app } = appInPrintingState();

    const speed = await app.request('/api/printer/speed', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ level: 'silent' }),
    });
    expect(speed.status).toBe(200);
    expect(await speed.json()).toEqual({ speed_level: 'silent', confirmed_at: '2026-12-16T12:02:00Z' });

    const paused = await app.request('/api/printer/pause', { method: 'POST', headers: as('panel') });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toEqual({ state: 'paused', confirmed_at: '2026-12-16T12:02:00Z' });

    const snap = await (await app.request('/api/printer', { headers: as('panel') })).json();
    expect(snap).toMatchObject({ state: 'paused', speed_level: 'silent' });

    const resumed = await app.request('/api/printer/resume', { method: 'POST', headers: as('panel') });
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({ state: 'printing', confirmed_at: '2026-12-16T12:02:00Z' });

    const stopped = await app.request('/api/printer/stop', { method: 'POST', headers: as('admin') });
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({ state: 'failed', confirmed_at: '2026-12-16T12:02:00Z' });
  });

  it('enforces plate clearance on simulated startPrint and reflects started print in snapshot', async () => {
    const start = Date.parse('2026-12-16T12:00:00Z');
    const baseSource = createPrinterSimulation({ now: () => new Date(start) });
    let plateState: PlateState = 'unknown';
    const simulated = createSimulatedPrinterControl({
      source: baseSource,
      plate: () => ({ state: plateState }),
      log: silentLogger,
      now: () => '2026-12-16T12:00:00Z',
    });

    await expect(simulated.control.startPrint(sampleStart)).rejects.toMatchObject({ status: 409 });

    plateState = 'clear';
    const started = await simulated.control.startPrint(sampleStart);
    expect(started).toEqual({
      state: 'preparing',
      task_id: 'task-7',
      confirmed_at: '2026-12-16T12:00:00Z',
    });
    expect(simulated.source.current()).toMatchObject({
      state: 'preparing',
      job: { name: 'bonzai-7-cube', plate: 1 },
    });
  });

  it('returns localised German error responses for invalid input, read-only mode and timeouts', async () => {
    const { app } = appInPrintingState();

    const badSpeed = await app.request('/api/printer/speed', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json', 'Accept-Language': 'de' }),
      body: JSON.stringify({ level: 'turbo' }),
    });
    expect(badSpeed.status).toBe(400);
    expect(((await badSpeed.json()) as ErrorResponse).error.code).toBe('validation_error');

    const replayApp = testApp({}, silentLogger, undefined, {
      control: createReadOnlyPrinterControl(silentLogger),
    });
    const readOnly = await replayApp.request('/api/printer/light', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json', 'Accept-Language': 'de' }),
      body: JSON.stringify({ on: true }),
    });
    expect(readOnly.status).toBe(503);
    expect(await readOnly.json()).toEqual({
      error: {
        code: 'unavailable',
        message: 'Im Replay-Modus sind Steuerbefehle an den Drucker deaktiviert.',
      },
    });
  });

  it('returns 504 timeout over HTTP when the fake printer does not confirm in time', async () => {
    const { fake, store, control, clock } = await connectHarness('clear');
    const printer = createPrinterService({
      source: store,
      plate: () => ({ state: 'clear', since: '2026-12-17T10:00:00Z', type: null }),
    });
    const app = testApp({}, silentLogger, printer, { control });

    const responsePromise = app.request('/api/printer/light', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json', 'Accept-Language': 'de' }),
      body: JSON.stringify({ on: false }),
    });
    await waitFor(() => expect(fake.requests.length).toBe(3));
    clock.fireNext();

    const res = await responsePromise;
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({
      error: {
        code: 'timeout',
        message: 'Der Drucker hat das Umschalten der Kammerbeleuchtung nicht rechtzeitig bestätigt.',
      },
    });
  });

  it('documents the five control routes in OpenAPI and never exposes an unguarded print-start route', async () => {
    const doc = (await (await testApp().request('/api/openapi.json', { headers: as() })).json()) as {
      paths: Record<string, Record<string, { 'x-roles'?: string[] }>>;
    };

    expect(doc.paths['/api/printer/pause']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/resume']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/stop']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/speed']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/printer/light']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/start']).toBeUndefined();
  });
});
