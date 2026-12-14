// Loads the printer credentials from spikes/.env (or the file named by SPIKES_ENV_FILE, used by the tests).
// Only the file is read; values already in the process environment are ignored on purpose, so a
// forgotten shell variable cannot point a script at the wrong printer.

import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { CliError } from '../lib/cli.ts';

export interface PrinterEnv {
  host: string;
  serial: string;
  accessCode: string;
  mqttPort: number;
  ftpsPort: number;
  connectTimeoutMs: number;
}

export const DEFAULT_ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));

export function envFilePath(): string {
  return process.env.SPIKES_ENV_FILE ?? DEFAULT_ENV_FILE;
}

function displayPath(path: string): string {
  const rel = relative(process.cwd(), path);
  return rel === '' ? path : rel;
}

/** Reads the env file. Returns undefined if it does not exist. */
export function readEnvFile(path = envFilePath()): Record<string, string | undefined> | undefined {
  if (!existsSync(path)) return undefined;
  return parseEnv(readFileSync(path, 'utf8'));
}

function optionalInt(values: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = values[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new CliError(`${name} in the env file must be a whole number, got "${raw}"`);
  return Number(raw);
}

/** Loads and checks the printer settings; throws a CliError that names the missing variable. */
export function loadPrinterEnv(): PrinterEnv {
  const path = envFilePath();
  const values = readEnvFile(path);
  if (values === undefined) {
    throw new CliError(
      `${displayPath(path)} not found. Copy spikes/.env.example to spikes/.env and fill in ` +
        'PRINTER_HOST, PRINTER_SERIAL and PRINTER_ACCESS_CODE.',
    );
  }
  const required = (name: string): string => {
    const value = values[name]?.trim();
    if (value === undefined || value === '') {
      throw new CliError(`${name} is missing or empty in ${displayPath(path)}`);
    }
    return value;
  };
  const host = required('PRINTER_HOST');
  const serial = required('PRINTER_SERIAL');
  const accessCode = required('PRINTER_ACCESS_CODE');
  if (/[/#+\s]/.test(serial)) {
    throw new CliError(
      'PRINTER_SERIAL must not contain "/", "#", "+" or spaces (it becomes part of an MQTT topic)',
    );
  }
  if (isIP(host) === 0) {
    process.stderr.write(
      `warning: PRINTER_HOST "${host}" is not an IP address. MQTT.js then sends SNI, which the printer ` +
        'may reject; prefer the IP address.\n',
    );
  }
  return {
    host,
    serial,
    accessCode,
    mqttPort: optionalInt(values, 'PRINTER_MQTT_PORT', 8883),
    ftpsPort: optionalInt(values, 'PRINTER_FTPS_PORT', 990),
    connectTimeoutMs: optionalInt(values, 'PRINTER_CONNECT_TIMEOUT_MS', 10_000),
  };
}
