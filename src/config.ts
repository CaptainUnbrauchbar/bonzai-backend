// Configuration of the bridge. Everything comes from the environment (a `.env` file on the server), is checked
// once at the start and handed on as a plain object. No other module reads `process.env`.
import { z } from 'zod';
import { LANGUAGES, type Language } from './shared/i18n/core.ts';

export type PrinterConfig = {
  host: string;
  serial: string;
  /** Secret: never log it. */
  accessCode: string;
};

export type Config = {
  /** Address the HTTP server listens on. Loopback unless set otherwise. */
  host: string;
  port: number;
  /** Mocks replace every hardware adapter, so the bridge runs without printer, reader and plug. */
  mockHardware: boolean;
  /** `null` exactly when `mockHardware` is on. */
  printer: PrinterConfig | null;
  /** Folder for the database and uploaded files. */
  dataDir: string;
  /** Language of answers to requests without `Accept-Language`. */
  defaultLanguage: Language;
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

const hostName = () => z.string().regex(/^[^\s/]+$/, { error: HOST_FORM });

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
  DATA_DIR: z.string().default('./data'),
  DEFAULT_LANGUAGE: z.enum(LANGUAGES, { error: `must be one of: ${LANGUAGES.join(', ')}` }).default('en'),
});

type EnvKey = keyof z.infer<typeof EnvSchema>;
const ENV_KEYS = Object.keys(EnvSchema.shape) as EnvKey[];
const PRINTER_KEYS = ['PRINTER_HOST', 'PRINTER_SERIAL', 'PRINTER_ACCESS_CODE'] as const;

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

  if (!parsed.success || problems.length > 0) throw new ConfigError(problems);

  const { data } = parsed;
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
    dataDir: data.DATA_DIR,
    defaultLanguage: data.DEFAULT_LANGUAGE,
  };
}
