import { createSimulatedPrinterControl } from '../src/adapters/printer/control-mock.ts';
import { createPrinterSimulation } from '../src/adapters/printer/simulation.ts';
import { createApp, type AppDeps } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { createLogger, silentLogger, type LogFields, type Logger } from '../src/lib/log.ts';
import { createPrinterLive, type PrinterLive } from '../src/services/printer/live.ts';
import { createPrinterService } from '../src/services/printer/snapshot.ts';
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
    logLevel: 'info',
    ...overrides,
  };
}

/** Request headers with the token of a kind; `admin` unless said otherwise. */
export function as(role: Role = 'admin', headers: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TEST_TOKENS[role]}`, ...headers };
}

/** The simulated printer as of its start at a fixed time, with an unknown plate. */
export function testPrinter(now: () => Date = () => new Date('2026-12-16T12:00:00Z')) {
  return createPrinterService({
    source: createPrinterSimulation({ now }),
    plate: () => ({ state: 'unknown', since: '2026-12-16T11:59:00Z', type: null }),
    now: () => '2026-12-16T12:00:00Z',
  });
}

/** The app with the test configuration. Logs nothing unless a logger is given. */
export function testApp(
  overrides: Partial<Config> = {},
  log: Logger = silentLogger,
  printer: AppDeps['printer'] = testPrinter(),
  extra: {
    live?: PrinterLive;
    control?: AppDeps['control'];
    tickets?: AppDeps['tickets'];
    camera?: AppDeps['camera'];
  } = {},
) {
  const live = extra.live ?? createPrinterLive({ printer, log });
  const control =
    extra.control ??
    createSimulatedPrinterControl({
      source: createPrinterSimulation({ now: () => new Date('2026-12-16T12:00:00Z') }),
      plate: () => printer.snapshot().plate,
      log,
      now: () => '2026-12-16T12:00:00Z',
    }).control;
  return createApp(testConfig(overrides), {
    log,
    printer,
    live,
    control,
    tickets: extra.tickets,
    camera: extra.camera,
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
