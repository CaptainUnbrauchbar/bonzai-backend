import type { Config } from '../src/config.ts';

/** A configuration for tests: mock hardware, English by default. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    host: '127.0.0.1',
    port: 0,
    mockHardware: true,
    printer: null,
    dataDir: './data',
    defaultLanguage: 'en',
    ...overrides,
  };
}
