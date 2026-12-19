import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

const TOKENS = {
  ADMIN_TOKEN: 'admin-token-0123456789abcdefghijklmn',
  PANEL_TOKEN: 'panel-token-0123456789abcdefghijklmn',
  SLICER_TOKEN: 'slicer-token-0123456789abcdefghijklm',
};

const PRINTER = {
  ...TOKENS,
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
      mockPrinter: null,
      dataDir: './data',
      defaultLanguage: 'en',
      tokens: {
        admin: TOKENS.ADMIN_TOKEN,
        panel: TOKENS.PANEL_TOKEN,
        slicer: TOKENS.SLICER_TOKEN,
      },
      appOrigins: [],
      camera: { url: 'http://127.0.0.1:1984', streams: { '1080p': 'printer', '720p': 'printer_720p' } },
      nfc: { readerMatch: 'PICC' },
      queueAutostart: true,
      app: null,
      appMissing: null,
      appSyncMinutes: 10,
      appSendBookings: false,
      endedJobFiles: { keep: 100, maxBytes: 20 * 1024 ** 3 },
      plug: null,
      logLevel: 'info',
    });
  });

  it('has a smart plug through the MQTT bridge with PLUG_MQTT_URL, with the default topics', () => {
    expect(loadConfig({ ...PRINTER, PLUG_MQTT_URL: 'mqtt://127.0.0.1:1883' }).plug).toEqual({
      connection: {
        kind: 'mqtt',
        url: 'mqtt://127.0.0.1:1883',
        username: null,
        password: null,
        topicPrefix: 'sem6000/printer',
        bridgeStatusTopic: 'sem6000/bridge/status',
      },
      autoOffMinutes: null,
      eurPerKwh: null,
    });
  });

  it('takes the plug’s topics, login, automatic off and price when given', () => {
    expect(
      loadConfig({
        ...PRINTER,
        PLUG_MQTT_URL: 'mqtts://broker.example:8883',
        PLUG_TOPIC_PREFIX: 'plugs/printer',
        PLUG_BRIDGE_STATUS_TOPIC: 'plugs/bridge/status',
        PLUG_MQTT_USERNAME: 'bruno',
        PLUG_MQTT_PASSWORD: 'secret pass',
        PLUG_AUTO_OFF_MINUTES: '30',
        PLUG_EUR_PER_KWH: '0.32',
      }).plug,
    ).toEqual({
      connection: {
        kind: 'mqtt',
        url: 'mqtts://broker.example:8883',
        username: 'bruno',
        password: 'secret pass',
        topicPrefix: 'plugs/printer',
        bridgeStatusTopic: 'plugs/bridge/status',
      },
      autoOffMinutes: 30,
      eurPerKwh: 0.32,
    });
  });

  it('has the simulated plug with MOCK_HARDWARE=true, also without PLUG_MQTT_URL, and never the real one', () => {
    expect(loadConfig({ ...TOKENS, MOCK_HARDWARE: 'true' }).plug).toEqual({
      connection: { kind: 'simulation' },
      autoOffMinutes: null,
      eurPerKwh: null,
    });
    expect(
      loadConfig({ ...TOKENS, MOCK_HARDWARE: 'true', PLUG_MQTT_URL: 'mqtt://127.0.0.1:1883' }).plug
        ?.connection,
    ).toEqual({ kind: 'simulation' });
  });

  it.each([
    'http://127.0.0.1:1883',
    'mqtt://user:pass@127.0.0.1:1883',
    'mqtt://127.0.0.1:1883/topic',
    '127.0.0.1:1883',
    'mqtt://',
  ])('rejects PLUG_MQTT_URL=%s', (value) => {
    expect(problemsOf({ ...PRINTER, PLUG_MQTT_URL: value })).toEqual([
      'PLUG_MQTT_URL: must be the address of the MQTT broker such as mqtt://127.0.0.1:1883 (or mqtts://), without credentials or a path',
    ]);
  });

  it.each(['sem6000/#', 'sem6000/+/state', '/sem6000', 'sem6000/', 'sem 6000', 'a//b'])(
    'rejects the topic %s',
    (value) => {
      expect(problemsOf({ ...PRINTER, PLUG_TOPIC_PREFIX: value, PLUG_BRIDGE_STATUS_TOPIC: value })).toEqual([
        'PLUG_TOPIC_PREFIX: must be an MQTT topic without + or #, spaces, or a / at the start or end',
        'PLUG_BRIDGE_STATUS_TOPIC: must be an MQTT topic without + or #, spaces, or a / at the start or end',
      ]);
    },
  );

  it('rejects a plug password without a user name, a bad automatic off and a bad price', () => {
    expect(
      problemsOf({
        ...PRINTER,
        PLUG_MQTT_URL: 'mqtt://127.0.0.1:1883',
        PLUG_MQTT_PASSWORD: 'secret',
        PLUG_AUTO_OFF_MINUTES: '4',
        PLUG_EUR_PER_KWH: '-1',
      }),
    ).toEqual([
      'PLUG_AUTO_OFF_MINUTES: must be a whole number of minutes between 5 and 1440',
      'PLUG_EUR_PER_KWH: must be a price in euros per kWh between 0 and 10, such as 0.32',
      'PLUG_MQTT_PASSWORD: needs PLUG_MQTT_USERNAME',
    ]);
    expect(problemsOf({ ...PRINTER, PLUG_AUTO_OFF_MINUTES: '1441' })).toEqual([
      'PLUG_AUTO_OFF_MINUTES: must be a whole number of minutes between 5 and 1440',
    ]);
  });

  it('sends no bookings unless APP_SEND_BOOKINGS=true', () => {
    expect(loadConfig({ ...PRINTER, APP_SEND_BOOKINGS: 'true' }).appSendBookings).toBe(true);
    expect(loadConfig({ ...PRINTER, APP_SEND_BOOKINGS: 'false' }).appSendBookings).toBe(false);
    expect(loadConfig({ ...PRINTER, APP_SEND_BOOKINGS: '' }).appSendBookings).toBe(false);
    expect(problemsOf({ ...PRINTER, APP_SEND_BOOKINGS: 'yes' })).toEqual([
      'APP_SEND_BOOKINGS: must be true or false',
    ]);
  });

  it('keeps the files of the newest 100 ended jobs, up to 20 GiB, unless told otherwise', () => {
    expect(
      loadConfig({ ...PRINTER, ENDED_JOB_FILES_KEEP: '0', ENDED_JOB_FILES_MAX_GIB: '1' }).endedJobFiles,
    ).toEqual({ keep: 0, maxBytes: 1024 ** 3 });
    expect(
      loadConfig({ ...PRINTER, ENDED_JOB_FILES_KEEP: '10000', ENDED_JOB_FILES_MAX_GIB: '10000' })
        .endedJobFiles,
    ).toEqual({ keep: 10000, maxBytes: 10000 * 1024 ** 3 });
    expect(
      loadConfig({ ...PRINTER, ENDED_JOB_FILES_KEEP: '', ENDED_JOB_FILES_MAX_GIB: '' }).endedJobFiles,
    ).toEqual({ keep: 100, maxBytes: 20 * 1024 ** 3 });
  });

  it.each(['-1', '10001', '2.5', 'all'])('rejects ENDED_JOB_FILES_KEEP=%s', (value) => {
    expect(problemsOf({ ...PRINTER, ENDED_JOB_FILES_KEEP: value })).toEqual([
      'ENDED_JOB_FILES_KEEP: must be a whole number of jobs between 0 and 10000',
    ]);
  });

  it.each(['0', '10001', '0.5', 'lots'])('rejects ENDED_JOB_FILES_MAX_GIB=%s', (value) => {
    expect(problemsOf({ ...PRINTER, ENDED_JOB_FILES_MAX_GIB: value })).toEqual([
      'ENDED_JOB_FILES_MAX_GIB: must be a whole number of GiB between 1 and 10000',
    ]);
  });

  it('lets the queue start jobs unless QUEUE_AUTOSTART=false', () => {
    expect(loadConfig({ ...PRINTER, QUEUE_AUTOSTART: 'false' }).queueAutostart).toBe(false);
    expect(loadConfig({ ...PRINTER, QUEUE_AUTOSTART: 'true' }).queueAutostart).toBe(true);
    expect(loadConfig({ ...PRINTER, QUEUE_AUTOSTART: '' }).queueAutostart).toBe(true);
    expect(problemsOf({ ...PRINTER, QUEUE_AUTOSTART: 'no' })).toEqual([
      'QUEUE_AUTOSTART: must be true or false',
    ]);
  });

  it('needs no printer with MOCK_HARDWARE=true and does not read one', () => {
    expect(loadConfig({ ...TOKENS, MOCK_HARDWARE: 'true' }).printer).toBeNull();
    expect(loadConfig({ MOCK_HARDWARE: 'true', ...PRINTER }).printer).toBeNull();
  });

  it('simulates the printer with mock hardware unless a replay is asked for', () => {
    const mock = { ...TOKENS, MOCK_HARDWARE: 'true' };

    expect(loadConfig(mock).mockPrinter).toEqual({ kind: 'simulation' });
    expect(
      loadConfig({ ...mock, MOCK_PRINTER: 'replay', MOCK_PRINTER_RECORDING: 'rec.ndjson.gz' }).mockPrinter,
    ).toEqual({ kind: 'replay', recording: 'rec.ndjson.gz', speed: 1 });
    expect(
      loadConfig({ ...mock, MOCK_PRINTER: 'replay', MOCK_PRINTER_RECORDING: 'r', MOCK_PRINTER_SPEED: '10' })
        .mockPrinter,
    ).toMatchObject({ speed: 10 });
    expect(loadConfig({ ...PRINTER, MOCK_PRINTER: 'replay' }).mockPrinter).toBeNull();
  });

  it('names what is wrong with the mock printer', () => {
    const mock = { ...TOKENS, MOCK_HARDWARE: 'true' };

    expect(problemsOf({ ...mock, MOCK_PRINTER: 'replay' })).toEqual([
      'MOCK_PRINTER_RECORDING: is required with MOCK_PRINTER=replay',
    ]);
    expect(problemsOf({ ...mock, MOCK_PRINTER: 'recording' })).toEqual([
      'MOCK_PRINTER: must be simulation or replay',
    ]);
    for (const speed of ['0', '-1', 'fast', '5000']) {
      expect(problemsOf({ ...mock, MOCK_PRINTER_SPEED: speed })).toEqual([
        'MOCK_PRINTER_SPEED: must be a number greater than 0 and at most 1000',
      ]);
    }
  });

  it('reads the listen address, the port and the data folder', () => {
    const config = loadConfig({ ...PRINTER, HOST: '0.0.0.0', PORT: '9000', DATA_DIR: '/var/lib/bridge' });

    expect(config).toMatchObject({ host: '0.0.0.0', port: 9000, dataDir: '/var/lib/bridge' });
    expect(loadConfig({ ...PRINTER, DEFAULT_LANGUAGE: 'de' }).defaultLanguage).toBe('de');
  });

  it('names every printer variable that is missing', () => {
    expect(problemsOf(TOKENS)).toEqual([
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
    ['LOG_LEVEL', 'verbose', 'LOG_LEVEL: must be one of: debug, info, warn, error'],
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
        loadConfig({ ...TOKENS, PORT: 'abc' });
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

describe('loadConfig: tokens', () => {
  it('requires all three', () => {
    expect(problemsOf({ MOCK_HARDWARE: 'true' })).toEqual([
      'ADMIN_TOKEN: is required',
      'PANEL_TOKEN: is required',
      'SLICER_TOKEN: is required',
    ]);
  });

  it.each(['short', 'with a space in it, but long enough otherwise'])('rejects "%s"', (value) => {
    expect(problemsOf({ ...PRINTER, PANEL_TOKEN: value })).toEqual([
      'PANEL_TOKEN: must have at least 32 characters and no spaces',
    ]);
  });

  it('rejects the same token for two kinds of caller', () => {
    expect(problemsOf({ ...PRINTER, SLICER_TOKEN: TOKENS.ADMIN_TOKEN })).toEqual([
      'SLICER_TOKEN: must differ from ADMIN_TOKEN',
    ]);
  });
});

describe('loadConfig: origins of the app', () => {
  it('reads a comma-separated list and normalises each origin', () => {
    const config = loadConfig({ ...PRINTER, APP_ORIGINS: ' https://App.example/ , http://localhost:5174' });

    expect(config.appOrigins).toEqual(['https://app.example', 'http://localhost:5174']);
  });

  it.each(['app.example', 'https://app.example/app', 'ftp://app.example', 'https://app.example, nonsense'])(
    'rejects "%s"',
    (value) => {
      expect(problemsOf({ ...PRINTER, APP_ORIGINS: value })).toEqual([
        'APP_ORIGINS: must be a comma-separated list of origins such as https://app.example or ' +
          'http://localhost:5174, without a path',
      ]);
    },
  );
});

describe('loadConfig: NFC', () => {
  it('watches the reader whose name contains PICC unless told otherwise', () => {
    expect(loadConfig(PRINTER).nfc).toEqual({ readerMatch: 'PICC' });
    expect(loadConfig({ ...TOKENS, MOCK_HARDWARE: 'true' }).nfc).toEqual({ readerMatch: 'PICC' });
    expect(loadConfig({ ...PRINTER, NFC_READER_MATCH: 'CL Reader PICC' }).nfc).toEqual({
      readerMatch: 'CL Reader PICC',
    });
    expect(loadConfig({ ...PRINTER, NFC_READER_MATCH: '' }).nfc).toEqual({ readerMatch: 'PICC' });
  });

  it('switches NFC off with NFC_ENABLED=false', () => {
    expect(loadConfig({ ...PRINTER, NFC_ENABLED: 'false' }).nfc).toBeNull();
    expect(loadConfig({ ...PRINTER, NFC_ENABLED: 'true' }).nfc).not.toBeNull();
  });

  it('names what is wrong', () => {
    expect(problemsOf({ ...PRINTER, NFC_ENABLED: 'no' })).toEqual(['NFC_ENABLED: must be true or false']);
    expect(problemsOf({ ...PRINTER, NFC_READER_MATCH: 'x'.repeat(65) })).toEqual([
      'NFC_READER_MATCH: must be 1 to 64 printable characters, part of the name of the reader',
    ]);
  });
});

describe('loadConfig: camera', () => {
  const mock = { ...TOKENS, MOCK_HARDWARE: 'true' };
  const STREAMS = { '1080p': 'printer', '720p': 'printer_720p' };

  it('relays go2rtc on its server address with real hardware, and none with mock hardware, unless told', () => {
    expect(loadConfig(PRINTER).camera).toEqual({ url: 'http://127.0.0.1:1984', streams: STREAMS });
    expect(loadConfig(mock).camera).toBeNull();
    expect(loadConfig({ ...mock, GO2RTC_URL: 'http://localhost:1984' }).camera).toEqual({
      url: 'http://localhost:1984',
      streams: STREAMS,
    });
  });

  it('switches the camera off with GO2RTC_URL=off, also with real hardware', () => {
    expect(loadConfig({ ...PRINTER, GO2RTC_URL: 'off' }).camera).toBeNull();
    expect(loadConfig({ ...mock, GO2RTC_URL: 'off', GO2RTC_STREAM: 'cam' }).camera).toBeNull();
  });

  it('takes an empty GO2RTC_URL as not set, like every variable', () => {
    expect(loadConfig({ ...PRINTER, GO2RTC_URL: '' }).camera).toMatchObject({ url: 'http://127.0.0.1:1984' });
  });

  it('reads the address and the names of both streams', () => {
    expect(
      loadConfig({
        ...PRINTER,
        GO2RTC_URL: 'https://Camera.example:8443/',
        GO2RTC_STREAM: 'printer_2',
        GO2RTC_STREAM_720P: 'printer-2-small',
      }).camera,
    ).toEqual({
      url: 'https://camera.example:8443',
      streams: { '1080p': 'printer_2', '720p': 'printer-2-small' },
    });
  });

  it('takes an empty GO2RTC_STREAM_720P as not set', () => {
    expect(loadConfig({ ...PRINTER, GO2RTC_STREAM_720P: '' }).camera?.streams['720p']).toBe('printer_720p');
  });

  it.each([
    '127.0.0.1:1984',
    'ws://127.0.0.1:1984',
    'http://127.0.0.1:1984/api',
    'http://127.0.0.1:1984/?src=x',
  ])('rejects GO2RTC_URL=%s', (value) => {
    expect(problemsOf({ ...PRINTER, GO2RTC_URL: value })).toEqual([
      "GO2RTC_URL: must be off or the address of go2rtc's API such as http://127.0.0.1:1984, without a path",
    ]);
  });

  it.each(['rtsp://camera.example/stream', 'two words', 'a/b', 'printer&dst=x'])(
    'rejects GO2RTC_STREAM=%s: go2rtc would take a URL as a new source',
    (value) => {
      expect(problemsOf({ ...PRINTER, GO2RTC_STREAM: value })).toEqual([
        'GO2RTC_STREAM: must consist of letters, digits, - and _ only',
      ]);
      expect(problemsOf({ ...PRINTER, GO2RTC_STREAM_720P: value })).toEqual([
        'GO2RTC_STREAM_720P: must consist of letters, digits, - and _ only',
      ]);
    },
  );
});

describe('loadConfig: app access', () => {
  // Made up, in the form the app hands out: pq_ and 43 characters of base64url.
  const APP_TOKEN = 'pq_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0-_x';

  it('is off without APP_URL and APP_API_TOKEN, and refreshes every 10 minutes by default', () => {
    expect(loadConfig(PRINTER)).toMatchObject({ app: null, appMissing: null, appSyncMinutes: 10 });
  });

  it('reads the origin and the token', () => {
    expect(
      loadConfig({
        ...PRINTER,
        APP_URL: 'https://App.example/',
        APP_API_TOKEN: APP_TOKEN,
        APP_SYNC_MINUTES: '5',
      }),
    ).toMatchObject({
      app: { url: 'https://app.example', token: APP_TOKEN },
      appMissing: null,
      appSyncMinutes: 5,
    });
  });

  it('allows plain http for an app on this machine only', () => {
    const config = loadConfig({ ...PRINTER, APP_URL: 'http://localhost:5174', APP_API_TOKEN: APP_TOKEN });
    expect(config.app?.url).toBe('http://localhost:5174');
    expect(problemsOf({ ...PRINTER, APP_URL: 'http://app.example', APP_API_TOKEN: APP_TOKEN })).toEqual([
      'APP_URL: must be the origin of the app such as https://app.example, without a path; http:// only for localhost',
    ]);
  });

  it('stays off with one of the two, and names the missing one', () => {
    expect(loadConfig({ ...PRINTER, APP_URL: 'https://app.example' })).toMatchObject({
      app: null,
      appMissing: 'APP_API_TOKEN',
    });
    expect(loadConfig({ ...PRINTER, APP_API_TOKEN: APP_TOKEN, APP_URL: '' })).toMatchObject({
      app: null,
      appMissing: 'APP_URL',
    });
  });

  it.each(['app.example', 'https://app.example/api', 'https://app.example/?x=1', 'ftp://app.example'])(
    'rejects APP_URL=%s',
    (value) => {
      expect(problemsOf({ ...PRINTER, APP_URL: value })).toHaveLength(1);
    },
  );

  it.each([APP_TOKEN.slice(0, -1), `${APP_TOKEN}x`, APP_TOKEN.replace('pq_', 'xx_'), 'pq_ with spaces'])(
    'rejects a malformed APP_API_TOKEN without repeating it',
    (value) => {
      const problems = problemsOf({ ...PRINTER, APP_API_TOKEN: value });
      expect(problems).toEqual([
        'APP_API_TOKEN: must be an API token of the app: pq_ followed by 43 letters, digits, - or _',
      ]);
      expect(problems.join('')).not.toContain(value);
    },
  );

  it.each(['0', '1441', '2.5', 'ten'])('rejects APP_SYNC_MINUTES=%s', (value) => {
    expect(problemsOf({ ...PRINTER, APP_SYNC_MINUTES: value })).toEqual([
      'APP_SYNC_MINUTES: must be a whole number of minutes between 1 and 1440',
    ]);
  });
});
