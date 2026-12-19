// Configuration of the bridge. Everything comes from the environment (a `.env` file on the server), is checked
// once at the start and handed on as a plain object. No other module reads `process.env`.
import { z } from 'zod';
import type { CameraQuality } from './shared/camera.ts';
import { LANGUAGES, type Language } from './shared/i18n/core.ts';
import { LOG_LEVELS, type LogLevel } from './lib/log.ts';
import { ROLES, type Role } from './shared/roles.ts';

export type PrinterConfig = {
  host: string;
  serial: string;
  /** Secret: never log it. */
  accessCode: string;
};

/** What stands in for the printer with `MOCK_HARDWARE=true`. */
export type MockPrinterConfig =
  /** A made-up printer driven by the clock. */
  | { kind: 'simulation' }
  /** A recording of the real printer played back, at `speed` times the recorded pace, over and over. */
  | { kind: 'replay'; recording: string; speed: number };

/** go2rtc, which holds the printer's camera stream; the bridge relays its WebSocket for these streams only. */
export type CameraConfig = {
  /** Origin of go2rtc's HTTP API, `http://` or `https://`, without a path. Never published. */
  url: string;
  /**
   * Name of the stream in go2rtc for each quality a viewer may choose: `1080p` the camera's own, `720p` the one
   * go2rtc re-encodes on the graphics. Only these streams are reachable through the bridge.
   */
  streams: Record<CameraQuality, string>;
};

/** The NFC reader (AP-30). With `MOCK_HARDWARE=true` the mock reader stands in for it. */
export type NfcConfig = {
  /** Part of the name of the contactless reader, any case (`PICC`); a SAM slot is never used. */
  readerMatch: string;
};

/**
 * The app's inventory (to-do `bridge-app-access`): the bridge reads its filament spools into a copy and creates and
 * links spools there. The bridge always starts the connection, over HTTPS with an admin API token of the app.
 */
export type AppAccessConfig = {
  /** Origin of the app, `https://` (`http://` for a loopback address only), without a path. */
  url: string;
  /** An admin API token of the app (`pq_…`). Secret: never log it. */
  token: string;
};

/** How the bridge reaches the smart plug (AP-44). */
export type PlugConnectionConfig =
  /**
   * The MQTT bridge on the server that owns the plug (Home Assistant shares it; the plug takes one Bluetooth
   * connection at a time, so bruno never connects to it itself), through the local broker.
   */
  | {
      kind: 'mqtt';
      /** `mqtt://` or `mqtts://` with host and port, without credentials or a path. */
      url: string;
      /** Optional login at the broker. The password is a secret: never log it. */
      username: string | null;
      password: string | null;
      /** The plug's topics: `<prefix>/state`, `<prefix>/energy`, `<prefix>/availability`, `<prefix>/set`. */
      topicPrefix: string;
      /** Where the MQTT bridge says whether it is online. */
      bridgeStatusTopic: string;
    }
  /** A simulated plug, with `MOCK_HARDWARE=true`. */
  | { kind: 'simulation' };

/** The printer's smart plug (AP-44). */
export type PlugConfig = {
  connection: PlugConnectionConfig;
  /** Minutes of a cold, idle printer without work before the plug goes off; `null`: never automatically. */
  autoOffMinutes: number | null;
  /** The price of a kWh in euros for the cost of a print's energy; `null`: no cost. */
  eurPerKwh: number | null;
};

export type Config = {
  /** Address the HTTP server listens on. Loopback unless set otherwise. */
  host: string;
  port: number;
  /** Mocks replace every hardware adapter, so the bridge runs without printer, reader and plug. */
  mockHardware: boolean;
  /** `null` exactly when `mockHardware` is on. */
  printer: PrinterConfig | null;
  /** `null` exactly when `mockHardware` is off. */
  mockPrinter: MockPrinterConfig | null;
  /** Folder for the database and uploaded files. */
  dataDir: string;
  /** Language of answers to requests without `Accept-Language`. */
  defaultLanguage: Language;
  /** One token per kind of caller. Secrets: never log them. */
  tokens: Record<Role, string>;
  /** Origins of the app: the only web pages whose requests are accepted. */
  appOrigins: string[];
  /** `null`: the bridge offers no camera (`GO2RTC_URL=off`, or mock hardware without `GO2RTC_URL`). */
  camera: CameraConfig | null;
  /** `null`: NFC is off (`NFC_ENABLED=false`). */
  nfc: NfcConfig | null;
  /**
   * `false`: the queue runner starts no job, whatever the queue decides (`QUEUE_AUTOSTART=false`); a cancel still
   * stops the printer. Default `true`.
   */
  queueAutostart: boolean;
  /** `null`: app access is off (`APP_URL` or `APP_API_TOKEN` not set); with mock hardware a fake app stands in. */
  app: AppAccessConfig | null;
  /** The one of the two app variables that is missing while the other is set: the bridge warns and runs without. */
  appMissing: 'APP_URL' | 'APP_API_TOKEN' | null;
  /** Minutes between two refreshes of the spool copy from the app (`APP_SYNC_MINUTES`). Default 10. */
  appSyncMinutes: number;
  /**
   * `true`: the usage of a print goes to the app as bookings, which deduct it from the spools (`APP_SEND_BOOKINGS`,
   * AP-34). Default `false` until the owner decides how the app's deduction by hand and the bookings exclude each
   * other (contract 1, section 5.1): the usage is then only kept on the print record, and never sent later.
   */
  appSendBookings: boolean;
  /**
   * The files of ended jobs that stay on the disk (`docs/QUEUE.md`, "The files of ended jobs"): those of the newest
   * `keep` ended jobs (`ENDED_JOB_FILES_KEEP`, default 100), together at most `maxBytes`
   * (`ENDED_JOB_FILES_MAX_GIB`, default 20 GiB). The files of queued and active jobs are never removed.
   */
  endedJobFiles: { keep: number; maxBytes: number };
  /**
   * `null`: no smart plug (`PLUG_MQTT_URL` not set, without mock hardware). With `MOCK_HARDWARE=true` a simulated
   * plug stands in.
   */
  plug: PlugConfig | null;
  logLevel: LogLevel;
};

/** Thrown by `loadConfig`; `problems` has one line per variable, `message` is ready to print. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const PORT_FORM = 'must be a whole number between 1 and 65535';
const HOST_FORM = 'must be a host name or an IP address, without a scheme, a path or spaces';
// The serial number becomes part of an MQTT topic, so it must not contain `/`, `+` or `#`.
const SERIAL_FORM = 'must consist of letters and digits only';
const ACCESS_CODE_FORM = 'must not contain spaces';
const SPEED_FORM = 'must be a number greater than 0 and at most 1000';
const TOKEN_MIN_LENGTH = 32;
const TOKEN_FORM = `must have at least ${TOKEN_MIN_LENGTH} characters and no spaces`;
const ORIGINS_FORM =
  'must be a comma-separated list of origins such as https://app.example or http://localhost:5174, without a path';

const GO2RTC_URL_FORM =
  "must be off or the address of go2rtc's API such as http://127.0.0.1:1984, without a path";
// The stream name goes into go2rtc's `src`, where go2rtc would take a URL as a new source: a plain name only.
const STREAM_FORM = 'must consist of letters, digits, - and _ only';
const APP_URL_FORM =
  'must be the origin of the app such as https://app.example, without a path; http:// only for localhost';
// As the app hands them out (More > For scripts and AI agents): pq_ and 43 characters of base64url.
const APP_API_TOKEN_FORM = 'must be an API token of the app: pq_ followed by 43 letters, digits, - or _';
const APP_SYNC_FORM = 'must be a whole number of minutes between 1 and 1440';
const ENDED_KEEP_FORM = 'must be a whole number of jobs between 0 and 10000';
const ENDED_GIB_FORM = 'must be a whole number of GiB between 1 and 10000';
const READER_MATCH_FORM = 'must be 1 to 64 printable characters, part of the name of the reader';
const PLUG_URL_FORM =
  'must be the address of the MQTT broker such as mqtt://127.0.0.1:1883 (or mqtts://), without credentials or a path';
// A topic the bridge subscribes to or publishes on: no wildcards, no empty level, no slash at either end.
const TOPIC_FORM = 'must be an MQTT topic without + or #, spaces, or a / at the start or end';
const PLUG_USERNAME_FORM = 'must be 1 to 128 characters without spaces';
const PLUG_AUTO_OFF_FORM = 'must be a whole number of minutes between 5 and 1440';
const PLUG_PRICE_FORM = 'must be a price in euros per kWh between 0 and 10, such as 0.32';
const GIB = 1024 * 1024 * 1024;
/** Where go2rtc's API listens on the server (role go2rtc). */
export const GO2RTC_DEFAULT_URL = 'http://127.0.0.1:1984';

const hostName = () => z.string().regex(/^[^\s/]+$/, { error: HOST_FORM });
const token = () =>
  z.string({ error: 'is required' }).regex(new RegExp(`^\\S{${TOKEN_MIN_LENGTH},}$`), { error: TOKEN_FORM });

/** `https://app.example/` and `https://app.example` are the same origin; anything with a path is a mistake. */
function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    const web = url.protocol === 'https:' || url.protocol === 'http:';
    return web && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

const origins = z
  .string()
  .transform((list) =>
    list
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
  )
  .refine((list) => list.every(isOrigin), { error: ORIGINS_FORM })
  .transform((list) => list.map((entry) => new URL(entry).origin));

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The app's origin: HTTPS, or plain HTTP to an app on this machine (development against `npm run dev`). */
function isAppOrigin(value: string): boolean {
  if (!isOrigin(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' || LOOPBACK_HOSTS.has(url.hostname);
}

const appUrl = z
  .string()
  .refine(isAppOrigin, { error: APP_URL_FORM })
  .transform((value) => new URL(value).origin);

/** The broker's address: `mqtt://` or `mqtts://`, a host and optionally a port, nothing else. */
function isBrokerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const scheme = url.protocol === 'mqtt:' || url.protocol === 'mqtts:';
    const bare = (url.pathname === '' || url.pathname === '/') && !url.search && !url.hash;
    return scheme && url.hostname !== '' && bare && !url.username && !url.password;
  } catch {
    return false;
  }
}

const topic = () => z.string().regex(/^(?!\/)(?!.*\/$)(?!.*\/\/)[^\s+#]{1,200}$/, { error: TOPIC_FORM });

const go2rtcUrl = z
  .string()
  .refine((value) => value === 'off' || isOrigin(value), { error: GO2RTC_URL_FORM })
  .transform((value) => (value === 'off' ? null : new URL(value).origin));

const EnvSchema = z.object({
  HOST: hostName().default('127.0.0.1'),
  PORT: z.coerce.number({ error: PORT_FORM }).int().min(1).max(65535).default(8787),
  MOCK_HARDWARE: z.enum(['true', 'false'], { error: 'must be true or false' }).default('false'),
  PRINTER_HOST: hostName().optional(),
  PRINTER_SERIAL: z
    .string()
    .regex(/^[A-Za-z0-9]+$/, { error: SERIAL_FORM })
    .optional(),
  PRINTER_ACCESS_CODE: z.string().regex(/^\S+$/, { error: ACCESS_CODE_FORM }).optional(),
  MOCK_PRINTER: z
    .enum(['simulation', 'replay'], { error: 'must be simulation or replay' })
    .default('simulation'),
  MOCK_PRINTER_RECORDING: z.string().optional(),
  MOCK_PRINTER_SPEED: z.coerce
    .number({ error: SPEED_FORM })
    .gt(0, { error: SPEED_FORM })
    .max(1000, { error: SPEED_FORM })
    .default(1),
  DATA_DIR: z.string().default('./data'),
  DEFAULT_LANGUAGE: z.enum(LANGUAGES, { error: `must be one of: ${LANGUAGES.join(', ')}` }).default('en'),
  ADMIN_TOKEN: token(),
  PANEL_TOKEN: token(),
  SLICER_TOKEN: token(),
  APP_ORIGINS: origins.default([]),
  GO2RTC_URL: go2rtcUrl.optional(),
  GO2RTC_STREAM: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, { error: STREAM_FORM })
    .default('printer'),
  GO2RTC_STREAM_720P: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, { error: STREAM_FORM })
    .default('printer_720p'),
  NFC_ENABLED: z.enum(['true', 'false'], { error: 'must be true or false' }).default('true'),
  NFC_READER_MATCH: z
    .string()
    .regex(/^[\x20-\x7e]{1,64}$/, { error: READER_MATCH_FORM })
    .default('PICC'),
  LOG_LEVEL: z.enum(LOG_LEVELS, { error: `must be one of: ${LOG_LEVELS.join(', ')}` }).default('info'),
  QUEUE_AUTOSTART: z.enum(['true', 'false'], { error: 'must be true or false' }).default('true'),
  APP_URL: appUrl.optional(),
  APP_API_TOKEN: z
    .string()
    .regex(/^pq_[A-Za-z0-9_-]{43}$/, { error: APP_API_TOKEN_FORM })
    .optional(),
  APP_SYNC_MINUTES: z.coerce
    .number({ error: APP_SYNC_FORM })
    .int({ error: APP_SYNC_FORM })
    .min(1, { error: APP_SYNC_FORM })
    .max(1440, { error: APP_SYNC_FORM })
    .default(10),
  APP_SEND_BOOKINGS: z.enum(['true', 'false'], { error: 'must be true or false' }).default('false'),
  ENDED_JOB_FILES_KEEP: z.coerce
    .number({ error: ENDED_KEEP_FORM })
    .int({ error: ENDED_KEEP_FORM })
    .min(0, { error: ENDED_KEEP_FORM })
    .max(10000, { error: ENDED_KEEP_FORM })
    .default(100),
  ENDED_JOB_FILES_MAX_GIB: z.coerce
    .number({ error: ENDED_GIB_FORM })
    .int({ error: ENDED_GIB_FORM })
    .min(1, { error: ENDED_GIB_FORM })
    .max(10000, { error: ENDED_GIB_FORM })
    .default(20),
  PLUG_MQTT_URL: z.string().refine(isBrokerUrl, { error: PLUG_URL_FORM }).optional(),
  PLUG_TOPIC_PREFIX: topic().default('sem6000/printer'),
  PLUG_BRIDGE_STATUS_TOPIC: topic().default('sem6000/bridge/status'),
  PLUG_MQTT_USERNAME: z
    .string()
    .regex(/^\S{1,128}$/, { error: PLUG_USERNAME_FORM })
    .optional(),
  PLUG_MQTT_PASSWORD: z.string().optional(),
  PLUG_AUTO_OFF_MINUTES: z.coerce
    .number({ error: PLUG_AUTO_OFF_FORM })
    .int({ error: PLUG_AUTO_OFF_FORM })
    .min(5, { error: PLUG_AUTO_OFF_FORM })
    .max(1440, { error: PLUG_AUTO_OFF_FORM })
    .optional(),
  PLUG_EUR_PER_KWH: z.coerce
    .number({ error: PLUG_PRICE_FORM })
    .min(0, { error: PLUG_PRICE_FORM })
    .max(10, { error: PLUG_PRICE_FORM })
    .optional(),
});

type EnvKey = keyof z.infer<typeof EnvSchema>;
const ENV_KEYS = Object.keys(EnvSchema.shape) as EnvKey[];
const PRINTER_KEYS = ['PRINTER_HOST', 'PRINTER_SERIAL', 'PRINTER_ACCESS_CODE'] as const;
const TOKEN_KEYS = {
  admin: 'ADMIN_TOKEN',
  panel: 'PANEL_TOKEN',
  slicer: 'SLICER_TOKEN',
} as const satisfies Record<Role, EnvKey>;

/**
 * Checks the environment and returns the configuration, or throws a `ConfigError` that names every variable that
 * is missing or malformed. A variable set to an empty string counts as not set.
 */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const given: Partial<Record<EnvKey, string>> = {};
  for (const key of ENV_KEYS) {
    const value = env[key]?.trim();
    if (value) given[key] = value;
  }

  const parsed = EnvSchema.safeParse(given);
  const problems = parsed.success
    ? []
    : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);

  const mockHardware = given.MOCK_HARDWARE === 'true';
  if (!mockHardware) {
    for (const key of PRINTER_KEYS) {
      if (!given[key]) problems.push(`${key}: is required unless MOCK_HARDWARE=true`);
    }
  }

  if (mockHardware && given.MOCK_PRINTER === 'replay' && !given.MOCK_PRINTER_RECORDING) {
    problems.push('MOCK_PRINTER_RECORDING: is required with MOCK_PRINTER=replay');
  }

  // A token names its kind of caller. Two kinds with the same token would give the weaker one the stronger rights.
  const tokenKeys = ROLES.map((role) => TOKEN_KEYS[role]);
  for (const [index, key] of tokenKeys.entries()) {
    const twin = tokenKeys.slice(0, index).find((other) => given[other] && given[other] === given[key]);
    if (twin) problems.push(`${key}: must differ from ${twin}`);
  }

  if (given.PLUG_MQTT_PASSWORD && !given.PLUG_MQTT_USERNAME) {
    problems.push('PLUG_MQTT_PASSWORD: needs PLUG_MQTT_USERNAME');
  }

  if (!parsed.success || problems.length > 0) throw new ConfigError(problems);

  const { data } = parsed;
  // Not given: go2rtc at its address on the server with real hardware, no camera with mock hardware. `off`: none.
  const go2rtc = data.GO2RTC_URL === undefined ? (mockHardware ? null : GO2RTC_DEFAULT_URL) : data.GO2RTC_URL;
  return {
    host: data.HOST,
    port: data.PORT,
    mockHardware,
    printer: mockHardware
      ? null
      : {
          // Present: checked above.
          host: data.PRINTER_HOST as string,
          serial: data.PRINTER_SERIAL as string,
          accessCode: data.PRINTER_ACCESS_CODE as string,
        },
    mockPrinter: !mockHardware
      ? null
      : data.MOCK_PRINTER === 'replay'
        ? // Present: checked above.
          { kind: 'replay', recording: data.MOCK_PRINTER_RECORDING as string, speed: data.MOCK_PRINTER_SPEED }
        : { kind: 'simulation' },
    dataDir: data.DATA_DIR,
    defaultLanguage: data.DEFAULT_LANGUAGE,
    tokens: { admin: data.ADMIN_TOKEN, panel: data.PANEL_TOKEN, slicer: data.SLICER_TOKEN },
    appOrigins: data.APP_ORIGINS,
    camera:
      go2rtc === null
        ? null
        : { url: go2rtc, streams: { '1080p': data.GO2RTC_STREAM, '720p': data.GO2RTC_STREAM_720P } },
    nfc: data.NFC_ENABLED === 'true' ? { readerMatch: data.NFC_READER_MATCH } : null,
    queueAutostart: data.QUEUE_AUTOSTART === 'true',
    app: data.APP_URL && data.APP_API_TOKEN ? { url: data.APP_URL, token: data.APP_API_TOKEN } : null,
    appMissing:
      data.APP_URL && !data.APP_API_TOKEN
        ? 'APP_API_TOKEN'
        : !data.APP_URL && data.APP_API_TOKEN
          ? 'APP_URL'
          : null,
    appSyncMinutes: data.APP_SYNC_MINUTES,
    appSendBookings: data.APP_SEND_BOOKINGS === 'true',
    endedJobFiles: { keep: data.ENDED_JOB_FILES_KEEP, maxBytes: data.ENDED_JOB_FILES_MAX_GIB * GIB },
    plug: plugConfig(data, mockHardware),
    logLevel: data.LOG_LEVEL,
  };
}

/** The smart plug: the simulated one with mock hardware, the MQTT bridge's with `PLUG_MQTT_URL`, else none. */
function plugConfig(data: z.infer<typeof EnvSchema>, mockHardware: boolean): PlugConfig | null {
  const connection: PlugConnectionConfig | null = mockHardware
    ? { kind: 'simulation' }
    : data.PLUG_MQTT_URL
      ? {
          kind: 'mqtt',
          url: data.PLUG_MQTT_URL,
          username: data.PLUG_MQTT_USERNAME ?? null,
          password: data.PLUG_MQTT_PASSWORD ?? null,
          topicPrefix: data.PLUG_TOPIC_PREFIX,
          bridgeStatusTopic: data.PLUG_BRIDGE_STATUS_TOPIC,
        }
      : null;
  if (!connection) return null;
  return {
    connection,
    autoOffMinutes: data.PLUG_AUTO_OFF_MINUTES ?? null,
    eurPerKwh: data.PLUG_EUR_PER_KWH ?? null,
  };
}
