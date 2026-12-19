// Spike F (AP-44): does the server's Bluetooth reach the Voltcraft SEM6000, sign in, read it once, and switch it
// only when asked. Run on the server from spikes/: node plug/sem6000.ts --help. Steps and findings: spikes/README.md.
//
// PLUG_ADDRESS and PLUG_PIN come from the environment or spikes/.env, otherwise the address from the scan and the PIN
// from a prompt that does not show it. Neither is ever printed; addresses appear masked (…:EE:FF).

import { createInterface } from 'node:readline/promises';
import { CliError } from '../lib/cli.ts';
import { readEnvFile } from '../printer/env.ts';
import type { DbusLink } from './bluez.ts';
import { DbusError, openSystemBus } from './dbus-link.ts';
import { USAGE, checkSwitchRequest, parseOptions, redact, runSpike, type SpikeIo } from './spike.ts';

function setting(name: string, file: Record<string, string | undefined> | undefined): string | undefined {
  const value = (process.env[name] ?? file?.[name])?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** Reads a line without echo (raw mode); Backspace works, Ctrl+C ends the script. */
function askSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  process.stdout.write(question);
  return new Promise((resolve) => {
    let typed = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.off('data', onData);
          stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          resolve(typed);
          return;
        }
        if (ch === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') typed = typed.slice(0, -1);
        else typed += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // readline takes Ctrl+C for itself; hand it on, so a connected plug is still disconnected.
  rl.on('SIGINT', () => {
    rl.close();
    process.emit('SIGINT', 'SIGINT');
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** One line for the person: what went wrong and, for the usual D-Bus errors, what to do. */
function explain(err: unknown): string {
  const message = redact(err instanceof Error ? err.message : String(err));
  if (err instanceof CliError) return message;
  const code = (err as { code?: unknown } | undefined)?.code;
  if (code === 'ENOENT' || code === 'ECONNREFUSED') {
    return `${message} – the system D-Bus is not reachable (/run/dbus/system_bus_socket)`;
  }
  if (err instanceof DbusError) {
    if (err.dbusName === 'org.freedesktop.DBus.Error.AccessDenied') {
      return (
        `${message} – this login may not talk to BlueZ: run the Ansible role bluetooth with ` +
        '-e \'{"bluetooth_access_users": ["<your login>"]}\', then log in again (id shows the groups)'
      );
    }
    if (err.dbusName === 'org.freedesktop.DBus.Error.ServiceUnknown') {
      return `${message} – bluetoothd is not running: sudo systemctl status bluetooth`;
    }
    if (
      err.dbusName === 'org.freedesktop.DBus.Error.UnknownObject' ||
      err.dbusName.endsWith('UnknownMethod')
    ) {
      return `${message} – BlueZ forgot the device (it does so about 30 s after a scan): run the spike again`;
    }
    if (err.dbusName.startsWith('org.bluez.Error')) {
      return `${message} – BlueZ could not reach the plug: is its app connected, is it in range? Run again`;
    }
  }
  return message;
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const file = readEnvFile();
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const io: SpikeIo = {
    print: (line) => process.stdout.write(`${line}\n`),
    ask,
    askSecret,
    interactive,
  };
  checkSwitchRequest(options, interactive); // refuse before even opening the bus
  let link: DbusLink | undefined;
  try {
    link = await openSystemBus();
    io.setCleanup = (fn) => {
      cleanup = fn;
    };
    return await runSpike(
      link,
      options,
      { address: setting('PLUG_ADDRESS', file), pin: setting('PLUG_PIN', file) },
      io,
    );
  } finally {
    link?.close();
  }
}

// Ctrl+C while connected: BlueZ keeps a device connected after its client is gone, and a plug that stays connected
// cannot be reached by its app or a second run, so disconnect first. A second Ctrl+C ends at once.
let cleanup: (() => Promise<void>) | undefined;
process.once('SIGINT', () => {
  process.stderr.write('\nInterrupted');
  const done = (): never => {
    process.stderr.write('.\n');
    process.exit(130);
  };
  const pending = cleanup;
  if (pending === undefined) {
    done();
  } else {
    process.stderr.write(': disconnecting from the plug');
    process.once('SIGINT', done);
    void pending().finally(done);
  }
});

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (process.env.SPIKE_DEBUG && err instanceof Error) process.stderr.write(`${redact(err.stack ?? '')}\n`);
    process.stderr.write(`error: ${explain(err)}\n`);
    process.exit(1);
  },
);
