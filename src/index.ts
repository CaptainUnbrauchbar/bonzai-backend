// Entry point: configuration, logger, database, HTTP server with its WebSocket – and stopping them in order.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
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
import { createMockPrinterPower } from './adapters/printer/power-mock.ts';
import { createGo2rtcConnector } from './adapters/camera/go2rtc.ts';
import { createMockNfcHardware, type MockNfcControls } from './adapters/nfc/mock.ts';
import { createPcscHardware } from './adapters/nfc/pcsc.ts';
import { createAppClient, type AppDelivery, type AppInventory } from './adapters/app/client.ts';
import { createFakeApp } from './adapters/app/fake.ts';
import { HMS_CATALOGUE_FILE, loadHmsCatalogue } from './services/hms/catalogue.ts';
import { createNfcService, type NfcService } from './services/nfc/service.ts';
import { createCameraRelay } from './services/camera/relay.ts';
import { createUsageBookings, type UsageBookings } from './services/channel/bookings.ts';
import { createJobEvents } from './services/channel/events.ts';
import { createNoticeWatch, noticeHintsFrom } from './services/channel/notices.ts';
import { createProgressReporter } from './services/channel/progress.ts';
import { createPrintHistory } from './services/history/service.ts';
import { createMqttPlugTransport } from './adapters/plug/mqtt.ts';
import { createSimulatedPlugTransport } from './adapters/plug/simulation.ts';
import { plugTopics } from './adapters/plug/transport.ts';
import { createPrintEnergy, type PrintEnergy } from './services/plug/energy.ts';
import { createOffAfterPrint } from './services/plug/after-print.ts';
import { createPlugService } from './services/plug/service.ts';
import { createOutbox, signalReachable } from './services/outbox/service.ts';
import {
  createPrinterControlService,
  createReadOnlyPrinterControl,
  type PrinterControlService,
} from './services/printer/control.ts';
import { createHeatHoldFile, HEAT_HOLDS_FILE } from './services/printer/heat-holds.ts';
import { createPrinterLive } from './services/printer/live.ts';
import { createQueueRevision } from './services/queue/revision.ts';
import { watchSlotValues } from './services/printer/slot-resync.ts';
import { TRAY_READ_STATES } from './services/printer/model.ts';
import { createPrinterService } from './services/printer/snapshot.ts';
import type { PrinterStateSource } from './services/printer/source.ts';
import { watchFirmware } from './services/printer/firmware.ts';
import { createPrinterStateStore, type PrinterStateStore } from './services/printer/state.ts';
import { createJobFileStore } from './services/queue/files.ts';
import { createPreflightRechecker } from './services/queue/preflight-recheck.ts';
import { createSpoolService, type SpoolService } from './services/spools/service.ts';
import { createSlotService } from './services/slots/service.ts';
import { pollingSlotSource, slotSourceFromStore, type SlotSource } from './services/slots/source.ts';
import { controlHeldByLoadWindow, createSpoolLoadService } from './services/spool-load/service.ts';
import { createQueueRunner, type PrinterLook } from './services/queue/runner.ts';
import { createQueueService } from './services/queue/service.ts';
import { createJobFileRetention, hasStoredFile } from './services/retention/service.ts';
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
/**
 * The app access (to-do `bridge-app-access`): the app at `APP_URL` with `APP_API_TOKEN`; with mock hardware and
 * without them a fake app in memory; otherwise off, and the bridge runs as before.
 */
function openAppAccess(): {
  inventory: AppInventory | null;
  delivery: AppDelivery | null;
  source: 'app' | 'fake' | null;
} {
  if (config.app) {
    const client = createAppClient(config.app);
    return { inventory: client, delivery: client, source: 'app' };
  }
  if (config.mockHardware) {
    // It refuses a job event that does not fit contract 1, as the app does.
    const fake = createFakeApp({ checkChannel: true });
    return { inventory: fake.inventory, delivery: fake.delivery, source: 'fake' };
  }
  return { inventory: null, delivery: null, source: null };
}
const appAccess = openAppAccess();
if (config.appMissing) {
  log.warn('App access is off: APP_URL and APP_API_TOKEN are both needed', { missing: config.appMissing });
}
// The usage bookings read the app's answer to each booking the outbox delivers (AP-34); made below, with the outbox.
let usageBookings: UsageBookings | null = null;
// The outbox of events and usage bookings for the app (AP-27): delivers what waited from before a restart, and keeps
// entries waiting while the app access is off. Before the queue: the queue's opening may end a job already.
const outbox = createOutbox({
  db,
  log,
  delivery: appAccess.delivery,
  onDelivered: (entry, answer) => usageBookings?.answered(entry, answer),
  // The bookings' switch holds back those that wait from before as well: the brake against a double deduction.
  held: config.appSendBookings ? [] : ['booking'],
});
outbox.start();
/**
 * The spool copy, before the usage bookings (a booking's answer writes it): every request of it that reaches the app
 * also lets the waiting outbox entries go at once.
 */
function openSpools(): SpoolService {
  const spools = createSpoolService({
    db,
    app: appAccess.inventory ? signalReachable(appAccess.inventory, () => outbox.appReachable(), log) : null,
    source: appAccess.source,
    missingVariable: config.appMissing,
    syncIntervalMinutes: config.appSyncMinutes,
    log,
  });
  // Never throws: a failed refresh is recorded and logged, and the copy stays.
  spools.start();
  return spools;
}
const spools = openSpools();
// What a print took per spool (AP-34): computed when its record ends and kept on it; sent as bookings only with
// APP_SEND_BOOKINGS=true and app access (off by default: contract 1, section 5.1).
usageBookings = createUsageBookings({
  db,
  log,
  outbox,
  spools,
  send: config.appSendBookings && appAccess.delivery !== null,
});
const bookings = usageBookings;
// The print records (AP-27) follow the queue's changes inside its transactions, from its opening on; a record that
// ends tells the usage bookings in the same savepoint.
// The energy of a print from the smart plug (AP-44) is noted from a record's beginning to its end; the meter comes
// with the plug, further down.
let printEnergy: PrintEnergy | null = null;
const history = createPrintHistory({
  db,
  log,
  onRecordBegun: (recordId, at) => printEnergy?.recordBegun(recordId, at),
  onRecordEnded: (record) => {
    printEnergy?.recordEnded(record);
    bookings.recordEnded(record);
  },
});
// The job events for the app (AP-27, contract 1 of the channel), in the queue's transactions before the print records,
// so that a job's end event goes into the outbox ahead of the bookings of its print; off without app access, so that
// nothing piles up for an app that is not there.
const jobEvents = appAccess.delivery
  ? createJobEvents({
      db,
      log,
      outbox,
      // A job's end event is written before its record ends: with the energy as the record will end with it.
      recordOf: (jobId) => {
        const record = history.byJob(jobId);
        return printEnergy ? printEnergy.withEnergy(record) : record;
      },
    })
  : null;
// The uploaded files and thumbnails under DATA_DIR. A job whose file is gone cannot be queued again.
const jobFiles = createJobFileStore(config.dataDir);
// Opening the queue is what the rules ask for at a start: the plate is unknown until a person confirms it.
const queue = createQueueService({
  db,
  log,
  onJobSaved: jobEvents
    ? (before, after) => {
        jobEvents.jobSaved(before, after);
        history.jobSaved(before, after);
      }
    : history.jobSaved,
  onJobDeleted: jobEvents?.jobDeleted,
  fileAvailable: (filePath) => hasStoredFile(jobFiles, filePath),
});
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

/**
 * The simulated plug, once it exists (mock hardware): the simulated printer follows it – off, it is gone as at a power
 * cut; on, it boots and reports again (./adapters/printer/power-mock.ts). On until the plug says otherwise.
 */
let simulatedPlug: { readonly on: boolean } | null = null;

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
    watchFirmware(store, log);
    const onEvent = wirePrinterStoreToQueue(store, queue, { log });
    const stickReportedAt = trackStickSpaceReports(store);
    const connection = createMqttPrinterConnection({ printer: config.printer, log, onEvent });
    connection.start();
    const control = createPrinterControlService({
      store,
      transport: connection,
      plate: () => queue.plate(),
      queueActive: () => queue.activeJob() !== null,
      // A heater the bridge switched on stays limited to 30 minutes across a restart.
      heatHolds: createHeatHoldFile(join(config.dataDir, HEAT_HOLDS_FILE), log),
      // The slot assignment is made after the control (it uses it); a start calls this long after both exist.
      assignedSlots: () => slots.assignedProfiles(),
      keepKProfile: (address, caliIdx, nozzle) => slots.keepKProfile(address, caliIdx, nozzle),
      log,
    });
    // Says so and asks again when the reports of a connection do not carry the slot values.
    watchSlotValues({ store, transport: connection, log });
    const uploader = createFtpsUploader({ printer: config.printer, log });
    const look = () => ({ reading: store.current(), stickReportedAt: stickReportedAt() });
    return {
      source: store,
      store,
      connection,
      control,
      // Its watch for a printer that has gone quiet (`wirePrinterStoreToQueue`) ends with the shutdown.
      watcher: onEvent,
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
    watchFirmware(store, log);
    const onEvent = wirePrinterStoreToQueue(store, queue, { log });
    const connection = createPrinterReplay({ messages, speed, onEvent });
    log.info('Replaying a printer recording', { messages: messages.length, speed });
    connection.start();
    return {
      source: store,
      store,
      connection,
      control: createReadOnlyPrinterControl(log),
      watcher: onEvent,
      runnerPrinter: null,
      slotSource: slotSourceFromStore(store),
      slotsReadOnly: true,
      slotMock: null,
    };
  }
  const power = createMockPrinterPower({ plugOn: () => simulatedPlug?.on ?? true });
  const simulated = createSimulatedPrinterControl({
    source: power.source,
    plate: () => queue.plate(),
    queueActive: () => queue.activeJob() !== null,
    log,
  });
  // A power cut takes what ran on the printer with it.
  power.onPowerCut(() => simulated.powerCut());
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
// What the printer's codes mean (AP-43): read once from the data folder, where `npm run hms:fetch` puts it.
const hms = loadHmsCatalogue(join(config.dataDir, HMS_CATALOGUE_FILE), log);
const printer = createPrinterService({
  source: printerSource,
  plate: () => {
    const { state, since, type } = queue.plate();
    return { state, since, type };
  },
  hms,
  defaultLanguage: config.defaultLanguage,
  // The OrcaSlicer preset of the spool in each slot (AP-37), for the plug-in.
  slicerPresets: () => slots.slicerPresets(),
  // The spools' tag ids for the release pre-flight: from the slot details, never in the snapshot.
  slots: () => slotSource.current()?.slots,
  // What is left on the spools in the slots, for the pre-flight's low-filament warning: from the copy of the app's
  // spools, never in the snapshot.
  spoolRemaining: () => slots.spoolRemaining(),
});
// Running prints and prints from the printer's screen for the print records. The replay's prints are no printer's now.
const stopHistory = history.watch({
  queue,
  reading: () => printerSource.current(),
  foreignPrints: !slotsReadOnly,
});
// The progress of a request's running job for the app (AP-47): direct calls, never queued; off without app access.
const progress = appAccess.delivery
  ? createProgressReporter({
      queue,
      reading: () => printerSource.current(),
      delivery: appAccess.delivery,
      gate: {
        open: () => outbox.status().gate.state === 'open',
        ask: () => outbox.askGate(),
        onOpen: (listener) => outbox.onGateOpened(listener),
        limits: () => outbox.limits(),
      },
      log,
    })
  : null;
progress?.start();
// The notices for push messages (AP-40): a finished print, a pause, an HMS error, into the outbox with a time to live;
// off without app access and in the replay, whose prints are no printer's now.
const noticeHints =
  appAccess.delivery && !slotsReadOnly && printerStore ? noticeHintsFrom(printerStore) : null;
const notices =
  appAccess.delivery && !slotsReadOnly
    ? createNoticeWatch({
        db,
        log,
        outbox,
        queue,
        reading: () => printerSource.current(),
        hms,
        hints: noticeHints ?? undefined,
      })
    : null;
notices?.start();
// The queue's revision for the live feed's `queue` messages (to-do live-queue-message): read only after the queue
// told of a change, and only while a client of the queue is connected.
const queueRevision = createQueueRevision({ db, queue });
// The printer's smart plug (AP-44): through the MQTT bridge on the server that owns it (bruno never connects to the
// plug itself), or the simulated plug with mock hardware; none without PLUG_MQTT_URL.
const plugConfig = config.plug;
const plug = plugConfig
  ? createPlugService({
      transport: (onEvent) => {
        const connection = plugConfig.connection;
        if (connection.kind === 'mqtt') {
          return createMqttPlugTransport({
            url: connection.url,
            username: connection.username,
            password: connection.password,
            topics: plugTopics(connection.topicPrefix, connection.bridgeStatusTopic),
            log,
            onEvent,
          });
        }
        const simulatedTransport = createSimulatedPlugTransport({
          topics: plugTopics('sem6000/printer', 'sem6000/bridge/status'),
          onEvent,
          load: () => {
            const reading = printerSource.current();
            // Booting (or its connection gone): it draws what an idle printer draws.
            if (!reading.connection.reachable) return 'idle';
            if (reading.state === 'preparing' || reading.state === 'printing') return 'printing';
            const heating =
              (reading.temperatures.nozzle.target ?? 0) > 0 || (reading.temperatures.bed.target ?? 0) > 0;
            return heating ? 'heating' : 'idle';
          },
        });
        simulatedPlug = simulatedTransport;
        return simulatedTransport;
      },
      topics:
        plugConfig.connection.kind === 'mqtt'
          ? plugTopics(plugConfig.connection.topicPrefix, plugConfig.connection.bridgeStatusTopic)
          : plugTopics('sem6000/printer', 'sem6000/bridge/status'),
      simulated: plugConfig.connection.kind === 'simulation',
      queue,
      reading: () => printerSource.current(),
      autoOffMinutes: plugConfig.autoOffMinutes,
      log,
    })
  : null;
plug?.start();
printEnergy = plug ? createPrintEnergy({ db, log, plug, eurPerKwh: plugConfig?.eurPerKwh ?? null }) : null;
printEnergy?.start();
// Power off after the print (AP-44, the owner's decision of 2026-12-19): a job's own switch, only with a plug.
const offAfterPrint = plug
  ? createOffAfterPrint({ queue, plug, reading: () => printerSource.current(), log })
  : null;
offAfterPrint?.start();
// Changes of the snapshot, the NFC events, the changes of the slot assignment, the load window, the queue's revision
// and the plug over a WebSocket (step 1.10).
const live = createPrinterLive({ printer, log, nfc, slots, spoolLoad, queue: queueRevision, plug });
// Automatically re-checks queued jobs when plate type, spools, nozzle, printer model or printer visibility change.
const preflightRechecker = createPreflightRechecker({
  queue,
  printer,
  store: printerStore,
  // A booking, a weighing or an assignment changes what is left on a slot's spool; no printer report tells of it.
  spoolChanges: (listener) => slots.subscribe(() => listener()),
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
      spools: () => printer.spools(),
      log,
      autostart: config.queueAutostart,
    })
  : null;
if (!runner) log.info('The queue runner is off: the replay of a recording is read-only');
// The files of ended jobs beyond ENDED_JOB_FILES_KEEP and ENDED_JOB_FILES_MAX_GIB go: now and every hour.
const retention = createJobFileRetention({
  queue,
  db,
  files: jobFiles,
  limits: config.endedJobFiles,
  log,
  // A removed file shows as `has_file: false`, which no change of the queue tells the live feed.
  onRemoved: () => queueRevision.touch(),
});
retention.start();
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
  history,
  outbox,
  plug,
  hms,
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
    plug: plugConfig?.connection.kind ?? 'off',
    app_access: spools.state().source,
  });
});

const shutdown = createShutdown({
  log,
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  steps: [
    // First: an open WebSocket would keep the HTTP server from closing.
    { name: 'live connections', run: () => live.close() },
    { name: 'queue revision', run: () => queueRevision.stop() },
    ...(plug
      ? [
          {
            name: 'smart plug',
            run: () => {
              offAfterPrint?.close();
              printEnergy?.stop();
              return plug.close();
            },
          },
        ]
      : []),
    ...(camera ? [{ name: 'camera connections', run: () => camera.close() }] : []),
    // Before the HTTP server: a write request that waits for a tag holds its request open.
    ...(nfc ? [{ name: 'nfc reader', run: () => nfc.close() }] : []),
    // A snapshot under way is cut off; it is never sent again.
    ...(progress ? [{ name: 'progress', run: () => progress.stop() }] : []),
    ...(notices
      ? [
          {
            name: 'notices',
            run: () => {
              notices.stop();
              noticeHints?.stop();
            },
          },
        ]
      : []),
    // The delivery under way is cut off; its entry goes again with the same key after the restart.
    { name: 'outbox', run: () => outbox.stop() },
    // Before the HTTP server: a create or a link waiting for the app holds its request open.
    { name: 'app access', run: () => spools.close() },
    { name: 'http server', run: () => closeServer(server) },
    // Waits a moment for a slot that is being set up, so that its assignment is kept before the database closes.
    ...(spoolLoad ? [{ name: 'load window', run: () => spoolLoad.close() }] : []),
    { name: 'slot assignment', run: () => slots.stop() },
    ...(runner ? [{ name: 'queue runner', run: () => runner.close() }] : []),
    { name: 'job file retention', run: () => retention.stop() },
    { name: 'preflight re-check', run: () => preflightRechecker.close() },
    // While the connection is still open: a heater the bridge switched on goes off with it (or stays held in the file).
    { name: 'held heaters', run: () => printerControl.releaseHeat() },
    ...(queueWatcher ? [{ name: 'queue printer watcher', run: () => queueWatcher.stop() }] : []),
    ...(printerConnection ? [{ name: 'printer connection', run: () => printerConnection.stop() }] : []),
    { name: 'print records', run: () => stopHistory() },
    { name: 'database', run: () => db.close() },
  ],
});
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
