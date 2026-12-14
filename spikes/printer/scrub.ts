// Turns raw recordings into fixtures that may enter the repository, and checks fixtures.
//
//   node printer/scrub.ts raw/<a>.ndjson [raw/<b>.ndjson ...] [--out-dir printer/fixtures] [--keep-names]
//   node printer/scrub.ts --check printer/fixtures/*.ndjson                              (run from spikes/)
//
// All inputs of one run share one mapping, so the same serial number gets the same placeholder in every
// output file. --check exits with code 1 if a value from .env, an IPv4 address, a MAC address or an
// integer IP is still present; serial-like tokens are only warned about. Look at the output anyway.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CliError, run } from '../lib/cli.ts';
import { envFilePath, readEnvFile } from './env.ts';
import { checkText, Scrubber } from './scrub-lib.ts';
import type { Finding, Secrets } from './scrub-lib.ts';

const DEFAULT_OUT_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url));

function loadSecrets(): Secrets {
  const values = readEnvFile();
  if (!values) {
    process.stderr.write(
      `warning: ${envFilePath()} not found - only pattern-based scrubbing and checks; ` +
        'the values from .env cannot be checked.\n',
    );
    return {};
  }
  return {
    serial: values.PRINTER_SERIAL?.trim() || undefined,
    accessCode: values.PRINTER_ACCESS_CODE?.trim() || undefined,
    host: values.PRINTER_HOST?.trim() || undefined,
  };
}

function report(file: string, findings: Finding[]): number {
  const errors = findings.filter((f) => f.severity === 'error');
  for (const f of findings) {
    // Never echo the env value itself.
    const shown = f.kind === 'env value' ? f.text : JSON.stringify(f.text);
    console.log(`${file}:${f.line}: ${f.severity}: ${f.kind} ${shown}`);
  }
  console.log(`${file}: ${errors.length} error(s), ${findings.length - errors.length} warning(s)`);
  return errors.length;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      check: { type: 'boolean' },
      'out-dir': { type: 'string' },
      'keep-names': { type: 'boolean' },
    },
    allowPositionals: true,
  });
  if (positionals.length === 0) {
    throw new CliError('usage: node printer/scrub.ts <raw.ndjson>... [--out-dir dir] | --check <file>...');
  }
  for (const file of positionals) if (!existsSync(file)) throw new CliError(`file not found: ${file}`);
  const secrets = loadSecrets();

  if (values.check) {
    let errors = 0;
    for (const file of positionals) errors += report(file, checkText(readFileSync(file, 'utf8'), secrets));
    if (errors > 0) {
      process.exitCode = 1;
      console.log('CHECK FAILED - do not commit these files.');
    } else {
      console.log('check passed (now read the files once yourself).');
    }
    return;
  }

  const outDir = values['out-dir'] ?? DEFAULT_OUT_DIR;
  mkdirSync(outDir, { recursive: true });
  const scrubber = new Scrubber(secrets, { keepNames: values['keep-names'] === true });
  let errors = 0;
  for (const file of positionals) {
    const target = join(outDir, basename(file));
    if (resolve(target) === resolve(file)) throw new CliError(`refusing to overwrite the input ${file}`);
    const clean = scrubber.scrubNdjson(readFileSync(file, 'utf8'));
    writeFileSync(target, clean);
    console.log(`${file} -> ${target}`);
    errors += report(target, checkText(clean, secrets));
  }
  if (errors > 0) {
    process.exitCode = 1;
    console.log('CHECK FAILED after scrubbing - extend scrub-lib.ts before committing anything.');
  }
}

run(main);
