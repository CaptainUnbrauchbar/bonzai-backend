// Publishes ONE command to device/{serial}/request and prints the reports of the next seconds.
//
//   node printer/send.ts <command> [flags]       (run from spikes/)
//
// Commands that change the machine (light, pause, resume, stop, ams-filament-setting, cali-sel,
// project-file) only print the exact JSON unless --yes is given. pushall, get-version and cali-get
// only read. Every exchange is also saved to printer/raw/ (git-ignored) unless --no-save.
//
// A print start also needs --plate-clear: the project's rule is that nothing starts a print unless a
// person has looked at the plate and said that it is empty (scope section 4 item 7). A spike is no
// exception.

import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { basename } from 'node:path';
import { CliError, intFlag, numberFlag, run, sleep } from '../lib/cli.ts';
import {
  amsFilamentSetting,
  caliGet,
  caliSel,
  getVersion,
  light,
  newSequenceId,
  parseAmsMapping,
  parseTriState,
  printControl,
  projectFile,
  pushall,
} from './commands.ts';
import type { Command } from './commands.ts';
import { loadPrinterEnv } from './env.ts';
import type { PrinterEnv } from './env.ts';
import {
  connectPrinter,
  encodeCommand,
  publishCommand,
  reportTopic,
  requestTopic,
  subscribe,
  waitForFirstConnect,
} from './mqtt-client.ts';
import { DEFAULT_RAW_DIR, parsePayload, Recording, recordingFileName } from './recording.ts';
import { describeMessage, isObject, mergeInto, statusLine } from './status.ts';
import type { Json, JsonObject } from './status.ts';
import { inspectZip, readEntryText } from '../orca-upload/zip-inspect.ts';

type Options = NonNullable<ParseArgsConfig['options']>;
type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

const COMMON: Options = {
  yes: { type: 'boolean' },
  wait: { type: 'string' },
  full: { type: 'boolean' },
  'no-save': { type: 'boolean' },
  'out-dir': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

interface Sub {
  usage: string;
  options: Options;
  defaultWait: number;
  build: (v: Values, positionals: string[], seq: string) => Promise<Command> | Command;
}

const str = (v: Values, name: string): string | undefined => {
  const value = v[name];
  return typeof value === 'string' ? value : undefined;
};

const SUBS: Record<string, Sub> = {
  pushall: {
    usage: 'pushall',
    options: {},
    defaultWait: 5,
    build: (_v, _p, seq) => pushall(seq),
  },
  'get-version': {
    usage: 'get-version',
    options: {},
    defaultWait: 5,
    build: (_v, _p, seq) => getVersion(seq),
  },
  light: {
    usage: 'light on|off [--node chamber_light|work_light] --yes',
    options: { node: { type: 'string' } },
    defaultWait: 5,
    build: (v, p, seq) => {
      const mode = p[0];
      if (mode !== 'on' && mode !== 'off') throw new CliError('usage: light on|off');
      const node = str(v, 'node') ?? 'chamber_light';
      if (node !== 'chamber_light' && node !== 'work_light')
        throw new CliError('--node must be chamber_light or work_light');
      return light(seq, mode, node);
    },
  },
  pause: {
    usage: 'pause --yes',
    options: {},
    defaultWait: 8,
    build: (_v, _p, seq) => printControl(seq, 'pause'),
  },
  resume: {
    usage: 'resume --yes',
    options: {},
    defaultWait: 8,
    build: (_v, _p, seq) => printControl(seq, 'resume'),
  },
  stop: {
    usage: 'stop --yes',
    options: {},
    defaultWait: 8,
    build: (_v, _p, seq) => printControl(seq, 'stop'),
  },
  'ams-filament-setting': {
    usage:
      'ams-filament-setting --ams-id 0 --tray-id 1 --tray-info-idx GFL99 --tray-color FFAA00 ' +
      '--nozzle-temp-min 190 --nozzle-temp-max 220 --tray-type PLA [--with-slot-id] --yes',
    options: {
      'ams-id': { type: 'string' },
      'tray-id': { type: 'string' },
      'tray-info-idx': { type: 'string' },
      'tray-color': { type: 'string' },
      'nozzle-temp-min': { type: 'string' },
      'nozzle-temp-max': { type: 'string' },
      'tray-type': { type: 'string' },
      'with-slot-id': { type: 'boolean' },
    },
    defaultWait: 8,
    build: (v, _p, seq) => {
      const need = (name: string): string => {
        const value = str(v, name);
        if (value === undefined || value === '') throw new CliError(`--${name} is required`);
        return value;
      };
      return amsFilamentSetting(seq, {
        amsId: intFlag('ams-id', need('ams-id')),
        trayId: intFlag('tray-id', need('tray-id')),
        trayInfoIdx: need('tray-info-idx'),
        trayColor: need('tray-color'),
        nozzleTempMin: intFlag('nozzle-temp-min', need('nozzle-temp-min')),
        nozzleTempMax: intFlag('nozzle-temp-max', need('nozzle-temp-max')),
        trayType: need('tray-type'),
        withSlotId: v['with-slot-id'] === true,
      });
    },
  },
  'cali-get': {
    usage: 'cali-get [--filament-id GFL99] [--nozzle-diameter 0.4]',
    options: { 'filament-id': { type: 'string' }, 'nozzle-diameter': { type: 'string' } },
    defaultWait: 8,
    build: (v, _p, seq) => caliGet(seq, str(v, 'filament-id') ?? '', nozzleDiameter(v)),
  },
  'cali-sel': {
    usage: 'cali-sel --ams-id 0 --slot-id 1 --cali-idx 3 --filament-id GFL99 [--nozzle-diameter 0.4] --yes',
    options: {
      'ams-id': { type: 'string' },
      'slot-id': { type: 'string' },
      'cali-idx': { type: 'string' },
      'filament-id': { type: 'string' },
      'nozzle-diameter': { type: 'string' },
    },
    defaultWait: 8,
    build: (v, _p, seq) => {
      const filamentId = str(v, 'filament-id');
      if (!filamentId) throw new CliError('--filament-id is required (the Bambu filament ID, e.g. GFL99)');
      return caliSel(seq, {
        amsId: intFlag('ams-id', str(v, 'ams-id')),
        slotId: intFlag('slot-id', str(v, 'slot-id'), 0),
        caliIdx: intFlag('cali-idx', str(v, 'cali-idx'), -1),
        filamentId,
        nozzleDiameter: nozzleDiameter(v),
      });
    },
  },
  'project-file': {
    usage:
      'project-file <name on stick>.gcode.3mf --plate 1 (--ams-mapping "0,1,-1" | --external) ' +
      '[--bed-leveling off|on|auto] [--flow-cali off|on|auto] [--timelapse] [--vibration-cali] ' +
      '[--no-layer-inspect] [--bed-type auto] [--from-3mf <local copy> | --md5 <hex>] [--url <url>] ' +
      '[--task-id <id>] [--force] --plate-clear --yes',
    options: {
      plate: { type: 'string' },
      'ams-mapping': { type: 'string' },
      external: { type: 'boolean' },
      'bed-leveling': { type: 'string' },
      'flow-cali': { type: 'string' },
      timelapse: { type: 'boolean' },
      'vibration-cali': { type: 'boolean' },
      'no-layer-inspect': { type: 'boolean' },
      'bed-type': { type: 'string' },
      'from-3mf': { type: 'string' },
      md5: { type: 'string' },
      url: { type: 'string' },
      'task-id': { type: 'string' },
      force: { type: 'boolean' },
      'plate-clear': { type: 'boolean' },
    },
    defaultWait: 20,
    build: async (v, p, seq) => {
      const fileName = p[0];
      if (!fileName) throw new CliError('the file name on the USB stick is required');
      const mappingText = str(v, 'ams-mapping');
      const external = v.external === true;
      if ((mappingText === undefined) === !external) {
        throw new CliError('give exactly one of --ams-mapping "0,1,-1" or --external');
      }
      const plate = intFlag('plate', str(v, 'plate'), 1);
      let md5 = str(v, 'md5') ?? '';
      const local = str(v, 'from-3mf');
      if (local !== undefined) md5 = await md5From3mf(local, plate, fileName);
      if (md5 === '') {
        process.stderr.write('warning: md5 is empty (give --from-3mf or --md5); the printer may refuse it\n');
      }
      return projectFile(seq, {
        plate,
        fileName,
        amsMapping: external ? null : parseAmsMapping(mappingText ?? ''),
        bedLeveling: parseTriState('bed-leveling', str(v, 'bed-leveling'), 'auto'),
        flowCali: parseTriState('flow-cali', str(v, 'flow-cali'), 'auto'),
        timelapse: v.timelapse === true,
        layerInspect: v['no-layer-inspect'] !== true,
        vibrationCali: v['vibration-cali'] === true,
        bedType: str(v, 'bed-type') ?? 'auto',
        md5,
        ...(str(v, 'url') === undefined ? {} : { url: str(v, 'url') }),
        taskId: str(v, 'task-id') ?? String(Date.now()).slice(-9),
      });
    },
  },
};

function nozzleDiameter(v: Values): string {
  const d = numberFlag('nozzle-diameter', str(v, 'nozzle-diameter'), 0.4);
  return d.toFixed(1);
}

/** Reads Metadata/plate_N.gcode.md5 from the local copy of the file and checks the plate exists. */
async function md5From3mf(path: string, plate: number, nameOnStick: string): Promise<string> {
  const report = await inspectZip(path);
  if (!report.plates.includes(plate)) {
    throw new CliError(
      `${basename(path)} has no Metadata/plate_${plate}.gcode (plates: ${report.plates.join(', ') || 'none'})`,
    );
  }
  if (basename(path) !== nameOnStick) {
    process.stderr.write(
      `warning: local file is named ${basename(path)}, the name on the stick is ${nameOnStick}\n`,
    );
  }
  const md5 = (await readEntryText(path, `Metadata/plate_${plate}.gcode.md5`))?.trim();
  if (!md5) throw new CliError(`${basename(path)} has no Metadata/plate_${plate}.gcode.md5; give --md5`);
  console.log(`md5 of plate ${plate} from ${basename(path)}: ${md5}`);
  if (report.sliceInfo) console.log(`slice_info: ${report.sliceInfo}`);
  return md5;
}

function usage(): string {
  const lines = Object.values(SUBS).map((s) => `  node printer/send.ts ${s.usage}`);
  return [
    'usage:',
    ...lines,
    '',
    'common flags: --wait <seconds>  --full (print every message)  --no-save  --out-dir <dir>',
  ].join('\n');
}

function isReply(body: JsonObject, cmd: Command, seq: string): boolean {
  if (body.sequence_id === seq) return true;
  if (cmd.command === 'pushall') return body.command === 'push_status' && Object.keys(body).length > 40;
  return body.command === cmd.command;
}

function printReply(ns: string, body: JsonObject, cmd: Command, full: boolean): void {
  if (cmd.command === 'get_version' && Array.isArray(body.module)) {
    console.log('REPLY get_version (serial numbers not shown):');
    for (const m of body.module) {
      if (!isObject(m)) continue;
      const cols = ['name', 'product_name', 'sw_ver', 'hw_ver', 'loader_ver'].map(
        (k) => `${k}=${String(m[k] ?? '')}`,
      );
      console.log(`  ${cols.join('  ')}`);
    }
    return;
  }
  if (cmd.command === 'extrusion_cali_get' && Array.isArray(body.filaments)) {
    console.log(
      `REPLY extrusion_cali_get: ${body.filaments.length} K profiles (nozzle ${String(body.nozzle_diameter)})`,
    );
    for (const f of body.filaments) {
      if (!isObject(f)) continue;
      const cols = [
        'cali_idx',
        'filament_id',
        'name',
        'k_value',
        'n_coef',
        'nozzle_diameter',
        'setting_id',
      ].map((k) => `${k}=${JSON.stringify(f[k] ?? null)}`);
      console.log(`  ${cols.join('  ')}`);
    }
    return;
  }
  if (cmd.command === 'pushall' && !full) {
    console.log(`REPLY full state: ${Object.keys(body).length} keys in "${ns}" (use --full to print all)`);
    console.log(`  keys: ${Object.keys(body).sort().join(', ')}`);
    return;
  }
  console.log(`REPLY ${ns}.${String(body.command)}:`);
  console.log(JSON.stringify(body, null, 2));
}

/** Waits for a status report and refuses to start a print on a busy printer. */
async function checkIdle(state: JsonObject, force: boolean): Promise<void> {
  for (let i = 0; i < 24; i++) {
    const p = state.print;
    if (isObject(p) && typeof p.gcode_state === 'string') break;
    await sleep(250);
  }
  const p = state.print;
  const gcodeState = isObject(p) ? p.gcode_state : undefined;
  console.log(`printer state before the start: ${String(gcodeState ?? 'unknown')}`);
  if (force) return;
  if (gcodeState === undefined)
    throw new CliError('no status report within 6 s; not starting (use --force to skip this check)');
  if (gcodeState !== 'IDLE' && gcodeState !== 'FINISH' && gcodeState !== 'FAILED') {
    throw new CliError(
      `printer is busy (gcode_state=${String(gcodeState)}); not starting (use --force to skip this check)`,
    );
  }
}

async function main(): Promise<void> {
  const name = process.argv[2];
  if (name === undefined || name === '--help' || name === '-h') {
    console.log(usage());
    return;
  }
  const sub = SUBS[name];
  if (!sub) throw new CliError(`unknown command "${name}"\n${usage()}`);
  const { values, positionals } = parseArgs({
    args: process.argv.slice(3),
    options: { ...COMMON, ...sub.options },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    console.log(`usage: node printer/send.ts ${sub.usage}`);
    return;
  }
  const seq = newSequenceId();
  const cmd = await sub.build(values, positionals, seq);
  const json = encodeCommand(cmd.payload);

  if (cmd.needsYes && values.yes !== true) {
    // Dry run: works without .env, nothing is sent. The serial is not printed, so the output can be pasted.
    console.log('DRY RUN - nothing was sent. This command changes the machine; add --yes to send it.');
    console.log('topic:   device/<PRINTER_SERIAL>/request');
    console.log(`payload: ${json}`);
    return;
  }

  if (cmd.command === 'project_file' && values['plate-clear'] !== true) {
    throw new CliError(
      'a print start needs --plate-clear: look at the plate, and add the flag only if it is empty. Nothing was sent.',
    );
  }

  const env: PrinterEnv = loadPrinterEnv();
  const waitS = numberFlag(
    'wait',
    typeof values.wait === 'string' ? values.wait : undefined,
    sub.defaultWait,
  );
  const full = values.full === true;
  let recording: Recording | undefined;

  const client = connectPrinter(env, { reconnect: false });
  const state: JsonObject = {};
  let lastStatus = '';
  let replies = 0;
  let collecting = false;

  client.on('message', (topic, raw) => {
    recording?.write(topic, raw);
    const { payload } = parsePayload(raw);
    if (!isObject(payload)) return;
    mergeInto(state, payload as JsonObject);
    if (!collecting) return;
    if (full) console.log(`${new Date().toISOString()} ${topic} ${JSON.stringify(payload)}`);
    for (const [ns, body] of Object.entries(payload as JsonObject)) {
      if (!isObject(body)) continue;
      if (isReply(body, cmd, seq)) {
        replies += 1;
        printReply(ns, body, cmd, full);
      } else if (body.command !== 'push_status' && !full) {
        console.log(`message: ${describeMessage(payload as Json) ?? ns}`);
      }
    }
    const line = statusLine(state);
    if (line !== lastStatus && !full) {
      lastStatus = line;
      console.log(`status: ${line}`);
    }
  });

  try {
    await waitForFirstConnect(client, env);
    console.log(`connected to ${env.host}:${env.mqttPort}`);
    if (values['no-save'] !== true) {
      const dir = typeof values['out-dir'] === 'string' ? values['out-dir'] : DEFAULT_RAW_DIR;
      recording = new Recording(dir, recordingFileName(new Date(), `send-${name}`));
    }
    client.on('error', (err) => console.error(`mqtt error: ${err.message}`));
    client.on('close', () => console.error('connection closed'));
    await subscribe(client, reportTopic(env.serial));
    if (cmd.command === 'project_file') {
      collecting = false;
      await publishCommand(client, env.serial, pushall(newSequenceId(Date.now() + 1)).payload);
      await checkIdle(state, values.force === true);
    }
    collecting = true;
    console.log(`publish to device/<PRINTER_SERIAL>/request: ${json}`);
    recording?.write(requestTopic(env.serial), json);
    await publishCommand(client, env.serial, cmd.payload);
    console.log(`waiting ${waitS} s for reports (sequence_id ${seq}) ...`);
    await sleep(waitS * 1000);
  } finally {
    client.end(true);
    await recording?.close();
  }
  console.log(
    replies > 0
      ? `done: ${replies} answer(s) to ${cmd.ns}.${cmd.command} seen.`
      : `done: NO answer to ${cmd.ns}.${cmd.command} (sequence_id ${seq}) within ${waitS} s. ` +
          'Check the status lines above for the effect.',
  );
  if (recording) console.log(`saved ${recording.count} messages to ${recording.path}`);
}

run(main);
