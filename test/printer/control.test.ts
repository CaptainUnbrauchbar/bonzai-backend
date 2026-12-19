import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { remoteFileNameForJob } from '../../src/adapters/printer/ftps.ts';
import { createMqttPrinterConnection, type MqttPrinterConnection } from '../../src/adapters/printer/mqtt.ts';
import { createPrinterSimulation, SIMULATION_TIMELINE as T } from '../../src/adapters/printer/simulation.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError } from '../../src/lib/errors.ts';
import { createLogger, silentLogger } from '../../src/lib/log.ts';
import {
  createPrinterControlService,
  createReadOnlyPrinterControl,
  REPORT_STALE_MS,
  ReportsAwaitedError,
  startInputForJob,
  StartRefusedError,
  type PlateView,
  type StartPrintInput,
} from '../../src/services/printer/control.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import { createQueueService } from '../../src/services/queue/service.ts';
import { wirePrinterStoreToQueue } from '../../src/services/queue/wiring.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { as, testApp } from '../helpers.ts';
import { ACCESS_CODE, type FakePrinter, SERIAL, startFakePrinter } from './fake-printer.ts';

// Integration tests for AP-24 against the in-process aedes fake printer on 127.0.0.1; never the real printer.

const VALID_MD5 = '6C196557369032C6C4DD846594A41BD5';
const TASK_ID = '700000007';

/** The mapping the pre-flight builds for one white PLA in AMS 0 slot 0. */
const SLOT_0: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [0],
  ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
};

/** A start of one plate with one white PLA, sliced for the fake printer (`Fake P2S`, 0.4 mm, textured plate). */
const sampleStart: StartPrintInput = {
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
      { id: 1, type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'OFL99', used_grams: 12, used_meters: 4 },
    ],
  },
  releasedMapping: SLOT_0,
  bedLeveling: 'auto',
  flowCali: 'off',
  timelapse: false,
};

/** A full report of the fake printer, ready to print `sampleStart`: idle, stick, nozzle, white PLA in slot 0. */
function readyReport(patch: Record<string, unknown> = {}) {
  return {
    print: {
      command: 'push_status',
      gcode_state: 'IDLE',
      sdcard: true,
      nozzle_diameter: 0.4,
      ams: {
        tray_exist_bits: '1',
        ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF', state: 11 }] }],
      },
      ...patch,
    },
  };
}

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
/** What a test started beyond the fake printer and its connection; stopped after it. */
let cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  await conn?.stop();
  await fake?.close();
  conn = null;
  fake = null;
});

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 15 });
const settle = () => new Promise((r) => setTimeout(r, 40));
const projectFiles = (f: FakePrinter) =>
  f.requests.filter((r) => (r as { print?: { command?: string } }).print?.command === 'project_file');

async function connectHarness(initialPlate: PlateView = { state: 'clear', type: 'textured_plate' }) {
  fake = await startFakePrinter();
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', write: (line) => lines.push(line) });
  const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
  const clock = manualTimers();
  let plate: PlateView = initialPlate;
  let offsetMs = 0;

  conn = createMqttPrinterConnection({
    printer: { host: '127.0.0.1', serial: SERIAL, accessCode: ACCESS_CODE },
    log,
    onEvent: store.handle,
    port: fake.port,
  });
  conn.start();
  await waitFor(() => expect(store.current().firmware.printer).not.toBeNull());
  fake.report(readyReport());
  await waitFor(() => expect(store.current().ams).toHaveLength(1));

  const control = createPrinterControlService({
    store,
    transport: conn,
    plate: () => plate,
    log,
    timers: clock.timers,
    nowMs: () => Date.now() + offsetMs,
    commandTimeoutMs: 5000,
    startTimeoutMs: 15000,
  });

  return {
    fake,
    store,
    control,
    clock,
    lines,
    setPlate: (next: PlateView) => {
      plate = next;
    },
    /** Moves the control service's clock ahead of the reports. */
    advance: (ms: number) => {
      offsetMs += ms;
    },
  };
}

describe('print start over MQTT (fake printer)', () => {
  it('sends the pre-flight mapping and confirms only when a report shows the print under its task_id', async () => {
    const { fake, control } = await connectHarness();
    const sentBefore: number[] = [];

    const pending = control.startPrint(sampleStart, () => sentBefore.push(fake.requests.length));
    await waitFor(() => expect(projectFiles(fake)).toHaveLength(1));
    // The hook ran once, before anything went out.
    expect(sentBefore).toEqual([2]);

    expect(projectFiles(fake)[0]).toMatchObject({
      print: {
        command: 'project_file',
        param: 'Metadata/plate_1.gcode',
        url: 'ftp:///bonzai-7-cube.gcode.3mf',
        md5: VALID_MD5,
        task_id: TASK_ID,
        bed_type: 'textured_plate',
        use_ams: true,
        ams_mapping: [0],
        ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
      },
    });

    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    // Neither a print of another task nor one without a task_id confirms our start.
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', task_id: '123456789' } });
    await settle();
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', task_id: '0' } });
    await settle();
    expect(resolved).toBe(false);

    fake.report({ print: { command: 'push_status', gcode_state: 'PREPARE', task_id: TASK_ID } });
    expect(await pending).toMatchObject({ state: 'preparing', task_id: TASK_ID });
  });

  it('refuses while the pre-flight of phase start blocks, names the blockers, and sends nothing', async () => {
    const { fake, store, control, setPlate } = await connectHarness({
      state: 'unknown',
      type: 'textured_plate',
    });
    const hook = vi.fn();

    const unknownPlate = await control.startPrint(sampleStart, hook).catch((e: unknown) => e);
    expect(unknownPlate).toMatchObject({ status: 409, code: 'conflict' });
    expect((unknownPlate as AppError).toBody(API_MESSAGES.en)).toMatchObject({
      error: { details: [{ path: 'preflight.plate_not_confirmed' }] },
    });

    // Printing, no USB stick, the wrong plate on the bed, a plate type nobody set: each blocks.
    setPlate({ state: 'clear', type: 'textured_plate' });
    fake.report(readyReport({ gcode_state: 'RUNNING' }));
    await waitFor(() => expect(store.current().state).toBe('printing'));
    await expect(control.startPrint(sampleStart, hook)).rejects.toMatchObject({ status: 409 });
    fake.report(readyReport({ sdcard: false }));
    await waitFor(() => expect(store.current().usb_stick).toBe(false));
    await expect(control.startPrint(sampleStart, hook)).rejects.toMatchObject({ status: 409 });
    fake.report(readyReport());
    await waitFor(() => expect(store.current().usb_stick).toBe(true));
    setPlate({ state: 'clear', type: 'cool_plate' });
    await expect(control.startPrint(sampleStart, hook)).rejects.toMatchObject({ status: 409 });
    setPlate({ state: 'clear', type: null });
    await expect(control.startPrint(sampleStart, hook)).rejects.toMatchObject({ status: 409 });

    expect(hook).not.toHaveBeenCalled();
    expect(projectFiles(fake)).toHaveLength(0);
  });

  it('starts with a low-filament warning, but a blocked start keeps it and sends nothing (preflight-spool-remaining)', async () => {
    const { fake, control, setPlate } = await connectHarness({ state: 'occupied', type: 'textured_plate' });
    const hook = vi.fn();
    // The job takes 12 g from slot 0; the copy says 5 g are left there.
    const lowStart: StartPrintInput = {
      ...sampleStart,
      spools: [{ target: { kind: 'ams', unit: 0, slot: 0 }, remaining_grams: 5 }],
    };

    const refused = await control.startPrint(lowStart, hook).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(StartRefusedError);
    expect((refused as StartRefusedError).reason).toBe('preflight_blocked');
    expect((refused as StartRefusedError).preflight.warnings).toEqual([
      {
        code: 'low_filament',
        scope: 'job',
        target: { kind: 'ams', unit: 0, slot: 0 },
        required_grams: 12,
        remaining_grams: 5,
        estimated: false,
      },
    ]);
    expect(hook).not.toHaveBeenCalled();
    expect(projectFiles(fake)).toHaveLength(0);

    // A warning is no reason to refuse: with the plate clear the start goes out.
    setPlate({ state: 'clear', type: 'textured_plate' });
    const pending = control.startPrint(lowStart, hook);
    await waitFor(() => expect(projectFiles(fake)).toHaveLength(1));
    expect(hook).toHaveBeenCalledOnce();
    fake.report({ print: { command: 'push_status', gcode_state: 'PREPARE', task_id: TASK_ID } });
    await pending;
  });

  it('refuses when the filaments would come from another slot than at the release', async () => {
    const { fake, store, control } = await connectHarness();
    const hook = vi.fn();

    // Nothing released: no mapping to compare with.
    await expect(control.startPrint({ ...sampleStart, releasedMapping: null }, hook)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('other slots') as unknown,
    });

    // The white PLA moved from slot 0 to slot 1 after the release.
    fake.report(
      readyReport({
        ams: {
          tray_exist_bits: '2',
          ams: [
            {
              id: '0',
              tray: [
                { id: '0', state: 10 },
                { id: '1', tray_type: 'PLA', tray_color: 'FFFFFFFF', state: 11 },
              ],
            },
          ],
        },
      }),
    );
    await waitFor(() => expect(store.current().ams[0]?.trays[1]?.present).toBe(true));
    await expect(control.startPrint(sampleStart, hook)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('other slots') as unknown,
    });

    expect(hook).not.toHaveBeenCalled();
    expect(projectFiles(fake)).toHaveLength(0);
  });

  it('refuses during a filament change purge, which the pre-flight cannot see', async () => {
    const { fake, store, control } = await connectHarness();

    // ams_status 263: the load purge seen in spike B; the printer answers a start then with ERROR STATE.
    fake.report(readyReport({ gcode_state: 'FAILED', ams_status: 263 }));
    await waitFor(() => expect(store.state().status?.filament_changing).toBe(true));
    await expect(control.startPrint(sampleStart, () => undefined)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('filament change') as unknown,
    });
    expect(projectFiles(fake)).toHaveLength(0);
  });

  it('works with the real queue: refused until a person confirms the plate and sets its type', async () => {
    const { fake, store } = await connectHarness();
    const db = openDatabase(':memory:');
    migrate(db);
    const queue = createQueueService({ db, log: silentLogger });
    const control = createPrinterControlService({
      store,
      transport: conn!,
      plate: () => queue.plate(),
      log: silentLogger,
    });

    // After a start of the bridge the plate is `unknown`.
    await expect(control.startPrint(sampleStart, () => undefined)).rejects.toMatchObject({ status: 409 });

    queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
    queue.confirmPlate();
    await expect(control.startPrint(sampleStart, () => undefined)).rejects.toMatchObject({ status: 409 });
    queue.setPlateType('textured_plate');

    const pending = control.startPrint(sampleStart, () => undefined);
    await waitFor(() => expect(projectFiles(fake)).toHaveLength(1));
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', task_id: TASK_ID } });
    expect(await pending).toMatchObject({ state: 'printing', task_id: TASK_ID });
    db.close();
  });

  it('starts a released job of the queue, and the queue recognises the print by the task_id it sent', async () => {
    fake = await startFakePrinter();
    const db = openDatabase(':memory:');
    migrate(db);
    const queue = createQueueService({ db, log: silentLogger });
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
    // Its watch for a printer that has gone quiet ends with the test.
    const wiring = wirePrinterStoreToQueue(store, queue, { log: silentLogger });
    cleanups.push(() => wiring.stop());
    conn = createMqttPrinterConnection({
      printer: { host: '127.0.0.1', serial: SERIAL, accessCode: ACCESS_CODE },
      log: silentLogger,
      onEvent: wiring,
      port: fake.port,
    });
    conn.start();
    await waitFor(() => expect(store.current().firmware.printer).not.toBeNull());
    fake.report(readyReport());
    await waitFor(() => expect(store.current().ams).toHaveLength(1));
    const control = createPrinterControlService({
      store,
      transport: conn,
      plate: () => queue.plate(),
      log: silentLogger,
    });

    const added = queue.add({
      filename: 'cube (final).gcode.3mf',
      filePath: 'files/x.gcode.3mf',
      plate: 1,
      metadata: {
        md5: VALID_MD5,
        printerModel: 'Fake P2S',
        nozzleDiameter: 0.4,
        plateType: 'textured_plate',
        filaments: sampleStart.file.filaments.map((filament) => ({ ...filament })),
      },
    });
    queue.setPreflight(added.id, 'passed', SLOT_0);
    queue.release(added.id);
    queue.confirmPlate();
    queue.setPlateType('textured_plate');
    const begun = queue.beginStart();
    if (!('started' in begun)) throw new Error(`nothing started: ${begun.waiting.reason}`);
    const job = begun.started;

    // What the runner will do: the name the FTPS adapter gave the file on the stick, the job's own data.
    const remoteName = remoteFileNameForJob(job.id, job.filename);
    const pending = control.startPrint(startInputForJob(job, remoteName, TASK_ID), () =>
      queue.startSent(job.id, TASK_ID),
    );
    expect(queue.job(job.id).status).toBe('STARTING');
    expect(queue.plate().state).toBe('occupied');

    await waitFor(() => expect(projectFiles(fake!)).toHaveLength(1));
    expect(projectFiles(fake!)[0]).toMatchObject({
      print: { url: `ftp:///${remoteName}`, md5: VALID_MD5, task_id: TASK_ID, ams_mapping: [0] },
    });
    // The previous print's FINISH says nothing about this job; its own task_id does.
    fake.report(readyReport({ gcode_state: 'FINISH', task_id: '123456789' }));
    await settle();
    expect(queue.job(job.id).status).toBe('STARTING');
    fake.report(readyReport({ gcode_state: 'PREPARE', task_id: TASK_ID }));
    await pending;
    expect(queue.job(job.id)).toMatchObject({ status: 'PRINTING', printRef: TASK_ID });
    db.close();
  });

  it('sends nothing when the hook before the send throws', async () => {
    const { fake, control } = await connectHarness();

    await expect(
      control.startPrint(sampleStart, () => {
        throw new Error('the queue refused');
      }),
    ).rejects.toThrow('the queue refused');
    await settle();
    expect(projectFiles(fake)).toHaveLength(0);
  });

  it('refuses a second start while the first waits for its confirmation', async () => {
    const { fake, control } = await connectHarness();

    const first = control.startPrint(sampleStart, () => undefined);
    await expect(
      control.startPrint({ ...sampleStart, taskId: '700000008' }, () => undefined),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Another printer command') as unknown,
    });
    await waitFor(() => expect(projectFiles(fake)).toHaveLength(1));
    fake.report({ print: { command: 'push_status', gcode_state: 'PREPARE', task_id: TASK_ID } });
    await first;
    expect(projectFiles(fake)).toHaveLength(1);
  });

  it('fails fast when the printer answers project_file with FAIL / ERROR STATE', async () => {
    const { fake, control } = await connectHarness();

    const pending = control.startPrint(sampleStart, () => undefined);
    await waitFor(() => expect(projectFiles(fake)).toHaveLength(1));
    const seq = (projectFiles(fake)[0] as { print: { sequence_id: string } }).print.sequence_id;

    // A FAIL for another command or another sequence id is not ours.
    fake.report({
      print: { command: 'project_file', sequence_id: '1', result: 'FAIL', reason: 'ERROR STATE' },
    });
    fake.report({ print: { command: 'pause', sequence_id: seq, result: 'FAIL', reason: 'ERROR STATE' } });
    await settle();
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

  it('fails with 503 when the connection drops after the start went out', async () => {
    const { fake, control } = await connectHarness();
    const hook = vi.fn();

    const pending = control.startPrint(sampleStart, hook);
    await waitFor(() => expect(projectFiles(fake)).toHaveLength(1));
    fake.dropClients();
    await expect(pending).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    // The command went out: the caller's hook (the queue's startSent) ran, the plate is occupied.
    expect(hook).toHaveBeenCalledOnce();
  });
});

describe('a printer that has gone quiet takes no commands (half-open connection)', () => {
  it('refuses every command when the last report is older than the limit', async () => {
    const { fake, control, advance } = await connectHarness();

    advance(REPORT_STALE_MS + 1);
    for (const attempt of [
      () => control.startPrint(sampleStart, () => undefined),
      () => control.setLight(false),
      () => control.pause(),
      () => control.stop(),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining('no report') as unknown,
      });
    }
    expect(fake.requests).toHaveLength(2);

    // A fresh report makes it reachable again (the clock offset stays; the report is new).
    advance(-(REPORT_STALE_MS + 1));
    fake.report(readyReport({ lights_report: [{ node: 'chamber_light', mode: 'on' }] }));
    const light = control.setLight(true);
    await waitFor(() => expect(fake.requests).toHaveLength(3));
    fake.report(readyReport({ lights_report: [{ node: 'chamber_light', mode: 'on' }] }));
    expect(await light).toMatchObject({ chamber_light: true });
  });

  it('refuses after a reconnect until the printer has reported on the new connection', async () => {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
    const published: unknown[] = [];
    const control = createPrinterControlService({
      store,
      transport: { publish: async (payload) => void published.push(payload) },
      plate: () => ({ state: 'clear', type: 'textured_plate' }),
      log: silentLogger,
      nowMs: () => Date.parse('2026-12-17T10:00:04.000Z'),
    });

    store.handle({ type: 'connected', at: '2026-12-17T10:00:00.000Z' });
    // Connected, but no report yet.
    await expect(control.setLight(true)).rejects.toMatchObject({ status: 503 });
    store.handle({ type: 'message', at: '2026-12-17T10:00:01.000Z', payload: readyReport() });
    store.handle({ type: 'disconnected', at: '2026-12-17T10:00:02.000Z' });
    store.handle({ type: 'connected', at: '2026-12-17T10:00:03.000Z' });
    // The last report is 3 s old, but it came over the connection before: it does not count.
    await expect(control.setLight(true)).rejects.toMatchObject({ status: 503 });

    store.handle({ type: 'message', at: '2026-12-17T10:00:03.500Z', payload: readyReport() });
    // Reachable again: pause is refused for the printer's state now, not for the connection.
    await expect(control.pause()).rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect(published).toEqual([]);
  });
});

describe('fresh after a reconnect: commands wait for what they read from the new connection', () => {
  /** A control on a store fed by hand, its clock always just after the last report. */
  function directHarness() {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
    const published: { print?: { command?: string } }[] = [];
    let clockMs = Date.parse('2026-12-17T10:00:00.000Z');
    const control = createPrinterControlService({
      store,
      transport: {
        publish: async (payload) => void published.push(payload as { print?: { command?: string } }),
      },
      plate: () => ({ state: 'clear', type: 'textured_plate' }),
      log: silentLogger,
      nowMs: () => clockMs,
      commandTimeoutMs: 2000,
    });
    let second = 0;
    const at = () => {
      second += 1;
      clockMs = Date.parse('2026-12-17T10:00:00.000Z') + second * 1000;
      return new Date(clockMs).toISOString();
    };
    return {
      store,
      control,
      commands: () => published.map((payload) => payload.print?.command),
      report: (print: Record<string, unknown>) =>
        store.handle({ type: 'message', at: at(), payload: { print: { command: 'push_status', ...print } } }),
      reconnect: () => {
        store.handle({ type: 'disconnected', at: at() });
        store.handle({ type: 'connected', at: at() });
      },
    };
  }

  it('refuses a start until the reports of this connection carried the slots and the stick: 503, nothing sent', async () => {
    const { fake, store, control } = await connectHarness();
    // Before the outage: the whole report, the AMS status and the plate marker included.
    fake.report(readyReport({ ams_status: 0, device: { plate: { base: 1, cur_id: 'plate-a' } } }));
    await waitFor(() => expect(store.state().report_parts).toContain('plate_marker'));
    expect(control.startAwaitsReports()).toBe(false);
    fake.dropClients();
    await waitFor(() => expect(store.state().connection.reachable).toBe(false));
    // The fake printer answers `pushall` with a partial report: state, stick, temperatures; no AMS, no nozzle.
    await waitFor(() => expect(store.state().report_parts).toContain('gcode_state'));
    expect(control.startAwaitsReports()).toBe(true);
    const sentBefore = fake.requests.length;

    const refused = control.startPrint(sampleStart, () => {
      throw new Error('the hook must not run');
    });
    await expect(refused).rejects.toBeInstanceOf(ReportsAwaitedError);
    await expect(refused).rejects.toMatchObject({
      status: 503,
      code: 'unavailable',
      details: [{ path: 'printer.awaiting_reports' }],
    });
    // The plate scan reads the plate marker of this connection too; the slots alone do not do.
    await expect(control.detectPlate()).rejects.toBeInstanceOf(ReportsAwaitedError);
    expect(fake.requests).toHaveLength(sentBefore);

    // The AMS, its status and the nozzle of this connection: the start goes out (the plate marker it does not read).
    fake.report(readyReport({ ams_status: 0 }));
    await waitFor(() => expect(control.startAwaitsReports()).toBe(false));
    const start = control.startPrint(sampleStart, () => undefined);
    await waitFor(() => expect(projectFiles(fake)).toHaveLength(1));
    fake.report(readyReport({ gcode_state: 'PREPARE', task_id: TASK_ID, subtask_id: TASK_ID }));
    await expect(start).resolves.toMatchObject({ task_id: TASK_ID });
  });

  it('waits for the stick of this connection as well', () => {
    const h = directHarness();
    h.store.handle({ type: 'connected', at: '2026-12-17T10:00:00.000Z' });
    h.report(readyReport().print);
    expect(h.control.startAwaitsReports()).toBe(false);
    h.reconnect();
    const { sdcard: _sdcard, ...withoutStick } = readyReport().print;
    h.report(withoutStick);
    expect(h.store.state().report_parts).not.toContain('sdcard');
    expect(h.control.startAwaitsReports()).toBe(true);
    h.report({ sdcard: true });
    expect(h.control.startAwaitsReports()).toBe(false);
  });

  it('tells that the print state of this connection is awaited: only while connected and before gcode_state', () => {
    const h = directHarness();
    expect(h.control.awaitsPrintState()).toBe(false); // not connected: a command is refused for that anyway
    h.store.handle({ type: 'connected', at: '2026-12-17T10:00:00.000Z' });
    expect(h.control.awaitsPrintState()).toBe(true);
    h.report(readyReport().print);
    expect(h.control.awaitsPrintState()).toBe(false);
    h.reconnect();
    h.report({ sdcard: true });
    expect(h.control.awaitsPrintState()).toBe(true);
    h.report({ gcode_state: 'IDLE' });
    expect(h.control.awaitsPrintState()).toBe(false);
  });

  it('refuses pause, resume, ignore and the speed until this connection named the print state: 503 in English and German', async () => {
    const h = directHarness();
    h.store.handle({ type: 'connected', at: '2026-12-17T10:00:00.000Z' });
    h.report(readyReport({ gcode_state: 'RUNNING' }).print);
    h.reconnect();
    // A report of this connection without the print state: `RUNNING` is that of before the outage.
    h.report({ nozzle_temper: 220 });
    for (const attempt of [
      () => h.control.pause(),
      () => h.control.resume(),
      () => h.control.ignore(),
      () => h.control.setSpeed('sport'),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        status: 503,
        details: [{ path: 'printer.awaiting_print_state' }],
      });
    }
    expect(h.commands()).toEqual([]);
    expect(API_MESSAGES.en.control.printStateAwaited).toContain('print state');
    expect(API_MESSAGES.de.control.printStateAwaited).toContain('Druckzustand');

    h.report({ gcode_state: 'IDLE' });
    await expect(h.control.pause()).rejects.toMatchObject({ status: 409 });
  });

  it('sends the stop without waiting for the print state of this connection, and confirms it by the next report', async () => {
    const h = directHarness();
    h.store.handle({ type: 'connected', at: '2026-12-17T10:00:00.000Z' });
    // Before the outage the printer was idle: a refusal by that state could leave a print running that began since.
    h.report(readyReport({ gcode_state: 'IDLE' }).print);
    h.reconnect();
    h.report({ nozzle_temper: 220 });
    const stop = h.control.stop();
    await waitFor(() => expect(h.commands()).toEqual(['stop']));
    h.report({ gcode_state: 'FAILED' });
    await expect(stop).resolves.toMatchObject({ state: 'failed' });

    // With the print state of this connection the rule is as before: nothing to stop.
    await expect(h.control.stop()).rejects.toMatchObject({ status: 409 });
    expect(h.commands()).toEqual(['stop']);
  });
});

describe('basic control over MQTT (fake printer)', () => {
  it('confirms pause, resume, stop, speed and light only when reports reflect the new state', async () => {
    const { fake, store, control } = await connectHarness();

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
    await expect(control.resume()).rejects.toMatchObject({ status: 409 });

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

  it('confirms ignore only when paused printer resumes RUNNING and clears print_error', async () => {
    const { fake, store, control } = await connectHarness();

    await expect(control.ignore()).rejects.toMatchObject({ status: 409 });

    fake.report({
      print: { command: 'push_status', gcode_state: 'PAUSE', print_error: 83_918_929, stg_cur: 11 },
    });
    await waitFor(() => expect(store.current().state).toBe('paused'));

    const ignorePromise = control.ignore();
    await waitFor(() => expect(fake.requests.length).toBe(3));
    expect(fake.requests[2]).toMatchObject({ print: { command: 'ignore', param: '' } });

    let resolved = false;
    void ignorePromise.then(() => {
      resolved = true;
    });
    // Still carrying print_error does not confirm ignore yet.
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', print_error: 83_918_929 } });
    await settle();
    expect(resolved).toBe(false);

    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING', print_error: 0 } });
    expect(await ignorePromise).toMatchObject({ state: 'printing' });
  });

  it('gates detectPlate on clear plate and idle printer, turns on light, and resolves on cur_id change or settle', async () => {
    const { fake, store, control, clock, setPlate } = await connectHarness({
      state: 'unknown',
      type: 'textured_plate',
    });

    // Refused when plate is unknown or occupied.
    await expect(control.detectPlate()).rejects.toMatchObject({ status: 409 });
    setPlate({ state: 'occupied', type: 'textured_plate' });
    await expect(control.detectPlate()).rejects.toMatchObject({ status: 409 });

    // Refused while printing or changing filament.
    setPlate({ state: 'clear', type: 'textured_plate' });
    fake.report(readyReport({ gcode_state: 'RUNNING' }));
    await waitFor(() => expect(store.current().state).toBe('printing'));
    await expect(control.detectPlate()).rejects.toMatchObject({ status: 409 });

    fake.report(readyReport({ gcode_state: 'IDLE', ams_status: 263 }));
    await waitFor(() => expect(store.state().status?.filament_changing).toBe(true));
    await expect(control.detectPlate()).rejects.toMatchObject({ status: 409 });

    // Idle with chamber light off and previous cur_id = P0101 -> turns on light, runs macro, resolves on P0501.
    fake.report(
      readyReport({
        gcode_state: 'IDLE',
        ams_status: 768,
        lights_report: [{ node: 'chamber_light', mode: 'off' }],
        device: { plate: { cur_id: 'P0101' }, toolhead: { pos_z: 0.15 } },
      }),
    );
    await waitFor(() => expect(store.current().chamber_light).toBe(false));

    const scan1 = control.detectPlate();
    await waitFor(() => expect(fake.requests.length).toBe(3));
    expect(fake.requests[2]).toMatchObject({
      system: { command: 'ledctrl', led_node: 'chamber_light', led_mode: 'on' },
    });
    fake.report(readyReport({ lights_report: [{ node: 'chamber_light', mode: 'on' }] }));

    await waitFor(() => expect(fake.requests.length).toBe(4));
    expect(fake.requests[3]).toMatchObject({
      print: { command: 'gcode_line', param: expect.stringContaining('M972 S19 P1 T50000') as unknown },
    });

    // Concurrent startPrint is refused while scan is running.
    await expect(control.startPrint(sampleStart, () => undefined)).rejects.toMatchObject({ status: 409 });

    fake.report(
      readyReport({
        lights_report: [{ node: 'chamber_light', mode: 'on' }],
        print_real_action: 0,
        device: { plate: { cur_id: 'P0501' }, toolhead: { pos_z: 0.05 } },
      }),
    );
    expect(await scan1).toMatchObject({
      detected_plate_id: 'P0501',
      detected_plate_type: 'eng_plate',
      plate_type: 'eng_plate',
    });

    // Second scan where cur_id stays unchanged (P0501) and Z was already at 50 mm:
    // pre-motion report arms settle, homing cancels it, Z=50 + !homing re-arms settle and confirms it.
    setPlate({ state: 'clear', type: 'eng_plate' });
    const scan2 = control.detectPlate();
    await waitFor(() => expect(fake.requests.length).toBe(5));
    // Pre-motion report at Z=50 arms settle timer (index 1, after main timeout at index 0).
    fake.report(
      readyReport({
        lights_report: [{ node: 'chamber_light', mode: 'on' }],
        print_real_action: 0,
        device: { plate: { cur_id: 'P0501' }, toolhead: { pos_z: 0.05 } },
      }),
    );
    await waitFor(() => expect(clock.pending).toHaveLength(2));
    // Homing starts: settle timer is cleared.
    fake.report(
      readyReport({
        lights_report: [{ node: 'chamber_light', mode: 'on' }],
        print_real_action: 1,
        device: { plate: { cur_id: 'P0501' }, toolhead: { pos_z: 0.0 } },
      }),
    );
    await waitFor(() => expect(clock.pending).toHaveLength(1));
    // Homing ends and bed reaches Z=50 mm: settle timer re-arms.
    fake.report(
      readyReport({
        lights_report: [{ node: 'chamber_light', mode: 'on' }],
        print_real_action: 0,
        device: { plate: { cur_id: 'P0501' }, toolhead: { pos_z: 0.05 } },
      }),
    );
    await waitFor(() => expect(clock.pending).toHaveLength(2));
    // Fire settle timer (second pending timer).
    const settleTimer = clock.pending.pop();
    settleTimer?.run();
    expect(await scan2).toMatchObject({
      detected_plate_id: 'P0501',
      detected_plate_type: 'eng_plate',
      plate_type: 'eng_plate',
    });

    // Unreadable plate ("00000", e.g. Cool Plate SuperTack) preserves the stored manual plate type.
    setPlate({ state: 'clear', type: 'supertack_plate' });
    const scan3 = control.detectPlate();
    await waitFor(() => expect(fake.requests.length).toBe(6));
    fake.report(
      readyReport({
        lights_report: [{ node: 'chamber_light', mode: 'on' }],
        print_real_action: 0,
        device: { plate: { cur_id: '00000' }, toolhead: { pos_z: 0.05 } },
      }),
    );
    expect(await scan3).toMatchObject({
      detected_plate_id: '00000',
      detected_plate_type: null,
      plate_type: 'supertack_plate',
    });
  });

  it('counts a stop as confirmed when the print finished on its own meanwhile', async () => {
    const { fake, store, control } = await connectHarness();
    fake.report({ print: { command: 'push_status', gcode_state: 'RUNNING' } });
    await waitFor(() => expect(store.current().state).toBe('printing'));

    const stopPromise = control.stop();
    await waitFor(() => expect(fake.requests.length).toBe(3));
    fake.report({ print: { command: 'push_status', gcode_state: 'FINISH' } });
    expect(await stopPromise).toMatchObject({ state: 'finished' });
  });

  it('times out (504) if the printer replies SUCCESS but never reports the new state (invariant #8)', async () => {
    const { fake, control, clock, lines } = await connectHarness();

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
    await settle();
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

  it('times out a start that no report confirms, and lets the next command through afterwards', async () => {
    const { fake, control, clock } = await connectHarness();

    const pending = control.startPrint(sampleStart, () => undefined);
    await waitFor(() => expect(projectFiles(fake)).toHaveLength(1));
    clock.fireNext();
    await expect(pending).rejects.toMatchObject({ status: 504, code: 'timeout' });

    // Nothing is left waiting: a light command is taken again.
    const light = control.setLight(false);
    await waitFor(() => expect(fake.requests.length).toBe(4));
    fake.report(readyReport({ lights_report: [{ node: 'chamber_light', mode: 'off' }] }));
    expect(await light).toMatchObject({ chamber_light: false });
  });

  it('fails fast with 503 if the printer disconnects while waiting for confirmation', async () => {
    const { fake, control } = await connectHarness();

    const pending = control.setLight(false);
    await waitFor(() => expect(fake.requests.length).toBe(3));

    fake.dropClients();
    await expect(pending).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    // While disconnected, nothing is sent.
    await expect(control.setLight(true)).rejects.toMatchObject({ status: 503 });
  });
});

describe('HTTP printer control routes and access rules', () => {
  function appInPrintingState() {
    const start = Date.parse('2026-12-16T12:00:00Z');
    let now = start;
    const baseSource = createPrinterSimulation({ now: () => new Date(now) });
    const simulated = createSimulatedPrinterControl({
      source: baseSource,
      plate: () => ({ state: 'unknown', type: null }),
      log: silentLogger,
      now: () => '2026-12-16T12:02:00Z',
    });
    now = start + T.printing + 10_000;
    const printer = createPrinterService({
      source: simulated.source,
      plate: () => ({ state: 'unknown', since: '2026-12-16T12:00:00Z', type: null }),
      now: () => '2026-12-16T12:02:00Z',
    });
    const app = testApp({}, silentLogger, printer, { control: simulated.control });
    return { app, printer, control: simulated.control };
  }

  it('enforces token kinds: panel can pause/resume/stop/light, only admin can change speed, slicer gets none', async () => {
    const { app } = appInPrintingState();

    // Slicer is refused on every control route
    for (const [path, body] of [
      ['/api/printer/pause', undefined],
      ['/api/printer/resume', undefined],
      ['/api/printer/ignore', undefined],
      ['/api/printer/stop', undefined],
      ['/api/printer/speed', JSON.stringify({ level: 'sport' })],
      ['/api/printer/light', JSON.stringify({ on: false })],
      ['/api/plate/detect', undefined],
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

    await app.request('/api/printer/pause', { method: 'POST', headers: as('panel') });
    const ignored = await app.request('/api/printer/ignore', { method: 'POST', headers: as('panel') });
    expect(ignored.status).toBe(200);
    expect(await ignored.json()).toEqual({ state: 'printing', confirmed_at: '2026-12-16T12:02:00Z' });

    const stopped = await app.request('/api/printer/stop', { method: 'POST', headers: as('admin') });
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({ state: 'failed', confirmed_at: '2026-12-16T12:02:00Z' });

    // Stopped: nothing left to pause or stop.
    const again = await app.request('/api/printer/stop', { method: 'POST', headers: as('admin') });
    expect(again.status).toBe(409);
  });

  it('the simulated start keeps the real gate: plate, plate type, released mapping', async () => {
    const start = Date.parse('2026-12-16T12:00:00Z');
    let now = start;
    const baseSource = createPrinterSimulation({ now: () => new Date(now) });
    let plate: PlateView = { state: 'unknown', type: 'textured_plate' };
    const simulated = createSimulatedPrinterControl({
      source: baseSource,
      plate: () => plate,
      log: silentLogger,
      now: () => '2026-12-16T12:00:00Z',
    });
    // The simulation's printer: a P2S with white PLA in AMS 0 slot 0.
    const simStart: StartPrintInput = {
      ...sampleStart,
      file: { ...sampleStart.file, printer_model_id: 'N7', printer_model: null },
    };
    const hook = vi.fn();

    await expect(simulated.control.startPrint(simStart, hook)).rejects.toMatchObject({ status: 409 });
    plate = { state: 'clear', type: 'textured_plate' };
    await expect(
      simulated.control.startPrint({ ...simStart, releasedMapping: { ...SLOT_0, ams_mapping: [1] } }, hook),
    ).rejects.toMatchObject({ status: 409 });
    expect(hook).not.toHaveBeenCalled();

    const started = await simulated.control.startPrint(simStart, hook);
    expect(hook).toHaveBeenCalledOnce();
    expect(started).toEqual({ state: 'preparing', task_id: TASK_ID, confirmed_at: '2026-12-16T12:00:00Z' });
    const first = simulated.source.current();
    expect(first).toMatchObject({ state: 'preparing', job: { name: 'bonzai-7-cube', plate: 1 } });
    // The started print keeps its start time, so the queue's watcher sees one print, not a new one every second.
    now += 5_000;
    expect(simulated.source.current().job?.started_at).toBe(first.job?.started_at);

    // A second start while it prepares: the printer is busy.
    await expect(simulated.control.startPrint(simStart, hook)).rejects.toMatchObject({ status: 409 });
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
    const { fake, store, control, clock } = await connectHarness();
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

  it('persists detected plate type on POST /api/plate/detect without touching plate state and blocks during active job', async () => {
    const db = openDatabase(':memory:');
    migrate(db);
    try {
      const queue = createQueueService({ db, log: silentLogger });
      queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });

      const baseSource = createPrinterSimulation({ now: () => new Date('2026-12-16T12:00:00Z') });
      const simulated = createSimulatedPrinterControl({
        source: baseSource,
        plate: () => queue.plate(),
        log: silentLogger,
        now: () => '2026-12-16T12:00:00Z',
      });
      const printer = createPrinterService({
        source: simulated.source,
        plate: () => queue.plate(),
        now: () => '2026-12-16T12:00:00Z',
      });
      const app = testApp({}, silentLogger, printer, { queue, control: simulated.control });

      // Plate unknown -> 409
      expect((await app.request('/api/plate/detect', { method: 'POST', headers: as('panel') })).status).toBe(
        409,
      );

      // Plate clear, type unset -> detects Textured PEI and saves it without altering plate.state.
      queue.confirmPlate();
      const detected = await app.request('/api/plate/detect', { method: 'POST', headers: as('panel') });
      expect(detected.status).toBe(200);
      expect(await detected.json()).toEqual({
        detected_plate_id: 'P0101',
        detected_plate_type: 'textured_plate',
        plate_type: 'textured_plate',
        confirmed_at: '2026-12-16T12:00:00Z',
      });
      expect(queue.plate()).toMatchObject({ state: 'clear', type: 'textured_plate' });

      // Unreadable SuperTack -> keeps stored plate type untouched.
      queue.setPlateType('supertack_plate');
      const unread = await app.request('/api/plate/detect', { method: 'POST', headers: as('admin') });
      expect(unread.status).toBe(200);
      expect(await unread.json()).toEqual({
        detected_plate_id: '00000',
        detected_plate_type: null,
        plate_type: 'supertack_plate',
        confirmed_at: '2026-12-16T12:00:00Z',
      });
      expect(queue.plate()).toMatchObject({ state: 'clear', type: 'supertack_plate' });

      // Active UPLOADING job -> 409 even though plate.state is still clear.
      const job = queue.add({ filename: 'box.gcode.3mf', filePath: 'files/box.gcode.3mf', plate: 1 });
      queue.setPreflight(job.id, 'passed');
      queue.release(job.id);
      queue.beginStart();
      expect(queue.plate().state).toBe('clear');
      expect((await app.request('/api/plate/detect', { method: 'POST', headers: as('panel') })).status).toBe(
        409,
      );
    } finally {
      db.close();
    }
  });

  it('documents the control routes in OpenAPI and never exposes an unguarded print-start route', async () => {
    const doc = (await (await testApp().request('/api/openapi.json', { headers: as() })).json()) as {
      paths: Record<string, Record<string, { 'x-roles'?: string[] }>>;
    };

    expect(doc.paths['/api/printer/pause']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/resume']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/ignore']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/stop']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/speed']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/printer/light']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/plate/detect']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/start']).toBeUndefined();
  });
});
