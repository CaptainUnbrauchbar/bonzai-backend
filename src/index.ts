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
import { createSimulatedPrinterControl } from './adapters/printer/control-mock.ts';
import { createMqttPrinterConnection } from './adapters/printer/mqtt.ts';
import { readRecording, type RecordedMessage } from './adapters/printer/recording.ts';
import { createPrinterReplay } from './adapters/printer/replay.ts';
import { createPrinterSimulation } from './adapters/printer/simulation.ts';
import { createGo2rtcConnector } from './adapters/camera/go2rtc.ts';
import { createCameraRelay } from './services/camera/relay.ts';
import {
  createPrinterControlService,
  createReadOnlyPrinterControl,
  type PrinterControlService,
} from './services/printer/control.ts';
import { createPrinterLive } from './services/printer/live.ts';
import { createPrinterService } from './services/printer/snapshot.ts';
import type { PrinterStateSource } from './services/printer/source.ts';
import { createPrinterStateStore } from './services/printer/state.ts';
import { createQueueService } from './services/queue/service.ts';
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

function openPrinter(): {
  source: PrinterStateSource;
  connection: PrinterConnection | null;
  control: PrinterControlService;
} {
  const startedAt = isoNow();
  if (config.printer) {
    const store = createPrinterStateStore({ kind: 'printer', startedAt });
    const connection = createMqttPrinterConnection({ printer: config.printer, log, onEvent: store.handle });
    connection.start();
    const control = createPrinterControlService({
      store,
      transport: connection,
      plate: () => queue.plate(),
      log,
    });
    return { source: store, connection, control };
  }
  if (config.mockPrinter?.kind === 'replay') {
    const { recording, speed } = config.mockPrinter;
    const messages = loadRecording(recording);
    const store = createPrinterStateStore({ kind: 'replay', startedAt });
    const connection = createPrinterReplay({ messages, speed, onEvent: store.handle });
    log.info('Replaying a printer recording', { messages: messages.length, speed });
    connection.start();
    return { source: store, connection, control: createReadOnlyPrinterControl(log) };
  }
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation(),
    plate: () => queue.plate(),
    log,
  });
  return { source: simulated.source, connection: null, control: simulated.control };
}
const { source: printerSource, connection: printerConnection, control: printerControl } = openPrinter();
const printer = createPrinterService({
  source: printerSource,
  plate: () => {
    const { state, since } = queue.plate();
    return { state, since, type: null };
  },
});
// Changes of the snapshot over a WebSocket (step 1.10).
const live = createPrinterLive({ printer, log });
// The camera through the bridge (step 1.12): a relay to go2rtc for the one configured stream, if there is one.
const camera = config.camera
  ? createCameraRelay({ connect: createGo2rtcConnector(config.camera), log })
  : null;
const app = createApp(config, { log, printer, live, control: printerControl, camera });

const websocket = { server: createWebSocketServer() };
const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port, websocket }, (info) => {
  log.info('Listening', {
    version: VERSION,
    address: info.address,
    port: info.port,
    mock_hardware: config.mockHardware,
    camera: camera !== null,
  });
});

const shutdown = createShutdown({
  log,
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  steps: [
    // First: an open WebSocket would keep the HTTP server from closing.
    { name: 'live connections', run: () => live.close() },
    ...(camera ? [{ name: 'camera connections', run: () => camera.close() }] : []),
    { name: 'http server', run: () => closeServer(server) },
    ...(printerConnection ? [{ name: 'printer connection', run: () => printerConnection.stop() }] : []),
    { name: 'database', run: () => db.close() },
  ],
});
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
