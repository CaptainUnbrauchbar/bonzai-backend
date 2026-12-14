import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

const PRINTER = {
  PRINTER_HOST: 'printer.example',
  PRINTER_SERIAL: '00X00A000000000',
  PRINTER_ACCESS_CODE: '12345678',
};

function problemsOf(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error('loadConfig did not throw');
}

describe('loadConfig', () => {
  it('uses the defaults when only the printer is given', () => {
    expect(loadConfig(PRINTER)).toEqual({
      host: '127.0.0.1',
      port: 8787,
      mockHardware: false,
      printer: { host: 'printer.example', serial: '00X00A000000000', accessCode: '12345678' },
      dataDir: './data',
      defaultLanguage: 'en',
    });
  });

  it('needs no printer with MOCK_HARDWARE=true and does not read one', () => {
    expect(loadConfig({ MOCK_HARDWARE: 'true' }).printer).toBeNull();
    expect(loadConfig({ MOCK_HARDWARE: 'true', ...PRINTER }).printer).toBeNull();
  });

  it('reads the listen address, the port and the data folder', () => {
    const config = loadConfig({ ...PRINTER, HOST: '0.0.0.0', PORT: '9000', DATA_DIR: '/var/lib/bridge' });

    expect(config).toMatchObject({ host: '0.0.0.0', port: 9000, dataDir: '/var/lib/bridge' });
    expect(loadConfig({ ...PRINTER, DEFAULT_LANGUAGE: 'de' }).defaultLanguage).toBe('de');
  });

  it('names every printer variable that is missing', () => {
    expect(problemsOf({})).toEqual([
      'PRINTER_HOST: is required unless MOCK_HARDWARE=true',
      'PRINTER_SERIAL: is required unless MOCK_HARDWARE=true',
      'PRINTER_ACCESS_CODE: is required unless MOCK_HARDWARE=true',
    ]);
  });

  it('treats an empty value as not set', () => {
    expect(loadConfig({ ...PRINTER, PORT: '', HOST: '  ' })).toMatchObject({ host: '127.0.0.1', port: 8787 });
    expect(problemsOf({ ...PRINTER, PRINTER_SERIAL: '' })).toEqual([
      'PRINTER_SERIAL: is required unless MOCK_HARDWARE=true',
    ]);
  });

  it.each([
    ['PORT', 'abc', 'PORT: must be a whole number between 1 and 65535'],
    ['PORT', '70000', 'PORT: must be a whole number between 1 and 65535'],
    ['PORT', '80.5', 'PORT: must be a whole number between 1 and 65535'],
    ['MOCK_HARDWARE', 'yes', 'MOCK_HARDWARE: must be true or false'],
    ['DEFAULT_LANGUAGE', 'fr', 'DEFAULT_LANGUAGE: must be one of: en, de'],
    [
      'HOST',
      'http://127.0.0.1',
      'HOST: must be a host name or an IP address, without a scheme, a path or spaces',
    ],
    ['PRINTER_SERIAL', '00X/#', 'PRINTER_SERIAL: must consist of letters and digits only'],
    ['PRINTER_ACCESS_CODE', '1234 5678', 'PRINTER_ACCESS_CODE: must not contain spaces'],
  ])('rejects %s=%s', (name, value, problem) => {
    expect(problemsOf({ ...PRINTER, [name]: value })).toContain(problem);
  });

  it('reports all problems at once, in a message that is ready to print', () => {
    const error = (() => {
      try {
        loadConfig({ PORT: 'abc' });
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toBe(
      [
        'Invalid configuration:',
        '  - PORT: must be a whole number between 1 and 65535',
        '  - PRINTER_HOST: is required unless MOCK_HARDWARE=true',
        '  - PRINTER_SERIAL: is required unless MOCK_HARDWARE=true',
        '  - PRINTER_ACCESS_CODE: is required unless MOCK_HARDWARE=true',
      ].join('\n'),
    );
  });
});
