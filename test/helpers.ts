import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSimulatedPrinterControl } from '../src/adapters/printer/control-mock.ts';
import { createPrinterSimulation } from '../src/adapters/printer/simulation.ts';
import { createApp, type AppDeps } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { migrate } from '../src/db/migrate.ts';
import { createLogger, silentLogger, type LogFields, type Logger } from '../src/lib/log.ts';
import { createMockNfcHardware, type MockNfcControls } from '../src/adapters/nfc/mock.ts';
import { createNfcService, type NfcService } from '../src/services/nfc/service.ts';
import { createPrinterLive, type PrinterLive } from '../src/services/printer/live.ts';
import { createPrinterService } from '../src/services/printer/snapshot.ts';
import { createJobFileStore, type JobFileStore } from '../src/services/queue/files.ts';
import { createQueueService, type QueueService } from '../src/services/queue/service.ts';
import type { Role } from '../src/shared/roles.ts';

export const TEST_TOKENS: Record<Role, string> = {
  admin: 'test-admin-token-0123456789abcdefghij',
  panel: 'test-panel-token-0123456789abcdefghij',
  slicer: 'test-slicer-token-0123456789abcdefghi',
};

/** Origin of the app in the tests. */
export const APP_ORIGIN = 'https://app.example';

/** A configuration for tests: mock hardware, English by default. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    host: '127.0.0.1',
    port: 8787,
    mockHardware: true,
    printer: null,
    mockPrinter: { kind: 'simulation' },
    dataDir: './data',
    defaultLanguage: 'en',
    tokens: TEST_TOKENS,
    appOrigins: [APP_ORIGIN],
    camera: null,
    nfc: { readerMatch: 'PICC' },
    queueAutostart: true,
    app: null,
    appMissing: null,
    appSyncMinutes: 10,
    appSendBookings: false,
    endedJobFiles: { keep: 100, maxBytes: 20 * 1024 ** 3 },
    plug: null,
    logLevel: 'info',
    ...overrides,
  };
}

/** Request headers with the token of a kind; `admin` unless said otherwise. */
export function as(role: Role = 'admin', headers: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TEST_TOKENS[role]}`, ...headers };
}

/** An in-memory migrated queue service for tests. */
export function testQueue(log: Logger = silentLogger): QueueService {
  const db = openDatabase(':memory:');
  migrate(db);
  return createQueueService({ db, log });
}

/** The simulated printer as of its start at a fixed time, with an unknown plate. */
export function testPrinter(
  now: () => Date = () => new Date('2026-12-16T12:00:00Z'),
  plate: () => {
    state: 'clear' | 'occupied' | 'unknown';
    since: string;
    type: ReturnType<QueueService['plate']>['type'];
  } = () => ({
    state: 'unknown',
    since: '2026-12-16T11:59:00Z',
    type: null,
  }),
) {
  return createPrinterService({
    source: createPrinterSimulation({ now }),
    plate,
    now: () => '2026-12-16T12:00:00Z',
  });
}

/**
 * The NFC service on the mock reader, started: the reader is plugged in, no tag on it. Every tag placed counts as
 * placed by a person: neither the settle time after the reader came up nor the one after a tag was taken off
 * applies, which these tests would otherwise have to wait out.
 */
export function testNfc(log: Logger = silentLogger): { nfc: NfcService; mock: MockNfcControls } {
  const { hardware, controls } = createMockNfcHardware();
  const nfc = createNfcService({
    hardware,
    readerMatch: 'PICC',
    log,
    now: () => new Date('2026-12-18T12:00:00Z'),
    attachSettleMs: 0,
    returnSettleMs: 0,
  });
  nfc.start();
  return { nfc, mock: controls };
}

/** The app with the test configuration. Logs nothing unless a logger is given. */
export function testApp(
  overrides: Partial<Config> = {},
  log: Logger = silentLogger,
  printer?: AppDeps['printer'],
  extra: {
    live?: PrinterLive;
    control?: AppDeps['control'];
    tickets?: AppDeps['tickets'];
    camera?: AppDeps['camera'];
    queue?: QueueService;
    jobFiles?: JobFileStore;
    runner?: AppDeps['runner'];
    /** The app access; off unless given. */
    spools?: AppDeps['spools'];
    /** The slot assignment; none unless given (its routes answer 503). */
    slots?: AppDeps['slots'];
    /** The simulated AMS's controls; with the default control its own, with another control none unless given. */
    slotMock?: AppDeps['slotMock'];
    /** The load window; none unless given. */
    spoolLoad?: AppDeps['spoolLoad'];
    /** The print records; none unless given (`GET /api/history` answers 503). */
    history?: AppDeps['history'];
    /** The outbox; none unless given (`GET /api/outbox` answers 503). */
    outbox?: AppDeps['outbox'];
    /** The smart plug; none unless given. */
    plug?: AppDeps['plug'];
    /** The HMS texts; none unless given. */
    hms?: AppDeps['hms'];
    /** `null`: NFC off. Default: the mock reader (with its routes). */
    nfc?: { nfc: NfcService; mock: MockNfcControls | null } | null;
  } = {},
) {
  // Silent: tests of the log look at the lines of the request alone.
  const nfc = extra.nfc === undefined ? testNfc() : extra.nfc;
  const queue = extra.queue ?? testQueue(log);
  const resolvedPrinter =
    printer ??
    testPrinter(undefined, () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    });
  const live = extra.live ?? createPrinterLive({ printer: resolvedPrinter, log, nfc: nfc?.nfc ?? null });
  const simulated = extra.control
    ? null
    : createSimulatedPrinterControl({
        source: createPrinterSimulation({ now: () => new Date('2026-12-16T12:00:00Z') }),
        plate: () => queue.plate(),
        log,
        now: () => '2026-12-16T12:00:00Z',
      });
  const control = extra.control ?? simulated?.control;
  // Lazy folder creation: tests that never upload create nothing on disk.
  const jobFiles = extra.jobFiles ?? createJobFileStore(join(tmpdir(), 'bonzai-test-unused'));
  return createApp(testConfig(overrides), {
    log,
    printer: resolvedPrinter,
    live,
    control,
    queue,
    jobFiles,
    tickets: extra.tickets,
    camera: extra.camera,
    runner: extra.runner,
    nfc: nfc?.nfc ?? null,
    nfcMock: nfc?.mock ?? null,
    spools: extra.spools,
    slots: extra.slots,
    slotMock: extra.slotMock === undefined ? (simulated?.slotControls ?? null) : extra.slotMock,
    spoolLoad: extra.spoolLoad,
    history: extra.history,
    outbox: extra.outbox,
    plug: extra.plug,
    hms: extra.hms,
  });
}

/** A logger that keeps its lines, parsed, for tests that look at the log. */
export function capturingLogger(level: Config['logLevel'] = 'debug') {
  const lines: (LogFields & { level: string; msg: string })[] = [];
  const log = createLogger({
    level,
    write: (line) => lines.push(JSON.parse(line) as (typeof lines)[number]),
  });
  return { log, lines };
}
