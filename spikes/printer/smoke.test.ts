// Smoke test of record.ts, send.ts and upload.ts as child processes, without a printer:
// - a missing .env or variable, a closed port and a silent port end in one clear line (no stack trace)
// - against a fake printer on 127.0.0.1 (aedes broker, fake implicit FTPS with session-reuse check)
// The fakes need a certificate from the openssl CLI; those tests are skipped without openssl.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { makeTestCert, startFakeFtps, startFakeMqtt } from './fake-printer.ts';
import type { FakeFtps, FakeMqtt } from './fake-printer.ts';

const SPIKES = fileURLToPath(new URL('..', import.meta.url));
const SERIAL = '01P99A0TEST0001';
const CODE = '13572468';
const tmp = mkdtempSync(join(tmpdir(), 'spike-smoke-'));

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runScript(args: string[], envFile: string, timeoutMs = 20_000): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: SPIKES,
      env: { ...process.env, SPIKES_ENV_FILE: envFile, SPIKE_DEBUG: '' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function envFile(name: string, values: Record<string, string>): string {
  const path = join(tmp, name);
  writeFileSync(
    path,
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(''),
  );
  return path;
}

function assertCleanFailure(r: Result, pattern: RegExp): void {
  assert.equal(r.code, 1, `exit code (stdout: ${r.stdout} stderr: ${r.stderr})`);
  assert.match(r.stderr, pattern);
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const SCRIPTS: string[][] = [
  ['printer/record.ts', '--duration', '1', '--out-dir', join(tmp, 'rec-fail')],
  ['printer/send.ts', 'pushall', '--no-save'],
  ['printer/upload.ts', 'list'],
];

describe('clear failures without a printer', () => {
  let silent: Server;
  let silentPort = 0;
  const sockets: Socket[] = [];

  before(async () => {
    // Accepts TCP connections and never answers, like a host that is up but is not the printer.
    silent = createServer((s) => sockets.push(s));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    silentPort = (silent.address() as AddressInfo).port;
  });
  after(() => {
    for (const s of sockets) s.destroy();
    silent.close();
  });

  for (const args of SCRIPTS) {
    test(`${args[0]}: missing .env`, async () => {
      assertCleanFailure(
        await runScript(args, join(tmp, 'does-not-exist.env')),
        /not found\. Copy spikes\/\.env\.example/,
      );
    });
    test(`${args[0]}: missing variable is named`, async () => {
      const file = envFile('partial.env', {
        PRINTER_HOST: '127.0.0.1',
        PRINTER_SERIAL: SERIAL,
        PRINTER_ACCESS_CODE: '',
      });
      assertCleanFailure(await runScript(args, file), /PRINTER_ACCESS_CODE is missing or empty/);
    });
    test(`${args[0]}: closed port`, async () => {
      const port = String(await freePort());
      const file = envFile('closed.env', {
        PRINTER_HOST: '127.0.0.1',
        PRINTER_SERIAL: SERIAL,
        PRINTER_ACCESS_CODE: CODE,
        PRINTER_MQTT_PORT: port,
        PRINTER_FTPS_PORT: port,
        PRINTER_CONNECT_TIMEOUT_MS: '1500',
      });
      assertCleanFailure(await runScript(args, file), /refused|closed|no answer|ECONNREFUSED/i);
    });
    test(`${args[0]}: host that never answers`, async () => {
      const file = envFile('silent.env', {
        PRINTER_HOST: '127.0.0.1',
        PRINTER_SERIAL: SERIAL,
        PRINTER_ACCESS_CODE: CODE,
        PRINTER_MQTT_PORT: String(silentPort),
        PRINTER_FTPS_PORT: String(silentPort),
        PRINTER_CONNECT_TIMEOUT_MS: '1500',
      });
      const started = Date.now();
      assertCleanFailure(await runScript(args, file), /no answer|closed|timeout/i);
      assert.ok(Date.now() - started < 15_000, 'gives up in reasonable time');
    });
  }

  test('send.ts: a changing command without --yes is a dry run that needs no .env', async () => {
    const r = await runScript(['printer/send.ts', 'light', 'on'], join(tmp, 'does-not-exist.env'));
    assert.equal(r.code, 0);
    assert.match(r.stdout, /DRY RUN/);
    assert.match(
      r.stdout,
      /payload: \{"system":\{"sequence_id":"\d+","command":"ledctrl","led_node":"chamber_light","led_mode":"on"/,
    );
  });

  test('upload.ts: rm without --yes is a dry run', async () => {
    const r = await runScript(['printer/upload.ts', 'rm', 'x.gcode.3mf'], join(tmp, 'does-not-exist.env'));
    assert.equal(r.code, 0);
    assert.match(r.stdout, /DRY RUN - would delete \/x\.gcode\.3mf/);
  });
});

const cert = makeTestCert();

describe('against a fake printer', { skip: cert ? false : 'openssl CLI not available' }, () => {
  let mqtt: FakeMqtt;
  let ftps: FakeFtps;
  let env = '';

  before(async () => {
    if (!cert) return;
    mqtt = await startFakeMqtt(cert, SERIAL, CODE);
    ftps = await startFakeFtps(cert, CODE);
    env = envFile('fake.env', {
      PRINTER_HOST: '127.0.0.1',
      PRINTER_SERIAL: SERIAL,
      PRINTER_ACCESS_CODE: CODE,
      PRINTER_MQTT_PORT: String(mqtt.port),
      PRINTER_FTPS_PORT: String(ftps.port),
      PRINTER_CONNECT_TIMEOUT_MS: '3000',
    });
  });
  after(async () => {
    await mqtt?.close();
    await ftps?.close();
  });

  test('record.ts records reports and its own requests as NDJSON', async () => {
    const outDir = join(tmp, 'rec');
    const r = await runScript(
      ['printer/record.ts', '--duration', '2', '--label', 'smoke test', '--out-dir', outDir],
      env,
    );
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /connected to 127\.0\.0\.1/);
    assert.match(r.stdout, /state=RUNNING \d+% layer \d+\/100/);
    const files = readdirSync(outDir);
    assert.equal(files.length, 1);
    assert.match(files[0] ?? '', /-smoke-test\.ndjson$/);
    const lines = readFileSync(join(outDir, files[0] ?? ''), 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) =>
          JSON.parse(l) as { t: string; topic: string; payload: Record<string, Record<string, unknown>> },
      );
    assert.ok(lines.length >= 4);
    assert.ok(lines.every((l) => typeof l.t === 'string' && typeof l.topic === 'string'));
    assert.ok(lines.some((l) => l.topic.endsWith('/request') && l.payload.pushing?.command === 'pushall'));
    assert.ok(lines.some((l) => l.topic.endsWith('/report') && l.payload.info?.command === 'get_version'));
  });

  test('record.ts: wrong access code is reported as a login problem', async () => {
    const file = envFile('wrong-code.env', {
      PRINTER_HOST: '127.0.0.1',
      PRINTER_SERIAL: SERIAL,
      PRINTER_ACCESS_CODE: '00000000',
      PRINTER_MQTT_PORT: String(mqtt.port),
      PRINTER_CONNECT_TIMEOUT_MS: '3000',
    });
    assertCleanFailure(
      await runScript(['printer/record.ts', '--out-dir', join(tmp, 'rec-wrong')], file),
      /refused the MQTT login/,
    );
  });

  test('send.ts pushall and get-version show the answer', async () => {
    const a = await runScript(['printer/send.ts', 'pushall', '--wait', '1.5', '--no-save'], env);
    assert.equal(a.code, 0, a.stderr);
    assert.match(a.stdout, /REPLY full state: \d+ keys/);
    const b = await runScript(['printer/send.ts', 'get-version', '--wait', '1.5', '--no-save'], env);
    assert.match(b.stdout, /REPLY get_version \(serial numbers not shown\)/);
    assert.match(b.stdout, /sw_ver=01\.03\.00\.00/);
    assert.doesNotMatch(b.stdout, new RegExp(SERIAL));
  });

  test('send.ts light on --yes publishes compact JSON and sees the answer', async () => {
    const before = mqtt.requests.length;
    const r = await runScript(['printer/send.ts', 'light', 'on', '--yes', '--wait', '1.5', '--no-save'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /done: 1 answer\(s\) to system\.ledctrl seen/);
    const sent = mqtt.requests.slice(before).find((m) => JSON.stringify(m).includes('ledctrl'));
    assert.ok(sent, 'the broker received the command');
  });

  test('send.ts project-file refuses to start on a busy printer', async () => {
    // The fake printer reports RUNNING, so the start must be refused before anything is sent.
    const before = mqtt.requests.length;
    const r = await runScript(
      [
        'printer/send.ts',
        'project-file',
        'cube.gcode.3mf',
        '--plate',
        '1',
        '--external',
        '--md5',
        '0'.repeat(32),
        '--plate-clear',
        '--yes',
        '--no-save',
      ],
      env,
    );
    assertCleanFailure(r, /printer is busy|not starting/);
    assert.ok(!mqtt.requests.slice(before).some((m) => JSON.stringify(m).includes('project_file')));
  });

  test('send.ts project-file sends nothing without --plate-clear, even with --yes', async () => {
    const before = mqtt.requests.length;
    const r = await runScript(
      [
        'printer/send.ts',
        'project-file',
        'cube.gcode.3mf',
        '--plate',
        '1',
        '--external',
        '--md5',
        '0'.repeat(32),
        '--yes',
        '--no-save',
      ],
      env,
    );
    assertCleanFailure(r, /needs --plate-clear/);
    assert.equal(mqtt.requests.length, before, 'no request reached the broker');
  });

  test('upload.ts put, list, size check and rm over implicit FTPS with session reuse', async () => {
    const local = join(tmp, 'smoke.gcode.3mf');
    writeFileSync(local, Buffer.alloc(200_000, 7));
    const put = await runScript(['printer/upload.ts', 'put', local], env);
    assert.equal(put.code, 0, put.stderr + put.stdout);
    assert.match(put.stdout, /size check OK: 200000 bytes/);
    assert.equal(ftps.files.get('smoke.gcode.3mf')?.length, 200_000);
    const list = await runScript(['printer/upload.ts', 'list'], env);
    assert.match(list.stdout, /smoke\.gcode\.3mf/);
    const rm = await runScript(['printer/upload.ts', 'rm', 'smoke.gcode.3mf', '--yes'], env);
    assert.equal(rm.code, 0, rm.stderr);
    assert.equal(ftps.files.has('smoke.gcode.3mf'), false);
    assert.ok(ftps.dataReuse.length >= 2);
    assert.ok(ftps.dataReuse.every(Boolean), 'every data connection resumed the TLS session');
  });

  test('upload.ts prints FTP errors verbatim (553)', async () => {
    const local = join(tmp, 'smoke2.gcode.3mf');
    writeFileSync(local, Buffer.alloc(10, 1));
    const r = await runScript(['printer/upload.ts', 'put', local, '--as', 'cache/x.gcode.3mf'], env);
    assertCleanFailure(r, /FTP error: 553 Could not create file\./);
  });
});
