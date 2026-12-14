import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { createLogger, silentLogger, type LogFields, type Logger } from '../src/lib/log.ts';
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
    dataDir: './data',
    defaultLanguage: 'en',
    tokens: TEST_TOKENS,
    appOrigins: [APP_ORIGIN],
    logLevel: 'info',
    ...overrides,
  };
}

/** Request headers with the token of a kind; `admin` unless said otherwise. */
export function as(role: Role = 'admin', headers: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TEST_TOKENS[role]}`, ...headers };
}

/** The app with the test configuration. Logs nothing unless a logger is given. */
export function testApp(overrides: Partial<Config> = {}, log: Logger = silentLogger) {
  return createApp(testConfig(overrides), { log });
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
