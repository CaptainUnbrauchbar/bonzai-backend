import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFtpsUploader, type PrinterFileUploader } from '../../src/adapters/printer/ftps.ts';
import { createMqttPrinterConnection, type MqttPrinterConnection } from '../../src/adapters/printer/mqtt.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { conflict } from '../../src/lib/errors.ts';
import {
  createPrinterControlService,
  ReportsAwaitedError,
  type PrinterControlService,
} from '../../src/services/printer/control.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createPrinterStateStore, type PrinterEvent } from '../../src/services/printer/state.ts';
import { createJobFileStore, type JobFileStore } from '../../src/services/queue/files.ts';
import { createQueueRunner, type QueueRunner } from '../../src/services/queue/runner.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { wirePrinterStoreToQueue } from '../../src/services/queue/wiring.ts';
import type { AssignedSlotProfile } from '../../src/services/printer/kprofile.ts';
import type { SpoolRemainingInfo } from '../../src/services/preflight/mapping.ts';
import type { Job } from '../../src/shared/queue.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';
import type { ParsedFilament } from '../../src/shared/threemf.ts';
import { as, capturingLogger, testApp } from '../helpers.ts';
import { FTPS_TEST_ACCESS_CODE, startFakeFtpsServer, type FakeFtpsServer } from '../printer/fake-ftps.ts';
import { ACCESS_CODE, type FakePrinter, SERIAL, startFakePrinter } from '../printer/fake-printer.ts';

// The queue runner against the in-process fake printer (MQTT) and fake FTPS server on 127.0.0.1, with the real
// queue, control service and FTPS adapter. Never the real printer.

const VALID_MD5 = '6C196557369032C6C4DD846594A41BD5';
const START_TIMEOUT_MS = 600;

const SLOT_0: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [0],
  ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
};
const EXTERNAL: PrintAmsMapping = {
  use_ams: false,
  ams_mapping: [-1],
  ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
};
const WHITE_PLA: ParsedFilament = {
  id: 1,
  type: 'PLA',
  color_hex: '#FFFFFF',
  tray_info_idx: 'OFL99',
  used_grams: 12,
  used_meters: 4,
};
const DARK_PETG: ParsedFilament = { ...WHITE_PLA, type: 'PETG', color_hex: '#112233' };

const WHITE_PLA_IN_SLOT_0 = {
  tray_exist_bits: '1',
  ams: [{ id: '0', tray: [{ id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF', state: 11 }] }],
};

/** A full report of the fake printer, ready to print a white PLA job: idle, stick, nozzle, white PLA in slot 0. */
function readyReport(patch: Record<string, unknown> = {}) {
  return {
    print: {
      command: 'push_status',
      gcode_state: 'IDLE',
      sdcard: true,
      nozzle_diameter: 0.4,
      ams: WHITE_PLA_IN_SLOT_0,
      ...patch,
    },
  };
}

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 10 });
const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

type Harness = Awaited<ReturnType<typeof harness>>;

let cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

async function harness(
  options: {
    autostart?: boolean;
    busyLimitMs?: number;
    /** The slots with a spool the bridge wrote, for the start's K-profile re-selection (AP-33 step 3). */
    assignedSlots?: () => AssignedSlotProfile[];
    /** The tries of a failed `startAborted` (see the runner's options). */
    abortTries?: number;
    abortRetryMs?: number;
    abortRetryMaxMs?: number;
    /** What is left on the spools in the slots (the runner's `spools`). */
    spools?: () => readonly SpoolRemainingInfo[];
  } = {},
) {
  const fake: FakePrinter = await startFakePrinter();
  const ftps: FakeFtpsServer = await startFakeFtpsServer();
  const dataDir = mkdtempSync(join(tmpdir(), 'bonzai-runner-'));
  const files: JobFileStore = createJobFileStore(dataDir);
  const db: Database = openDatabase(':memory:');
  migrate(db);
  const { log, lines } = capturingLogger();
  let queue: QueueService = createQueueService({ db, log });
  const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
  let onEvent = wirePrinterStoreToQueue(store, queue, { log });
  const conn: MqttPrinterConnection = createMqttPrinterConnection({
    printer: { host: '127.0.0.1', serial: SERIAL, accessCode: ACCESS_CODE },
    log,
    onEvent: (event: PrinterEvent) => onEvent(event),
    port: fake.port,
  });
  conn.start();
  await waitFor(() => expect(store.current().firmware.printer).not.toBeNull());
  fake.report(readyReport());
  await waitFor(() => expect(store.current().ams).toHaveLength(1));

  let offsetMs = 0;
  const nowMs = () => Date.now() + offsetMs;
  const control: PrinterControlService = createPrinterControlService({
    store,
    transport: conn,
    plate: () => queue.plate(),
    log,
    nowMs,
    startTimeoutMs: START_TIMEOUT_MS,
    assignedSlots: options.assignedSlots,
    kProfileReplyTimeoutMs: 300,
    kProfileSelectTimeoutMs: 300,
  });
  const ftpsUploader = createFtpsUploader({
    printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
    log,
    port: ftps.port,
    timeoutMs: 5000,
  });
  // The control as the runner sees it: the real one, and busy whenever the test says so (a slot write or a plate scan
  // under way), with the refusal the real control gives then.
  let forcedBusy = false;
  const starts: string[] = [];
  /** The spools of every start input the runner built. */
  const startSpools: (readonly SpoolRemainingInfo[] | undefined)[] = [];
  /** Refusals the next calls of `startPrint` give before the real control sees them. */
  const startRefusals: Error[] = [];
  const runnerControl: PrinterControlService = {
    ...control,
    busy: () => forcedBusy || control.busy(),
    startPrint: (input, beforeSend) => {
      starts.push(input.taskId);
      startSpools.push(input.spools);
      if (forcedBusy) return Promise.reject(conflict((m) => m.control.commandInProgress));
      const refusal = startRefusals.shift();
      if (refusal) return Promise.reject(refusal);
      return control.startPrint(input, beforeSend);
    },
  };
  const uploads: string[] = [];
  let uploadGate: Promise<void> | null = null;
  const uploader: PrinterFileUploader = {
    ...ftpsUploader,
    upload: async (input) => {
      uploads.push(input.remoteName);
      if (uploadGate) await uploadGate;
      return ftpsUploader.upload(input);
    },
  };

  // Database errors where the test wants them: SQLite triggers make the real transaction of `startSent` or
  // `startAborted` fail and roll back, as a full disk or a broken database would.
  const failTrigger = {
    startSent: `CREATE TRIGGER IF NOT EXISTS fail_start_sent BEFORE UPDATE OF status ON jobs
      WHEN OLD.status = 'UPLOADING' AND NEW.status = 'STARTING' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
    startAborted: `CREATE TRIGGER IF NOT EXISTS fail_start_aborted BEFORE UPDATE OF status ON jobs
      WHEN OLD.status = 'UPLOADING' AND NEW.status = 'QUEUED' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
  };
  /** Every call of `startAborted` by the runner, failed or not. */
  let abortCalls = 0;
  /** How many of the next calls of `startAborted` fail; `Infinity`: every one until the test says otherwise. */
  let abortFailures = 0;
  const runnerQueue = (): QueueService => {
    const real = queue;
    return {
      ...real,
      startAborted: (...args) => {
        abortCalls += 1;
        if (abortFailures > 0) {
          abortFailures -= 1;
          db.exec(failTrigger.startAborted);
        } else {
          db.exec('DROP TRIGGER IF EXISTS fail_start_aborted');
        }
        return real.startAborted(...args);
      },
    };
  };

  const newRunner = () =>
    createQueueRunner({
      queue: runnerQueue(),
      control: runnerControl,
      uploader,
      files,
      printer: () => ({ reading: store.current(), stickReportedAt: null }),
      spools: options.spools,
      log,
      autostart: options.autostart ?? true,
      nowMs,
      debounceMs: 5,
      startTimeoutMs: START_TIMEOUT_MS,
      busyPollMs: 20,
      busyLimitMs: options.busyLimitMs ?? 5000,
      abortTries: options.abortTries,
      abortRetryMs: options.abortRetryMs,
      abortRetryMaxMs: options.abortRetryMaxMs,
    });
  let runner: QueueRunner = newRunner();

  cleanups.push(async () => {
    await runner.close();
    onEvent.stop();
    await conn.stop();
    await fake.close();
    await ftps.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const projectFiles = () =>
    fake.requests
      .map((r) => (r as { print?: Record<string, unknown> }).print)
      .filter((print) => print?.command === 'project_file') as Record<string, unknown>[];
  const stops = () =>
    fake.requests.filter((r) => (r as { print?: { command?: string } }).print?.command === 'stop');
  const stors = () => ftps.commands.filter((line) => line.startsWith('STOR'));

  let fileCount = 0;
  /** A queued job with its file on disk, the pre-flight passed with `mapping` and released. */
  const releasedJob = (
    name = 'cube',
    {
      filaments = [WHITE_PLA],
      mapping = SLOT_0,
    }: { filaments?: ParsedFilament[]; mapping?: PrintAmsMapping } = {},
  ) => {
    fileCount += 1;
    const filePath = `files/${name}-${fileCount}.gcode.3mf`;
    mkdirSync(join(dataDir, 'files'), { recursive: true });
    writeFileSync(join(dataDir, filePath), Buffer.alloc(4096, fileCount));
    const job = queue.add({
      filename: `${name}.gcode.3mf`,
      filePath,
      plate: 1,
      metadata: {
        md5: VALID_MD5,
        printerModel: 'Fake P2S',
        nozzleDiameter: 0.4,
        plateType: 'textured_plate',
        filaments,
      },
    });
    queue.setPreflight(job.id, 'passed', mapping);
    return queue.release(job.id);
  };

  /** A person sets the plate type and confirms the plate as empty. */
  const confirmPlate = () => {
    queue.setPlateType('textured_plate');
    queue.confirmPlate();
  };

  return {
    fake,
    ftps,
    db,
    log,
    lines,
    store,
    control,
    get queue() {
      return queue;
    },
    get runner() {
      return runner;
    },
    uploads,
    /** Every call of `control.startPrint` by the runner, refused or not. */
    starts,
    startSpools,
    setBusy: (busy: boolean) => {
      forcedBusy = busy;
    },
    /** Lets the transaction of `startSent` fail (a database error) or work again. */
    failStartSent: (fail: boolean) => {
      db.exec(fail ? failTrigger.startSent : 'DROP TRIGGER IF EXISTS fail_start_sent');
    },
    /** Lets the next `count` calls of `startAborted` fail (a database error). */
    failStartAborted: (count: number) => {
      abortFailures = count;
    },
    abortCalls: () => abortCalls,
    /** The next call of `startPrint` is refused with `error`, nothing sent (a reconnect during the start). */
    refuseNextStart: (error: Error) => {
      startRefusals.push(error);
    },
    /**
     * Drops the MQTT connection; the adapter connects again after 1 s and asks for `pushall`, which the fake printer
     * answers with a partial report (state, stick, temperatures; no AMS, no nozzle). Resolves once that has come.
     */
    reconnectPartially: async () => {
      const before = store.current().connection.since;
      fake.dropClients();
      await waitFor(() => expect(store.current().connection.reachable).toBe(false));
      await waitFor(() => {
        const { connection } = store.current();
        expect(connection.reachable).toBe(true);
        expect(connection.since).not.toBe(before);
        expect(Date.parse(connection.last_report_at ?? '')).toBeGreaterThanOrEqual(
          Date.parse(connection.since ?? ''),
        );
      });
    },
    /**
     * A reconnect whose first report is partial and does not name `gcode_state`: the store is told directly (the real
     * MQTT connection stays up, so a stop still reaches the fake printer). The merged report keeps the state of before.
     */
    reconnectBeforePrintState: () => {
      const at = () => new Date().toISOString();
      store.handle({ type: 'disconnected', at: at() });
      store.handle({ type: 'connected', at: at() });
      store.handle({
        type: 'message',
        at: at(),
        payload: { print: { command: 'push_status', nozzle_temper: 25, bed_temper: 24 } },
      });
      expect(store.state().report_parts).not.toContain('gcode_state');
    },
    projectFiles,
    stops,
    stors,
    releasedJob,
    confirmPlate,
    /** Moves the clock of the runner and the control ahead of the reports. */
    advance: (ms: number) => {
      offsetMs += ms;
    },
    holdUploads: () => {
      let open!: () => void;
      uploadGate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        uploadGate = null;
        open();
      };
    },
    /** A restart of the bridge: a new queue on the same database, and a new runner. */
    restart: async () => {
      await runner.close();
      onEvent.stop();
      queue = createQueueService({ db, log });
      onEvent = wirePrinterStoreToQueue(store, queue, { log });
      runner = newRunner();
    },
    /** Lets the runner look until it is idle, a few times, so that nothing it would still do is missed. */
    quiet: async () => {
      for (let round = 0; round < 3; round += 1) {
        await runner.settled();
        await pause(30);
      }
    },
  };
}

/** Waits for the start to go out and returns its task_id. */
async function sentTaskId(h: Harness): Promise<string> {
  await waitFor(() => expect(h.projectFiles()).toHaveLength(1));
  return String(h.projectFiles()[0]?.task_id);
}

describe('the queue runner: the happy path', () => {
  it('uploads, starts with the released mapping and a fresh task_id, and follows the print to COMPLETED', async () => {
    const h = await harness();
    const job = h.releasedJob('cube (final)');
    await h.quiet();
    // Released, but the plate is not confirmed: nothing happens.
    expect(h.uploads).toEqual([]);

    h.confirmPlate();
    const taskId = await sentTaskId(h);

    expect(taskId).toMatch(/^\d{9}$/);
    const remoteName = 'bonzai-1-cube_final.gcode.3mf';
    expect(h.projectFiles()[0]).toMatchObject({
      url: `ftp:///${remoteName}`,
      param: 'Metadata/plate_1.gcode',
      md5: VALID_MD5,
      bed_type: 'textured_plate',
      use_ams: true,
      ams_mapping: [0],
      ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
    });
    expect(h.ftps.files.get(remoteName)?.data).toEqual(Buffer.alloc(4096, 1));
    // From the send on the plate is occupied and the job knows its print and its file.
    expect(h.queue.job(job.id)).toMatchObject({ status: 'STARTING', printRef: taskId, remoteName });
    expect(h.queue.plate()).toMatchObject({ state: 'occupied', lastJobId: job.id });

    h.fake.report(readyReport({ gcode_state: 'PREPARE', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('PRINTING'));
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    h.fake.report(readyReport({ gcode_state: 'FINISH', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('COMPLETED'));
    await h.quiet();

    expect(h.queue.plate().state).toBe('occupied');
    expect(h.uploads).toHaveLength(1);
    expect(h.projectFiles()).toHaveLength(1);
    // The log names the job and codes, never the printer's address or access code.
    const logged = JSON.stringify(h.lines);
    expect(logged).not.toContain(ACCESS_CODE);
    expect(logged).not.toContain(FTPS_TEST_ACCESS_CODE);
    expect(logged).not.toContain('127.0.0.1');
  });

  it('gives the start what is left on the spools; a low-filament warning does not hold the start', async () => {
    // The job takes 12 g of white PLA from slot 0, the copy says 5 g are left there.
    const left: SpoolRemainingInfo[] = [{ target: { kind: 'ams', unit: 0, slot: 0 }, remaining_grams: 5 }];
    const h = await harness({ spools: () => left });
    const job = h.releasedJob();
    h.confirmPlate();
    const taskId = await sentTaskId(h);

    expect(h.startSpools).toEqual([left]);
    expect(h.queue.job(job.id)).toMatchObject({ status: 'STARTING', printRef: taskId });
  });

  it('starts a job for the external spool with the payload tested at the P2S', async () => {
    const h = await harness();
    h.fake.report(
      readyReport({
        device: { extruder: { info: [{ snow: 0xff00 }] } },
        vir_slot: [
          { id: '255', tray_type: 'PETG', tray_color: '112233FF', tag_uid: '0'.repeat(16), remain: 0 },
        ],
      }),
    );
    await waitFor(() => expect(h.store.current().external_spool?.present).toBe(true));
    const job = h.releasedJob('petg', { filaments: [DARK_PETG], mapping: EXTERNAL });
    h.confirmPlate();

    const taskId = await sentTaskId(h);
    expect(h.projectFiles()[0]).toMatchObject({
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    });
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('PRINTING'));
  });

  it('chooses a lost K profile again first, and notes on the job the one it could not (AP-33 step 3)', async () => {
    // Slot 0 holds a spool the bridge wrote with K profile 3; the printer reports the default (-1): lost.
    const h = await harness({
      assignedSlots: () => [{ amsId: 0, trayId: 0, caliIdx: 3, caliNozzle: 0.4, filamentId: 'GFL99' }],
    });
    h.fake.report(
      readyReport({
        ams: {
          ...WHITE_PLA_IN_SLOT_0,
          // A third-party spool the bridge wrote: its filament ID, the tag fields of no Bambu spool.
          ams: [
            {
              id: '0',
              tray: [
                {
                  ...WHITE_PLA_IN_SLOT_0.ams[0]?.tray[0],
                  tray_info_idx: 'GFL99',
                  tag_uid: '0000000000000000',
                  tray_uuid: '00000000000000000000000000000000',
                  cali_idx: -1,
                },
              ],
            },
          ],
        },
      }),
    );
    await waitFor(() => expect(h.store.current().ams[0]?.trays[0]).toBeDefined());
    const job = h.releasedJob();
    h.confirmPlate();

    // The bridge asks for the printer's profiles to choose again; the fake printer does not answer
    // `extrusion_cali_get`: after its limit the start goes out anyway, with the warning.
    await sentTaskId(h);
    const commands = h.fake.requests.map((r) => (r as { print?: { command?: string } }).print?.command);
    expect(commands.filter((c) => c?.startsWith('extrusion_cali') || c === 'project_file')).toEqual([
      'extrusion_cali_get',
      'project_file',
    ]);
    expect(h.queue.job(job.id).status).toBe('STARTING');

    const app = testApp({}, h.log, createPrinterService({ source: h.store, plate: () => h.queue.plate() }), {
      queue: h.queue,
      control: h.control,
      runner: h.runner,
    });
    const read = async (language: string) =>
      (await (
        await app.request(`/api/jobs/${job.id}`, { headers: as('panel', { 'Accept-Language': language }) })
      ).json()) as Job;
    expect((await read('en')).preflight_result?.warnings).toEqual([
      {
        code: 'k_profile_not_selected',
        scope: 'moment',
        target: { kind: 'ams', unit: 0, slot: 0 },
        message:
          'The K profile of slot A1 could not be checked or selected again before the start: the printer may print this filament with its default K value.',
      },
    ]);
    expect((await read('de')).preflight_result?.warnings[0]?.message).toContain('Das K-Profil von Slot A1');
  });

  it('starts the next released job only after a person has confirmed the plate again', async () => {
    const h = await harness();
    const first = h.releasedJob('a');
    const second = h.releasedJob('b');
    h.confirmPlate();
    const taskId = await sentTaskId(h);
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    h.fake.report(readyReport({ gcode_state: 'FINISH', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(first.id).status).toBe('COMPLETED'));
    await h.quiet();
    expect(h.queue.job(second.id).status).toBe('QUEUED');

    h.queue.confirmPlate('good');
    await waitFor(() => expect(h.projectFiles()).toHaveLength(2));
    expect(h.projectFiles()[1]).toMatchObject({ url: 'ftp:///bonzai-2-b.gcode.3mf' });
    expect(h.projectFiles()[1]?.task_id).not.toBe(taskId);
  });
});

describe('the queue runner starts nothing', () => {
  it('without a confirmed plate, without a release, or while on hold', async () => {
    const h = await harness();
    const held = h.releasedJob('held');
    h.queue.hold(held.id);
    h.queue.add({ filename: 'never.gcode.3mf', filePath: 'files/none.gcode.3mf', plate: 1 });
    await h.quiet();
    h.confirmPlate();
    await h.quiet();

    expect(h.queue.decision()).toEqual({ action: 'wait', reason: 'nothing_released' });
    expect(h.uploads).toEqual([]);
    expect(h.projectFiles()).toEqual([]);
  });

  it('from a printer whose last report is older than the control allows', async () => {
    const h = await harness();
    h.releasedJob();
    h.advance(11_000);
    h.confirmPlate();
    await h.quiet();

    expect(h.queue.decision()).toMatchObject({ action: 'start' });
    expect(h.uploads).toEqual([]);

    // A fresh report: now it starts.
    h.advance(-11_000);
    h.fake.report(readyReport());
    await waitFor(() => expect(h.projectFiles()).toHaveLength(1));
  });

  it('while the printer prints something else', async () => {
    const h = await harness();
    h.releasedJob();
    h.queue.setPlateType('textured_plate');
    h.queue.confirmPlate();
    // In the same moment a print begins at the printer's screen.
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: '0' }));
    await waitFor(() => expect(h.queue.plate().state).toBe('occupied'));
    await h.quiet();

    expect(h.projectFiles()).toEqual([]);
    expect(h.queue.decision()).toEqual({ action: 'wait', reason: 'printer_busy' });
  });

  it('with QUEUE_AUTOSTART=false, and says so in the log once', async () => {
    const h = await harness({ autostart: false });
    h.releasedJob();
    h.confirmPlate();
    h.fake.report(readyReport());
    await h.quiet();

    expect(h.queue.decision()).toMatchObject({ action: 'start' });
    expect(h.uploads).toEqual([]);
    expect(h.lines.filter((line) => line.msg.includes('QUEUE_AUTOSTART=false'))).toHaveLength(1);
  });
});

describe('a start that fails before the send', () => {
  it('puts the job back on hold after a failed upload; the plate stays clear and nothing is tried again', async () => {
    const h = await harness();
    h.ftps.setFault('refuse_553');
    const job = h.releasedJob();
    h.confirmPlate();

    await waitFor(() => expect(h.queue.job(job.id).holdReason).toBe('upload_failed'));
    expect(h.queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: true, queuePosition: 1 });
    expect(h.queue.plate().state).toBe('clear');
    h.fake.report(readyReport());
    h.fake.report(readyReport());
    await h.quiet();
    expect(h.uploads).toHaveLength(1);
    expect(h.projectFiles()).toEqual([]);
    expect(h.lines).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining('back on hold') as unknown,
        code: 'unavailable',
      }),
    );

    // A person releases it again: now it goes.
    h.ftps.setFault(null);
    h.queue.release(job.id);
    await waitFor(() => expect(h.projectFiles()).toHaveLength(1));
    expect(h.queue.job(job.id).holdReason).toBeNull();
  });

  it('puts the job back on hold when the spool was removed after the release, with the start pre-flight', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.fake.report(
      readyReport({ ams: { tray_exist_bits: '0', ams: [{ id: '0', tray: [{ id: '0', state: 10 }] }] } }),
    );
    await waitFor(() => expect(h.store.current().ams[0]?.trays[0]?.present).toBe(false));
    h.confirmPlate();

    await waitFor(() => expect(h.queue.job(job.id).holdReason).toBe('preflight_blocked'));
    const back = h.queue.job(job.id);
    expect(back).toMatchObject({
      status: 'QUEUED',
      onHold: true,
      preflight: 'blocked',
      remoteName: 'bonzai-1-cube.gcode.3mf',
      printMapping: SLOT_0,
      preflightResult: { phase: 'start', status: 'blocked' },
    });
    expect(back.preflightResult?.blockers.length).toBeGreaterThan(0);
    expect(h.projectFiles()).toEqual([]);
    expect(h.queue.plate().state).toBe('clear');
    await h.quiet();
    expect(h.uploads).toHaveLength(1);
  });

  it('puts the job back on hold when the filaments would come from another slot than released', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.fake.report(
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
    await waitFor(() => expect(h.store.current().ams[0]?.trays[1]?.present).toBe(true));
    h.confirmPlate();

    await waitFor(() => expect(h.queue.job(job.id).holdReason).toBe('mapping_changed'));
    expect(h.queue.job(job.id)).toMatchObject({
      status: 'QUEUED',
      printMapping: SLOT_0,
      preflightResult: { phase: 'start', status: 'passed', print_mapping: { ams_mapping: [1] } },
    });
    expect(h.projectFiles()).toEqual([]);
    expect(h.queue.plate().state).toBe('clear');
  });

  it('keeps the file of a queued job on the stick when the next job is uploaded', async () => {
    const h = await harness();
    h.ftps.files.set('bonzai-0-old.gcode.3mf', { data: Buffer.alloc(10), modifiedAt: new Date() });
    const first = h.releasedJob('a');
    h.fake.report(
      readyReport({ ams: { tray_exist_bits: '0', ams: [{ id: '0', tray: [{ id: '0', state: 10 }] }] } }),
    );
    await waitFor(() => expect(h.store.current().ams[0]?.trays[0]?.present).toBe(false));
    h.confirmPlate();
    await waitFor(() => expect(h.queue.job(first.id).holdReason).toBe('preflight_blocked'));

    expect(h.uploads).toEqual(['bonzai-1-a.gcode.3mf']);
    expect(h.ftps.files.has('bonzai-1-a.gcode.3mf')).toBe(true);
  });
});

describe('a busy printer control (a slot write, a plate scan)', () => {
  it('leaves the job as it is while the control is busy, and starts it once the control is free', async () => {
    const h = await harness();
    h.setBusy(true);
    const job = h.releasedJob();
    h.confirmPlate();
    await h.quiet();
    await pause(100);
    expect(h.uploads).toEqual([]);
    expect(h.starts).toEqual([]);
    expect(h.queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: false, holdReason: null });

    // Nothing pokes the runner when the busy command ends: it looks again by itself.
    h.setBusy(false);
    await sentTaskId(h);
    expect(h.queue.job(job.id).status).toBe('STARTING');
    expect(h.uploads).toHaveLength(1);
  });

  it('waits after the upload while the control is busy and starts without a second upload', async () => {
    const h = await harness();
    const release = h.holdUploads();
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(h.uploads).toHaveLength(1));
    // A slot write begins during the upload.
    h.setBusy(true);
    release();
    await waitFor(() => expect(h.stors()).toHaveLength(1));
    await pause(150);
    expect(h.queue.job(job.id).status).toBe('UPLOADING');
    expect(h.starts).toEqual([]);
    expect(h.projectFiles()).toEqual([]);
    expect(h.queue.plate().state).toBe('clear');

    h.setBusy(false);
    await sentTaskId(h);
    expect(h.queue.job(job.id).status).toBe('STARTING');
    expect(h.uploads).toHaveLength(1);
    expect(h.stors()).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
  });

  it('sends nothing when the job is cancelled while it waits for the control', async () => {
    const h = await harness();
    const release = h.holdUploads();
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(h.uploads).toHaveLength(1));
    h.setBusy(true);
    release();
    await waitFor(() => expect(h.stors()).toHaveLength(1));
    await pause(60);

    expect(await h.runner.cancel(job.id)).toMatchObject({ status: 'CANCELLED' });
    await h.quiet();
    h.setBusy(false);
    await h.quiet();
    await pause(100);
    expect(h.starts).toEqual([]);
    expect(h.projectFiles()).toEqual([]);
    expect(h.queue.job(job.id).status).toBe('CANCELLED');
    expect(h.queue.plate().state).toBe('clear');
  });

  it('gives up after the limit when the control stays busy: back on hold, the plate stays clear', async () => {
    const h = await harness({ busyLimitMs: 150 });
    const release = h.holdUploads();
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(h.uploads).toHaveLength(1));
    h.setBusy(true);
    release();

    await waitFor(() => expect(h.queue.job(job.id).holdReason).toBe('start_refused'));
    expect(h.queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: true, queuePosition: 1 });
    expect(h.queue.plate().state).toBe('clear');
    expect(h.starts).toEqual([]);
    expect(h.lines).toContainEqual(expect.objectContaining({ cause: 'control_busy', job: job.id }));
    expect(h.lines).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining('back on hold') as unknown,
        code: 'conflict',
      }),
    );

    // On hold means on hold: a free control starts nothing until a person releases the job again.
    h.setBusy(false);
    await h.quiet();
    await pause(100);
    expect(h.projectFiles()).toEqual([]);
    expect(h.uploads).toHaveLength(1);
  });
});

describe('fresh after a reconnect: a start waits for the reports of the new connection', () => {
  it('takes no job while the first reports after a reconnect are partial, and starts it once when the slots come', async () => {
    const h = await harness();
    await h.reconnectPartially();
    expect(h.control.startAwaitsReports()).toBe(true);
    const job = h.releasedJob();
    h.confirmPlate();
    await h.quiet();
    await pause(100);
    // The merged report still shows the AMS of before the outage: no upload, no start, the job stays released.
    expect(h.queue.decision()).toEqual({ action: 'start', jobId: job.id });
    expect(h.uploads).toEqual([]);
    expect(h.starts).toEqual([]);
    expect(h.queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: false, holdReason: null });

    h.fake.report(readyReport());
    await waitFor(() => expect(h.projectFiles()).toHaveLength(1));
    await h.quiet();
    expect(h.uploads).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
    expect(h.projectFiles()).toHaveLength(1);
    expect(String(h.projectFiles()[0]?.task_id)).toBe(h.queue.job(job.id).printRef);
  });

  it('waits with its file on the stick through a reconnect during the upload, and starts once without a second upload', async () => {
    const h = await harness();
    const release = h.holdUploads();
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(h.uploads).toHaveLength(1));
    await h.reconnectPartially();
    release();
    await waitFor(() => expect(h.stors()).toHaveLength(1));
    await pause(150);
    expect(h.queue.job(job.id).status).toBe('UPLOADING');
    expect(h.starts).toEqual([]);
    expect(h.lines).toContainEqual(expect.objectContaining({ job: job.id, cause: 'reports_awaited' }));

    h.fake.report(readyReport());
    await waitFor(() => expect(h.projectFiles()).toHaveLength(1));
    await h.quiet();
    expect(h.uploads).toHaveLength(1);
    expect(h.stors()).toHaveLength(1);
    expect(h.starts).toHaveLength(1);
    expect(h.queue.job(job.id).holdReason).toBeNull();
  });

  it('treats a refusal for awaited reports from the start itself as a wait: no hold, one send', async () => {
    const h = await harness();
    h.refuseNextStart(new ReportsAwaitedError());
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(h.projectFiles()).toHaveLength(1));
    await h.quiet();
    expect(h.starts).toHaveLength(2);
    expect(h.starts[0]).toBe(h.starts[1]);
    expect(h.uploads).toHaveLength(1);
    expect(h.projectFiles()).toHaveLength(1);
    expect(h.queue.job(job.id).holdReason).toBeNull();
  });

  it('gives up after the wait limit when the reports never come: back on hold, nothing sent, the plate clear', async () => {
    const h = await harness({ busyLimitMs: 300 });
    const release = h.holdUploads();
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(h.uploads).toHaveLength(1));
    await h.reconnectPartially();
    release();

    await waitFor(() => expect(h.queue.job(job.id).holdReason).toBe('start_refused'));
    expect(h.queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: true });
    expect(h.queue.plate().state).toBe('clear');
    expect(h.starts).toEqual([]);
    expect(h.projectFiles()).toEqual([]);
    expect(h.lines).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining('given up') as unknown,
        cause: 'reports_awaited',
      }),
    );
  });
});

describe('a database error at the start (startSent, then startAborted)', () => {
  const countLines = (h: Harness, msg: string) => h.lines.filter((line) => line.msg.startsWith(msg)).length;

  it('tries the hold again with backoff: the queue becomes free, nothing is sent, and the job starts once', async () => {
    const h = await harness({ abortTries: 6, abortRetryMs: 20 });
    h.failStartSent(true);
    h.failStartAborted(3);
    const job = h.releasedJob();
    h.confirmPlate();

    await waitFor(() => expect(h.queue.job(job.id).holdReason).toBe('start_refused'));
    expect(h.queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: true, queuePosition: 1 });
    expect(h.queue.plate().state).toBe('clear');
    expect(h.queue.activeJob()).toBeNull();
    expect(h.abortCalls()).toBe(4);
    expect(h.starts).toHaveLength(1);
    expect(h.projectFiles()).toEqual([]);
    // Logged once, not at every try.
    expect(countLines(h, 'The job could not be put back on hold')).toBe(1);
    expect(h.lines).toContainEqual(expect.objectContaining({ job: job.id, tries: 4 }));
    expect(countLines(h, 'The job stays UPLOADING')).toBe(0);

    // On hold means on hold: nothing more happens until a person releases it again; then it starts once.
    h.fake.report(readyReport());
    await h.quiet();
    expect(h.starts).toHaveLength(1);
    h.failStartSent(false);
    h.queue.release(job.id);
    await waitFor(() => expect(h.projectFiles()).toHaveLength(1));
    await h.quiet();
    expect(h.starts).toHaveLength(2);
    expect(h.projectFiles()).toHaveLength(1);
    expect(String(h.projectFiles()[0]?.task_id)).toBe(h.queue.job(job.id).printRef);
  });

  it('after the tries of the run keeps trying quietly, and frees the queue once the database works again', async () => {
    const h = await harness({ abortTries: 3, abortRetryMs: 10, abortRetryMaxMs: 100 });
    h.failStartSent(true);
    h.failStartAborted(Infinity);
    const job = h.releasedJob();
    h.confirmPlate();

    await waitFor(() => expect(countLines(h, 'The job stays UPLOADING')).toBe(1));
    expect(h.queue.job(job.id).status).toBe('UPLOADING');
    expect(h.abortCalls()).toBe(3);
    // The runner is not held up meanwhile, and the later tries log nothing more.
    await h.runner.settled();
    await waitFor(() => expect(h.abortCalls()).toBeGreaterThanOrEqual(5));
    expect(countLines(h, 'The job could not be put back on hold')).toBe(1);
    expect(countLines(h, 'The job stays UPLOADING')).toBe(1);
    expect(h.queue.decision().action).toBe('wait');

    h.failStartAborted(0);
    await waitFor(() => expect(h.queue.job(job.id).holdReason).toBe('start_refused'));
    expect(h.queue.job(job.id)).toMatchObject({ status: 'QUEUED', onHold: true });
    expect(h.queue.plate().state).toBe('clear');
    expect(countLines(h, 'The job whose start failed is back on hold at last')).toBe(1);
    const calls = h.abortCalls();
    await pause(250);
    expect(h.abortCalls()).toBe(calls);
    expect(h.starts).toHaveLength(1);
    expect(h.projectFiles()).toEqual([]);
  });

  it('lets a person cancel a job left UPLOADING; the next job starts and the cancelled one never does', async () => {
    const h = await harness({ abortTries: 2, abortRetryMs: 10, abortRetryMaxMs: 100 });
    h.failStartSent(true);
    h.failStartAborted(Infinity);
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(countLines(h, 'The job stays UPLOADING')).toBe(1));

    expect(await h.runner.cancel(job.id)).toMatchObject({ status: 'CANCELLED' });
    const calls = h.abortCalls();
    h.failStartSent(false);
    h.failStartAborted(0);
    const next = h.releasedJob('next');
    await waitFor(() => expect(h.projectFiles()).toHaveLength(1));
    await pause(250);
    expect(h.abortCalls()).toBe(calls);
    expect(h.queue.job(job.id).status).toBe('CANCELLED');
    expect(String(h.projectFiles()[0]?.task_id)).toBe(h.queue.job(next.id).printRef);
    expect(h.projectFiles()).toHaveLength(1);
  });

  it('when the bridge restarts meanwhile, the job ends FAILED bridge_restarted and nothing starts by itself', async () => {
    const h = await harness({ abortTries: 6, abortRetryMs: 10_000 });
    h.failStartSent(true);
    h.failStartAborted(Infinity);
    const job = h.releasedJob();
    const other = h.releasedJob('other');
    h.confirmPlate();
    await waitFor(() => expect(countLines(h, 'The job could not be put back on hold')).toBe(1));
    expect(h.queue.job(job.id).status).toBe('UPLOADING');

    // The close ends the wait between the tries at once; the restart ends the job as before this change.
    h.failStartSent(false);
    h.failStartAborted(0);
    await h.restart();
    expect(h.queue.job(job.id)).toMatchObject({ status: 'FAILED', failureReason: 'bridge_restarted' });
    expect(h.queue.plate().state).toBe('unknown');
    h.fake.report(readyReport());
    await h.quiet();
    expect(h.queue.job(other.id).status).toBe('QUEUED');
    expect(h.starts).toHaveLength(1);
    expect(h.projectFiles()).toEqual([]);
  });
});

describe('after the send', () => {
  it('ends a start that no report shows as FAILED start_timeout; the plate stays occupied, nothing restarts', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    await sentTaskId(h);

    await waitFor(() => expect(h.queue.job(job.id).status).toBe('FAILED'));
    expect(h.queue.job(job.id).failureReason).toBe('start_timeout');
    expect(h.queue.plate().state).toBe('occupied');
    h.fake.report(readyReport());
    await h.quiet();
    expect(h.projectFiles()).toHaveLength(1);
    expect(h.uploads).toHaveLength(1);
  });

  it('leaves a start that the printer refused (FAIL) to the time limit; the plate stays occupied', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    await sentTaskId(h);
    const seq = String(h.projectFiles()[0]?.sequence_id);
    h.fake.report({
      print: { command: 'project_file', sequence_id: seq, result: 'FAIL', reason: 'ERROR STATE' },
    });

    await waitFor(() => expect(h.queue.job(job.id).failureReason).toBe('start_timeout'));
    expect(h.queue.plate().state).toBe('occupied');
    expect(h.lines).toContainEqual(
      expect.objectContaining({ msg: 'The printer did not confirm the start', code: 'conflict' }),
    );
  });

  it('runs one start when many calls come at once, and none while a start is under way', async () => {
    const h = await harness();
    const release = h.holdUploads();
    h.releasedJob('a');
    h.releasedJob('b');
    h.confirmPlate();
    await waitFor(() => expect(h.uploads).toHaveLength(1));
    for (let i = 0; i < 20; i += 1) {
      h.runner.poke();
      h.fake.report(readyReport());
    }
    await pause(100);
    expect(h.uploads).toHaveLength(1);

    release();
    await sentTaskId(h);
    await h.quiet();
    expect(h.uploads).toHaveLength(1);
    expect(h.projectFiles()).toHaveLength(1);
  });

  it('does not start a job again after a restart of the bridge while it is starting', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    await sentTaskId(h);

    await h.restart();
    h.fake.report(readyReport());
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('FAILED'));
    expect(h.queue.job(job.id).failureReason).toBe('start_timeout');
    await h.quiet();
    expect(h.projectFiles()).toHaveLength(1);
    expect(h.uploads).toHaveLength(1);
  });

  it('follows a printing job through a restart of the bridge and starts nothing else', async () => {
    const h = await harness();
    const job = h.releasedJob('a');
    h.releasedJob('b');
    h.confirmPlate();
    const taskId = await sentTaskId(h);
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('PRINTING'));

    await h.restart();
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    await pause(START_TIMEOUT_MS + 100);
    h.fake.report(readyReport({ gcode_state: 'FINISH', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('COMPLETED'));
    await h.quiet();
    expect(h.projectFiles()).toHaveLength(1);
    expect(h.queue.plate().state).toBe('occupied');
  });
});

describe('cancel and stop', () => {
  it('stops a printing job of the queue on cancel and ends it CANCELLED', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    const taskId = await sentTaskId(h);
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('PRINTING'));

    const cancelled = h.runner.cancel(job.id);
    await waitFor(() => expect(h.stops()).toHaveLength(1));
    h.fake.report(readyReport({ gcode_state: 'FAILED', task_id: taskId, print_error: 50348044 }));

    expect(await cancelled).toMatchObject({ status: 'CANCELLED', failureReason: null });
    await h.quiet();
    expect(h.stops()).toHaveLength(1);
    expect(h.queue.plate().state).toBe('occupied');
  });

  it('stops a starting job once the printer shows its print, and ends it CANCELLED', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    const taskId = await sentTaskId(h);

    expect(await h.runner.cancel(job.id)).toMatchObject({ status: 'STARTING', cancelRequested: true });
    // The printer does not show the print yet: there is nothing to stop. (Within the time limit of the start.)
    await pause(100);
    expect(h.stops()).toHaveLength(0);

    h.fake.report(readyReport({ gcode_state: 'PREPARE', task_id: taskId }));
    await waitFor(() => expect(h.stops()).toHaveLength(1));
    h.fake.report(readyReport({ gcode_state: 'FAILED', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('CANCELLED'));
    await h.quiet();
    expect(h.stops()).toHaveLength(1);
  });

  it('sends the stop of a cancel right after a reconnect that has not named the print state yet', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    const taskId = await sentTaskId(h);
    // The print began during the outage; the merged report still says IDLE, and the first report is partial.
    h.reconnectBeforePrintState();
    expect(h.control.awaitsPrintState()).toBe(true);
    expect(h.store.current().state).toBe('idle');

    const cancelled = h.runner.cancel(job.id);
    await waitFor(() => expect(h.stops()).toHaveLength(1));
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    await pause(60);
    // The printer still prints, and the person's stop is not repeated by the runner while it waits for the stop.
    expect(h.stops()).toHaveLength(1);
    h.fake.report(readyReport({ gcode_state: 'FAILED', task_id: taskId, print_error: 50348044 }));

    expect(await cancelled).toMatchObject({ status: 'CANCELLED', failureReason: null });
    await h.quiet();
    expect(h.stops()).toHaveLength(1);
    expect(h.queue.plate().state).toBe('occupied');
    expect(h.lines).toContainEqual(
      expect.objectContaining({
        msg: expect.stringContaining('before a report of this connection') as unknown,
      }),
    );
  });

  it('sends no stop for a cancel when this connection has named an idle state (a start the printer never showed)', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    await sentTaskId(h);
    h.reconnectBeforePrintState();
    h.fake.report(readyReport());
    await waitFor(() => expect(h.control.awaitsPrintState()).toBe(false));
    await waitFor(() => expect(h.queue.printerView()?.connected).toBe(true));

    expect(await h.runner.cancel(job.id)).toMatchObject({ status: 'STARTING', cancelRequested: true });
    await pause(100);
    expect(h.stops()).toHaveLength(0);
  });

  it('sends no stop for a job that cannot be printing: an upload, or a job already ended', async () => {
    const h = await harness();
    const release = h.holdUploads();
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('UPLOADING'));
    h.reconnectBeforePrintState();

    expect(await h.runner.cancel(job.id)).toMatchObject({ status: 'CANCELLED' });
    release();
    await h.quiet();
    expect(h.stops()).toHaveLength(0);
    expect(h.projectFiles()).toEqual([]);
    await expect(h.runner.cancel(job.id)).rejects.toMatchObject({ status: 409 });
    expect(h.stops()).toHaveLength(0);
  });

  it('sends one stop when the person also presses stop while the stop of the cancel is under way', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    const taskId = await sentTaskId(h);
    h.reconnectBeforePrintState();

    const cancelled = h.runner.cancel(job.id);
    await waitFor(() => expect(h.stops()).toHaveLength(1));
    const stopped = h.runner.stopPrinter();
    await pause(60);
    expect(h.stops()).toHaveLength(1);
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    await pause(60);
    h.fake.report(readyReport({ gcode_state: 'FAILED', task_id: taskId, print_error: 50348044 }));

    await expect(stopped).resolves.toMatchObject({ state: 'failed' });
    expect(await cancelled).toMatchObject({ status: 'CANCELLED' });
    await h.quiet();
    expect(h.stops()).toHaveLength(1);
  });

  it('ends a job CANCELLED when its upload is cancelled: nothing is sent', async () => {
    const h = await harness();
    const release = h.holdUploads();
    const job = h.releasedJob();
    h.confirmPlate();
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('UPLOADING'));

    expect(await h.runner.cancel(job.id)).toMatchObject({ status: 'CANCELLED' });
    release();
    await h.quiet();
    expect(h.projectFiles()).toEqual([]);
    expect(h.queue.plate().state).toBe('clear');
  });

  it('ends a job of the queue CANCELLED when the printer is stopped from the panel (POST /api/printer/stop)', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    const taskId = await sentTaskId(h);
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('PRINTING'));
    const app = testApp({}, h.log, createPrinterService({ source: h.store, plate: () => h.queue.plate() }), {
      queue: h.queue,
      control: h.control,
      runner: h.runner,
    });

    const stopped = app.request('/api/printer/stop', { method: 'POST', headers: as('panel') });
    await waitFor(() => expect(h.stops()).toHaveLength(1));
    h.fake.report(readyReport({ gcode_state: 'FAILED', task_id: taskId, print_error: 50348044 }));

    expect((await stopped).status).toBe(200);
    expect(h.queue.job(job.id)).toMatchObject({ status: 'CANCELLED', failureReason: null });
  });

  it('cancels through the route with a stop: POST /api/jobs/{id}/cancel', async () => {
    const h = await harness();
    const job = h.releasedJob();
    h.confirmPlate();
    const taskId = await sentTaskId(h);
    h.fake.report(readyReport({ gcode_state: 'RUNNING', task_id: taskId }));
    await waitFor(() => expect(h.queue.job(job.id).status).toBe('PRINTING'));
    const app = testApp({}, h.log, createPrinterService({ source: h.store, plate: () => h.queue.plate() }), {
      queue: h.queue,
      control: h.control,
      runner: h.runner,
    });

    const res = app.request(`/api/jobs/${job.id}/cancel`, { method: 'POST', headers: as('panel') });
    await waitFor(() => expect(h.stops()).toHaveLength(1));
    h.fake.report(readyReport({ gcode_state: 'FAILED', task_id: taskId }));

    const done = await res;
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ status: 'CANCELLED', cancel_requested: true });
  });
});
