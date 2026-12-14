// Logging: one JSON object per line on stdout. On the server the systemd journal collects, stores and rotates the
// lines; nothing is written to log files by the bridge itself.
//
// Never pass the configuration, a token or the printer's access code to the logger. As a second line of defence
// the values of fields whose name looks like a secret are replaced.

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export type LoggerOptions = {
  /** Lines below this level are dropped. */
  level: LogLevel;
  /** Where a line goes; stdout unless given (tests collect the lines). */
  write?: (line: string) => void;
  now?: () => Date;
};

const SECRET_NAME = /token|secret|password|access_?code|authorization/i;
const REDACTED = '[redacted]';
const MAX_DEPTH = 4;
/** Set by the logger itself; a field of the same name is dropped. */
const RESERVED = new Set(['time', 'level', 'msg']);

function plain(value: unknown, depth: number): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      ...(value.cause === undefined ? {} : { cause: plain(value.cause, depth + 1) }),
    };
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return '[nested]';
  if (Array.isArray(value)) return value.map((entry) => plain(entry, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      SECRET_NAME.test(key) ? REDACTED : plain(entry, depth + 1),
    ]),
  );
}

export function createLogger(options: LoggerOptions): Logger {
  const threshold = LOG_LEVELS.indexOf(options.level);
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());

  const log = (level: LogLevel) => (msg: string, fields?: LogFields) => {
    if (LOG_LEVELS.indexOf(level) < threshold) return;
    const extra = fields
      ? Object.entries(plain(fields, 0) as LogFields).filter(([key]) => !RESERVED.has(key))
      : [];
    write(JSON.stringify({ time: now().toISOString(), level, msg, ...Object.fromEntries(extra) }));
  };

  return { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}

/** A logger that drops everything: for tests that do not look at the log. */
export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
