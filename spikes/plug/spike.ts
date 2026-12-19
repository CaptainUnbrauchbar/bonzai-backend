// The plug's spike as one flow: scan, connect, sign in, read once, and switch only when asked and confirmed.
// The flow talks to BlueZ through a DbusLink and to the person through SpikeIo, so the tests run it against a fake
// BlueZ and check what it prints (test/plug/spike.test.ts). sem6000.ts wires it to the system bus and the terminal.

import { parseArgs } from 'node:util';
import { CliError } from '../lib/cli.ts';
import {
  type DbusLink,
  type DeviceSeen,
  NoAnswerError,
  PinRejectedError,
  PlugLine,
  connect,
  devicePath,
  disconnect,
  findAdapter,
  getObjects,
  isPlugCandidate,
  scan,
  signIn,
  sleep,
} from './bluez.ts';
import {
  CMD,
  type HistoryKind,
  type Measurement,
  buildHistory,
  buildMeasure,
  buildSwitch,
  isValidPin,
  parseDeviceInfo,
  parseHistory,
  parseMeasurement,
  parseSwitchReply,
  toHex,
} from './protocol.ts';

// Options --------------------------------------------------------------------------------------------------------

export interface SpikeOptions {
  seconds: number;
  scanOnly: boolean;
  switchTo: 'on' | 'off' | undefined;
  printerIdleAndCold: boolean;
  adapter: string;
  help: boolean;
}

export const USAGE = `Usage: node plug/sem6000.ts [options]

Scans for the Voltcraft SEM6000, connects, signs in with the PIN and reads it once.
The plug's address and PIN come from PLUG_ADDRESS and PLUG_PIN (environment or spikes/.env), or a prompt.

  --seconds <n>              scan time in seconds (default 10)
  --scan-only                only scan and list what was found
  --switch on|off            switch the plug after reading; asks you to type ON or OFF first
  --printer-idle-and-cold    needed for --switch off: you checked that the printer is not printing
                             and its nozzle is cold (switching off cuts the printer's power)
  --adapter <name>           Bluetooth controller (default hci0)
  --help                     this text`;

/** Reads the command line; throws a CliError for anything unknown or wrong. */
export function parseOptions(argv: string[]): SpikeOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        seconds: { type: 'string' },
        'scan-only': { type: 'boolean', default: false },
        switch: { type: 'string' },
        'printer-idle-and-cold': { type: 'boolean', default: false },
        adapter: { type: 'string', default: 'hci0' },
        help: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    throw new CliError(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
  }
  const v = parsed.values;
  const secondsText = v.seconds ?? '10';
  if (!/^\d+$/.test(secondsText) || Number(secondsText) < 1 || Number(secondsText) > 120) {
    throw new CliError(`--seconds must be a whole number from 1 to 120, got "${secondsText}"`);
  }
  if (v.switch !== undefined && v.switch !== 'on' && v.switch !== 'off') {
    throw new CliError(`--switch takes "on" or "off", got "${v.switch}"`);
  }
  if (!/^hci\d+$/.test(v.adapter)) throw new CliError(`--adapter must look like hci0, got "${v.adapter}"`);
  const options: SpikeOptions = {
    seconds: Number(secondsText),
    scanOnly: v['scan-only'],
    switchTo: v.switch,
    printerIdleAndCold: v['printer-idle-and-cold'],
    adapter: v.adapter,
    help: v.help,
  };
  if (options.scanOnly && options.switchTo !== undefined) {
    throw new CliError('--scan-only and --switch exclude each other');
  }
  return options;
}

/**
 * The refusals that come before any radio traffic: switching off needs --printer-idle-and-cold, and every switch
 * needs a terminal for the typed confirmation.
 */
export function checkSwitchRequest(options: SpikeOptions, interactive: boolean): void {
  if (options.switchTo === undefined) return;
  if (options.switchTo === 'off' && !options.printerIdleAndCold) {
    throw new CliError(
      "refusing to switch off: switching the plug off cuts the printer's power. Only while the printer is idle " +
        "(no print running or paused) and its nozzle is cold: check the printer's screen, then add " +
        '--printer-idle-and-cold.',
    );
  }
  if (!interactive) throw new CliError('--switch needs a terminal: the switch must be confirmed by typing');
}

/** The word to type before switching. */
export function confirmationWord(state: 'on' | 'off'): string {
  return state.toUpperCase();
}

// Secrets and addresses ------------------------------------------------------------------------------------------

const ADDRESS = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;

/** Normalises a Bluetooth address to AA:BB:CC:DD:EE:FF; throws a CliError (without the value) when it is not one. */
export function parseAddress(text: string): string {
  const address = text.trim().toUpperCase().replace(/-/g, ':');
  if (!ADDRESS.test(address)) {
    throw new CliError(
      'PLUG_ADDRESS is not a Bluetooth address (six pairs of hex digits, AA:BB:CC:DD:EE:FF)',
    );
  }
  return address;
}

/** Only the last two bytes, to tell devices apart on screen: "…:EE:FF". */
export function maskAddress(address: string): string {
  const parts = address.split(/[:_-]/);
  return parts.length === 6 ? `…:${parts[4]}:${parts[5]}` : '…';
}

/** Replaces every Bluetooth address (also in BlueZ's object paths, dev_AA_BB_…) in a text, e.g. an error message. */
export function redact(text: string): string {
  // Not \b: in "dev_AA_…" the underscore is a word character, so there is no word boundary before the address.
  return text.replace(/(?<![0-9A-Fa-f])([0-9A-Fa-f]{2}[:_-]){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f])/g, '<address>');
}

// The flow -------------------------------------------------------------------------------------------------------

/** How the flow talks to the person. Nothing secret is ever passed to `print`. */
export interface SpikeIo {
  print(line: string): void;
  /** Asks a question and returns the answer (shown while typing). */
  ask(question: string): Promise<string>;
  /** Asks for a secret without showing it. */
  askSecret(question: string): Promise<string>;
  /** Whether the person can answer (a terminal). */
  interactive: boolean;
  /** Registers what Ctrl+C must still do (disconnect the plug); undefined when nothing is open. */
  setCleanup?: (cleanup: (() => Promise<void>) | undefined) => void;
}

export interface SpikeInputs {
  /** From PLUG_ADDRESS, if set. */
  address: string | undefined;
  /** From PLUG_PIN, if set. */
  pin: string | undefined;
}

function describeDevice(device: DeviceSeen): string {
  const rssi = device.rssi === undefined ? 'not heard in this scan' : `RSSI ${device.rssi} dBm`;
  const service =
    device.uuids.length === 0
      ? 'services not advertised'
      : `service fff0: ${isPlugCandidate(device) ? 'yes' : 'no'}`;
  return `${device.name ?? '(no name)'}  address ${maskAddress(device.address)}  ${rssi}  ${service}`;
}

function formatMeasurement(m: Measurement, hardwareMajor: number | undefined): string[] {
  const counter =
    m.energyWh === undefined
      ? 'not in the answer'
      : `${m.energyWh} Wh` +
        (hardwareMajor !== undefined && hardwareMajor < 3 ? ' (hardware below 3 always reports 0)' : '');
  return [
    `  State:            ${m.on ? 'on' : 'off'}`,
    `  Power:            ${m.powerW.toFixed(3)} W`,
    `  Voltage:          ${m.voltageV} V`,
    `  Current:          ${m.currentA.toFixed(3)} A`,
    `  Frequency:        ${m.frequencyHz} Hz`,
    `  Lifetime counter: ${counter}`,
  ];
}

const HISTORY: { kind: HistoryKind; label: string }[] = [
  { kind: CMD.historyHourly, label: 'last 24 hours' },
  { kind: CMD.historyDaily, label: 'last 30 days' },
  { kind: CMD.historyMonthly, label: 'last 12 months' },
];

async function chooseDevice(io: SpikeIo, candidates: DeviceSeen[]): Promise<DeviceSeen> {
  if (candidates.length === 1 && candidates[0] !== undefined) {
    io.print('Using [1].');
    return candidates[0];
  }
  if (!io.interactive) {
    throw new CliError('more than one candidate: set PLUG_ADDRESS, or run in a terminal to choose');
  }
  const answer = (await io.ask(`Which one (1-${candidates.length})? `)).trim();
  const chosen = /^\d+$/.test(answer) ? candidates[Number(answer) - 1] : undefined;
  if (chosen === undefined) throw new CliError('no device chosen');
  return chosen;
}

async function readPin(io: SpikeIo, fromEnv: string | undefined): Promise<string> {
  const pin =
    fromEnv ?? (io.interactive ? (await io.askSecret('PIN of the plug (4 digits, not shown): ')).trim() : '');
  if (pin === '') throw new CliError('no PIN: set PLUG_PIN or run in a terminal to type it');
  if (!isValidPin(pin)) throw new CliError('the PIN must be exactly four digits');
  return pin;
}

async function measure(line: PlugLine): Promise<{ m: Measurement; raw: string; checksumOk: boolean }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const frame = await line.request(buildMeasure(), CMD.measure, 3000);
      return { m: parseMeasurement(frame), raw: toHex(frame.bytes), checksumOk: frame.checksumOk };
    } catch (err) {
      if (!(err instanceof NoAnswerError)) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

/** Runs the spike. Returns the exit code. */
export async function runSpike(
  link: DbusLink,
  options: SpikeOptions,
  inputs: SpikeInputs,
  io: SpikeIo,
): Promise<number> {
  checkSwitchRequest(options, io.interactive);
  const wanted = inputs.address === undefined ? undefined : parseAddress(inputs.address);
  // Asked before the scan: BlueZ forgets a device it heard about half a minute after the scan ends.
  const pin = options.scanOnly ? '' : await readPin(io, inputs.pin);

  // (a) Controller and scan.
  const tree = await getObjects(link);
  const adapter = findAdapter(tree, options.adapter);
  if (adapter === undefined) {
    throw new CliError(
      `no Bluetooth controller ${options.adapter} in BlueZ: "bluetoothctl list" shows what there is; ` +
        'the Ansible role bluetooth sets it up',
    );
  }
  if (!adapter.powered) {
    throw new CliError(
      `Bluetooth controller ${adapter.name} is off: run the Ansible role bluetooth (it switches it on and keeps it on)`,
    );
  }
  io.print(
    `Controller ${adapter.name}: on${adapter.discoverable ? ', discoverable (the role turns that off)' : ''}`,
  );

  const targetPath = wanted === undefined ? undefined : devicePath(adapter.path, wanted);
  io.print(
    `Scanning up to ${options.seconds} s for Bluetooth LE devices` +
      (wanted === undefined ? ' ...' : ` (looking for PLUG_ADDRESS ${maskAddress(wanted)}) ...`),
  );
  const started = Date.now();
  const devices = await scan(link, adapter.path, {
    seconds: options.seconds,
    ...(targetPath === undefined ? {} : { stopAt: targetPath }),
  });
  const heard = devices.filter((d) => d.rssi !== undefined);
  const candidates = devices.filter(
    (d) =>
      (targetPath === undefined ? isPlugCandidate(d) : d.path === targetPath) &&
      (d.rssi !== undefined || d.connected),
  );
  io.print(
    `Scan done after ${((Date.now() - started) / 1000).toFixed(1)} s: heard ${heard.length} device(s), ` +
      `${candidates.length} candidate(s)${heard.length > candidates.length ? ' (the others are not listed)' : ''}.`,
  );
  candidates.forEach((d, i) =>
    io.print(`  [${i + 1}] ${describeDevice(d)}${d.connected ? '  (already connected)' : ''}`),
  );
  if (candidates.length === 0) {
    io.print(
      wanted === undefined
        ? 'The plug was not found. Is it in a socket, within a few metres, and is its own app closed (a connected ' +
            'phone keeps it from advertising)? Try --seconds 30.'
        : "The device of PLUG_ADDRESS was not heard. Check the address, close the plug's app, try --seconds 30.",
    );
    return 1;
  }
  if (options.scanOnly) return 0;

  // (b) Connect and sign in.
  const device = await chooseDevice(io, candidates);
  io.print('Connecting ...');
  // Set before the connect: a Ctrl+C while BlueZ is still connecting must not leave the plug connected either.
  io.setCleanup?.(() => disconnect(link, device.path).catch(() => undefined));
  let result: Awaited<ReturnType<typeof connect>>;
  try {
    result = await connect(link, device.path);
  } catch (err) {
    io.setCleanup?.(undefined);
    throw err;
  }
  let line: PlugLine | undefined;
  try {
    io.print(
      `Connected in ${(result.connectMs / 1000).toFixed(1)} s (attempt ${result.attempts}), services read in ` +
        `${(result.resolveMs / 1000).toFixed(1)} s. Writes to fff3: ${result.gatt.writeType === 'command' ? 'without' : 'with'} ` +
        `response (flags ${result.gatt.commandFlags.join(', ') || 'none'})` +
        (result.gatt.mtu === undefined ? '' : `, MTU ${result.gatt.mtu}`),
    );
    line = new PlugLine(link, result.gatt);
    await line.open();

    let hardwareMajor: number | undefined;
    try {
      const raw = await line.readInfo();
      const info = parseDeviceInfo(raw);
      hardwareMajor = info.hardwareMajor;
      io.print(
        `Device info (fff1): vendor ${info.vendor}, firmware ${info.firmware}, hardware ${info.hardware}  [${toHex(raw)}]`,
      );
    } catch (err) {
      io.print(
        `Device info (fff1) not readable: ${redact(err instanceof Error ? err.message : String(err))}`,
      );
    }

    const signInStarted = Date.now();
    try {
      const attempt = await signIn(line, pin);
      io.print(
        `Signed in with the PIN (attempt ${attempt}, ${((Date.now() - signInStarted) / 1000).toFixed(1)} s).`,
      );
    } catch (err) {
      if (err instanceof PinRejectedError) {
        throw new CliError(
          "the plug rejected the PIN. The PIN is set in the plug's app; a reset of the plug sets it back to 0000.",
        );
      }
      if (err instanceof NoAnswerError) {
        throw new CliError(
          `${err.message}. Is the plug's app connected to it at the same time? Close the app (or switch the ` +
            "phone's Bluetooth off) and try again.",
        );
      }
      throw err;
    }

    // (c) Read once.
    const first = await measure(line);
    io.print('Measurement:');
    for (const text of formatMeasurement(first.m, hardwareMajor)) io.print(text);
    io.print(`  Raw answer: ${first.raw}${first.checksumOk ? '' : '  (checksum does not match)'}`);
    for (const { kind, label } of HISTORY) {
      try {
        const frame = await line.request(buildHistory(kind), kind, 5000);
        const values = parseHistory(frame);
        const sum = values.reduce((a, b) => a + b, 0);
        io.print(
          `History, ${label} (Wh, oldest first): ${values.join(' ')}  sum ${sum} Wh` +
            (frame.checksumOk ? '' : '  (checksum does not match)'),
        );
      } catch (err) {
        io.print(`History, ${label}: ${redact(err instanceof Error ? err.message : String(err))}`);
      }
    }
    if (line.unexpected.length > 0) {
      io.print(`Answers nobody asked for: ${line.unexpected.map((f) => toHex(f.bytes)).join(' | ')}`);
    }

    // (d) Switch, only when asked and confirmed.
    if (options.switchTo !== undefined) {
      await switchPlug(line, options.switchTo, first.m, io);
    }
    return 0;
  } finally {
    if (line !== undefined) await line.close();
    await disconnect(link, device.path).catch(() => undefined);
    io.setCleanup?.(undefined);
    io.print('Disconnected.');
  }
}

async function switchPlug(line: PlugLine, to: 'on' | 'off', before: Measurement, io: SpikeIo): Promise<void> {
  if (before.on === (to === 'on')) {
    io.print(`The plug is already ${to}; nothing to switch.`);
    return;
  }
  io.print('');
  if (to === 'off') {
    io.print("!!! WARNING: SWITCHING THE PLUG OFF CUTS THE PRINTER'S POWER AT ONCE. !!!");
    io.print('!!! A running print is lost, and a hot nozzle stays hot without its fan. !!!');
    io.print(`!!! The plug measures ${before.powerW.toFixed(1)} W right now. !!!`);
  } else {
    io.print('Switching on powers the printer; it starts up as after pressing its own switch.');
  }
  const word = confirmationWord(to);
  const answer = await io.ask(`Type ${word} to switch the plug ${to}, anything else cancels: `);
  if (answer.trim() !== word) {
    io.print('Cancelled; nothing switched.');
    return;
  }
  const reply = await line.request(buildSwitch(to === 'on'), CMD.switch, 3000);
  io.print(
    `Switch command answered: ${parseSwitchReply(reply) ? 'success' : 'failure'}  [${toHex(reply.bytes)}]`,
  );
  // The power reading lags about one sampling window behind the relay (PROTOCOL.md).
  await sleep(2000);
  const after = await measure(line);
  io.print('Measurement 2 s later:');
  for (const text of formatMeasurement(after.m, undefined)) io.print(text);
}
