// Entry point: configuration, logger, database, HTTP server with its WebSocket – and stopping them in order.

import { existsSync } from 'node:fs';
import { serve, type ServerType } from '@hono/node-server';
import { z } from 'zod';
import { de } from 'zod/locales';
import { createApp } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import type { Database } from './db/database.ts';
import { openBridgeDatabase } from './db/index.ts';
import { MigrationError } from './db/migrate.ts';
import { createLogger, type Logger } from './lib/log.ts';
import { createShutdown } from './lib/shutdown.ts';
import { createWebSocketServer } from './lib/websocket.ts';
import { isoNow } from './lib/time.ts';
import type { PrinterConnection } from './adapters/printer/connection.ts';
import { createSimulatedPrinterControl, type MockSlotControls } from './adapters/printer/control-mock.ts';
import { createFtpsUploader, type PrinterFileUploader } from './adapters/printer/ftps.ts';
import { createMockFtpsUploader } from './adapters/printer/ftps-mock.ts';
import { createMqttPrinterConnection } from './adapters/printer/mqtt.ts';
import { readRecording, type RecordedMessage } from './adapters/printer/recording.ts';
import { createPrinterReplay } from './adapters/printer/replay.ts';
import { createPrinterSimulation } from './adapters/printer/simulation.ts';
import { createGo2rtcConnector } from './adapters/camera/go2rtc.ts';
import { createMockNfcHardware, type MockNfcControls } from './adapters/nfc/mock.ts';
import { createPcscHardware } from './adapters/nfc/pcsc.ts';
import { createAppClient, type AppInventory } from './adapters/app/client.ts';
import { createFakeApp } from './adapters/app/fake.ts';
import { createNfcService, type NfcService } from './services/nfc/service.ts';
import { createCameraRelay } from './services/camera/relay.ts';
import {
  createPrinterControlService,
  createReadOnlyPrinterControl,
  type PrinterControlService,
} from './services/printer/control.ts';
import { createPrinterLive } from './services/printer/live.ts';
import { TRAY_READ_STATES } from './services/printer/model.ts';
import { createPrinterService } from './services/printer/snapshot.ts';
import type { PrinterStateSource } from './services/printer/source.ts';
import { createPrinterStateStore, type PrinterStateStore } from './services/printer/state.ts';
import { createJobFileStore } from './services/queue/files.ts';
import { createPreflightRechecker } from './services/queue/preflight-recheck.ts';
import { createSpoolService, type SpoolService } from './services/spools/service.ts';
import { createSlotService } from './services/slots/service.ts';
import { pollingSlotSource, slotSourceFromStore, type SlotSource } from './services/slots/source.ts';
import { controlHeldByLoadWindow, createSpoolLoadService } from './services/spool-load/service.ts';
import { createQueueRunner, type PrinterLook } from './services/queue/runner.ts';
import { createQueueService } from './services/queue/service.ts';
import {
  trackStickSpaceReports,
  watchSourceForQueue,
  wirePrinterStoreToQueue,
} from './services/queue/wiring.ts';
import { VERSION } from './version.ts';

/** How long stopping may take before the process exits anyway. systemd waits 90 s by default. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

function readConfig(): Config {
  // A `.env` in the working directory, if there is one. Variables that are already set keep their value.
  if (existsSync('.env')) process.loadEnvFile('.env');
  try {
    return loadConfig(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // Before there is a logger, and meant for the person who edits `.env`: plain text.
    console.error(error.message);
    process.exit(1);
  }
}

/** Opens the database and applies pending migrations. A database that does not fit the files stops the start. */
function openDatabase(dataDir: string, log: Logger): Database {
  try {
    const { db, applied } = openBridgeDatabase(dataDir);
    for (const migration of applied) {
      log.info('Applied migration', { version: migration.version, name: migration.name });
    }
    return db;
  } catch (error) {
    if (!(error instanceof MigrationError)) throw error;
    log.error('The database does not fit this version of the bridge', { err: error });
    process.exit(1);
  }
}

/** Stops accepting connections and resolves when the open requests are answered. */
function closeServer(server: ServerType): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    // Connections kept open by a browser without a request under way would hold the server open.
    if ('closeIdleConnections' in server) server.closeIdleConnections();
  });
}

const config = readConfig();
const log = createLogger({ level: config.logLevel });

// A fault nobody handled leaves the process in an unknown state: log it and let systemd start a fresh one.
process.on('uncaughtException', (err) => {
  log.error('Uncaught exception', { err });
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  log.error('Unhandled rejection', { err });
  process.exit(1);
});

// zod's built-in messages in the default language of the instance (zod itself is English). The schemas' own
// messages are translated per request (src/lib/openapi.ts).
if (config.defaultLanguage === 'de') z.config(de());

const db = openDatabase(config.dataDir, log);
// Opening the queue is what the rules ask for at a start: the plate is unknown until a person confirms it.
const queue = createQueueService({ db, log });
log.info('Queue opened', { plate: queue.plate().state, jobs: queue.jobs().length });
// The printer state: with real hardware the MQTT connection feeds the state store (reading only); with mock hardware
// the simulation, or the replay of a recording feeding the same store. The plate always comes from the queue.
/** Reads the recording the replay plays back. One that cannot be read stops the start. */
function loadRecording(path: string): RecordedMessage[] {
  try {
    return readRecording(path);
  } catch (error) {
    // The path is the person's own setting, not a secret; the error says what is wrong with the file.
    log.error('The recording for MOCK_PRINTER_RECORDING cannot be read', { path, err: error });
    process.exit(1);
  }
}

/** What the queue runner needs of the printer; `null` when the printer is read-only (the replay). */
type RunnerPrinter = { uploader: PrinterFileUploader; look: () => PrinterLook } | null;

function openPrinter(): {
  source: PrinterStateSource;
  store: PrinterStateStore | null;
  connection: PrinterConnection | null;
  control: PrinterControlService;
  watcher: { stop(): void } | null;
  runnerPrinter: RunnerPrinter;
  /** What the slot assignment reads of the slots. */
  slotSource: SlotSource;
  /** The replay: its slots are no printer's now, so the slot assignment neither follows them nor changes. */
  slotsReadOnly: boolean;
  /** The simulation: spools out of its AMS and into it. */
  slotMock: MockSlotControls | null;
} {
  const startedAt = isoNow();
  if (config.printer) {
    const store = createPrinterStateStore({ kind: 'printer', startedAt });
    const onEvent = wirePrinterStoreToQueue(store, queue, { log });
    const stickReportedAt = trackStickSpaceReports(store);
    const connection = createMqttPrinterConnection({ printer: config.printer, log, onEvent });
    connection.start();
    const control = createPrinterControlService({
      store,
      transport: connection,
      plate: () => queue.plate(),
      log,
    });
    const uploader = createFtpsUploader({ printer: config.printer, log });
    const look = () => ({ reading: store.current(), stickReportedAt: stickReportedAt() });
    return {
      source: store,
      store,
      connection,
      control,
      watcher: null,
      runnerPrinter: { uploader, look },
      slotSource: slotSourceFromStore(store),
      slotsReadOnly: false,
      slotMock: null,
    };
  }
  if (config.mockPrinter?.kind === 'replay') {
    const { recording, speed } = config.mockPrinter;
    const messages = loadRecording(recording);
    const store = createPrinterStateStore({ kind: 'replay', startedAt });
    const onEvent = wirePrinterStoreToQueue(store, queue, { log });
    const connection = createPrinterReplay({ messages, speed, onEvent });
    log.info('Replaying a printer recording', { messages: messages.length, speed });
    connection.start();
    return {
      source: store,
      store,
      connection,
      control: createReadOnlyPrinterControl(log),
      watcher: null,
      runnerPrinter: null,
      slotSource: slotSourceFromStore(store),
      slotsReadOnly: true,
      slotMock: null,
    };
  }
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation(),
    plate: () => queue.plate(),
    log,
  });
  // The queue watches the simulation as the control mock changes it, as it would watch the real printer; a print
  // the mock started is named by its task_id, as the P2S names it.
  const watcher = watchSourceForQueue(simulated.source, queue, { printRefOf: simulated.printRefOf });
  // The simulation has no stick report: the mock uploader takes every file.
  const look = () => ({ reading: simulated.source.current(), stickReportedAt: null });
  return {
    source: simulated.source,
    store: null,
    connection: null,
    control: simulated.control,
    watcher,
    runnerPrinter: { uploader: createMockFtpsUploader(), look },
    slotSource: pollingSlotSource(simulated.slots),
    slotsReadOnly: false,
    slotMock: simulated.slotControls,
  };
}
const {
  source: printerSource,
  store: printerStore,
  connection: printerConnection,
  control: printerControl,
  watcher: queueWatcher,
  runnerPrinter,
  slotSource,
  slotsReadOnly,
  slotMock,
} = openPrinter();
const printer = createPrinterService({
  source: printerSource,
  plate: () => {
    const { state, since, type } = queue.plate();
    return { state, since, type };
  },
});
/** The NFC reader (AP-30): PC/SC with real hardware, the mock reader with mock hardware; none when off. */
function openNfc(): { nfc: NfcService | null; nfcMock: MockNfcControls | null } {
  if (!config.nfc) return { nfc: null, nfcMock: null };
  const mock = config.mockHardware ? createMockNfcHardware() : null;
  const hardware = mock?.hardware ?? createPcscHardware({ log });
  const nfc = createNfcService({ hardware, readerMatch: config.nfc.readerMatch, log });
  // Never throws: without a reader or PC/SC the bridge runs on and reports none.
  nfc.start();
  return { nfc, nfcMock: mock?.controls ?? null };
}
const { nfc, nfcMock } = openNfc();
// The camera through the bridge (step 1.12): a relay to go2rtc for the one configured stream, if there is one.
const camera = config.camera
  ? createCameraRelay({ connect: createGo2rtcConnector(config.camera), log })
  : null;
/**
 * The app access and the spool copy (to-do `bridge-app-access`): the app at `APP_URL` with `APP_API_TOKEN`; with
 * mock hardware and without them a fake app in memory; otherwise off, and the bridge runs as before.
 */
function openSpools(): SpoolService {
  let app: AppInventory | null = null;
  let source: 'app' | 'fake' | null = null;
  if (config.app) {
    app = createAppClient(config.app);
    source = 'app';
  } else if (config.mockHardware) {
    app = createFakeApp().inventory;
    source = 'fake';
  }
  if (config.appMissing) {
    log.warn('App access is off: APP_URL and APP_API_TOKEN are both needed', { missing: config.appMissing });
  }
  const spools = createSpoolService({
    db,
    app,
    source,
    missingVariable: config.appMissing,
    syncIntervalMinutes: config.appSyncMinutes,
    log,
  });
  // Never throws: a failed refresh is recorded and logged, and the copy stays.
  spools.start();
  return spools;
}
const spools = openSpools();
// The spools in the slots (AP-33): kept in the database, watching the printer's reports from the start. Read-only in
// the replay: the watcher would release assignments for slots of a recording, and nothing may change them there.
const slots = createSlotService({
  db,
  source: slotSource,
  control: printerControl,
  spools,
  log,
  readOnly: slotsReadOnly,
});
slots.start();
// The load window after an NFC scan (AP-33, step 2): needs the reader, and slots that may change (not the replay).
// Started after the slot assignment, which has to see every report first.
const spoolLoad =
  nfc && !slotsReadOnly
    ? createSpoolLoadService({ nfc, source: slotSource, slots, spools, control: printerControl, log })
    : null;
spoolLoad?.start();
// Changes of the snapshot, the NFC events, the changes of the slot assignment and the load window over a WebSocket
// (step 1.10).
const live = createPrinterLive({ printer, log, nfc, slots, spoolLoad });
const jobFiles = createJobFileStore(config.dataDir);
// Automatically re-checks queued jobs when plate type, spools, nozzle, printer model or printer visibility change.
const preflightRechecker = createPreflightRechecker({
  queue,
  printer,
  store: printerStore,
  log,
  // A slot being read reports no filament for a while; a slot command of the control changes the trays, and so does
  // a load window from its slot on: wait.
  inFlux: () =>
    printerControl.busy() ||
    (spoolLoad?.inFlux() ?? false) ||
    (printerStore
      ?.state()
      .status?.slots.some(
        (slot) => slot.reading === true || (slot.state !== null && TRAY_READ_STATES.has(slot.state)),
      ) ??
      false),
});
// To the queue runner a load window that has its slot is a busy control: it takes no job and sends no start while
// the AMS reads that slot or the bridge sets it up, and looks again as for a slot write. The rules of the start stay
// the control's and the queue's.
const runnerControl = spoolLoad ? controlHeldByLoadWindow(printerControl, spoolLoad) : printerControl;
// The queue runner starts released jobs (AP-24). The replay is read-only: it starts nothing there.
const runner = runnerPrinter
  ? createQueueRunner({
      queue,
      control: runnerControl,
      uploader: runnerPrinter.uploader,
      files: jobFiles,
      printer: runnerPrinter.look,
      log,
      autostart: config.queueAutostart,
    })
  : null;
if (!runner) log.info('The queue runner is off: the replay of a recording is read-only');
const app = createApp(config, {
  log,
  printer,
  live,
  queue,
  jobFiles,
  control: printerControl,
  camera,
  runner,
  nfc,
  nfcMock,
  spools,
  slots,
  slotMock,
  spoolLoad,
});

const websocket = { server: createWebSocketServer() };
const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port, websocket }, (info) => {
  log.info('Listening', {
    version: VERSION,
    address: info.address,
    port: info.port,
    mock_hardware: config.mockHardware,
    camera: camera !== null,
    nfc: nfc !== null,
    app_access: spools.state().source,
  });
});

const shutdown = createShutdown({
  log,
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  steps: [
    // First: an open WebSocket would keep the HTTP server from closing.
    { name: 'live connections', run: () => live.close() },
    ...(camera ? [{ name: 'camera connections', run: () => camera.close() }] : []),
    // Before the HTTP server: a write request that waits for a tag holds its request open.
    ...(nfc ? [{ name: 'nfc reader', run: () => nfc.close() }] : []),
    // Before the HTTP server: a create or a link waiting for the app holds its request open.
    { name: 'app access', run: () => spools.close() },
    { name: 'http server', run: () => closeServer(server) },
    // Waits a moment for a slot that is being set up, so that its assignment is kept before the database closes.
    ...(spoolLoad ? [{ name: 'load window', run: () => spoolLoad.close() }] : []),
    { name: 'slot assignment', run: () => slots.stop() },
    ...(runner ? [{ name: 'queue runner', run: () => runner.close() }] : []),
    { name: 'preflight re-check', run: () => preflightRechecker.close() },
    ...(queueWatcher ? [{ name: 'queue printer watcher', run: () => queueWatcher.stop() }] : []),
    ...(printerConnection ? [{ name: 'printer connection', run: () => printerConnection.stop() }] : []),
    { name: 'database', run: () => db.close() },
  ],
});
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
