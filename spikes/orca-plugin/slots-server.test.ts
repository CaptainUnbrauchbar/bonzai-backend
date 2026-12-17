// Tests of spike E's slots server: report -> snapshot, fixtures, the HTTP side with the bridge's token scheme, and
// the whole script against a fake printer (aedes broker; skipped without the openssl CLI).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { makeTestCert, startFakeMqtt } from '../printer/fake-printer.ts';
import type { FakeMqtt } from '../printer/fake-printer.ts';
import type { JsonObject } from '../printer/status.ts';
import { createSlotsServer, tokenMatches } from './slots-http.ts';
import { fixtureSource } from './slots-server.ts';
import { colorHex, parseFixture, snapshotFromReport } from './snapshot.ts';

const SPIKES = fileURLToPath(new URL('..', import.meta.url));
const REPORT = fileURLToPath(new URL('./fixtures/p2s-report.json', import.meta.url));
const SNAPSHOT = fileURLToPath(new URL('./fixtures/p2s-snapshot.json', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'spike-slots-'));

const readJson = (path: string): JsonObject => JSON.parse(readFileSync(path, 'utf8')) as JsonObject;
const fixedTimes = {
  connection: {
    reachable: true,
    since: '2026-12-16T11:00:00.000Z',
    lastReportAt: '2026-12-16T12:00:00.000Z',
  },
  options: {
    now: new Date('2026-12-16T12:00:00Z'),
    startedAt: new Date('2026-12-16T11:00:00Z'),
    source: 'replay' as const,
  },
};

describe('report -> snapshot', () => {
  test('the P2S fixture gives the committed snapshot (the Python tests read that file too)', () => {
    const fixture = parseFixture(readFileSync(REPORT, 'utf8'));
    assert.equal(fixture.kind, 'report');
    if (fixture.kind !== 'report') return;
    const snap = snapshotFromReport(fixture.state, fixedTimes.connection, fixedTimes.options);
    assert.deepEqual(JSON.parse(JSON.stringify(snap)), readJson(SNAPSHOT));
  });

  test('the snapshot passes the bridge schema (skipped without the root node_modules)', async (t) => {
    let schema: { safeParse(v: unknown): { success: boolean; error?: unknown } };
    try {
      ({ PrinterSnapshotSchema: schema } = await import('../../src/shared/printer.ts'));
    } catch {
      t.skip('npm install in the repository root first');
      return;
    }
    const result = schema.safeParse(readJson(SNAPSHOT));
    assert.equal(result.success, true, JSON.stringify(result.error));
  });

  test('trays: empty slot, Bambu tag, filament id, colour, remain', () => {
    const snap = readJson(SNAPSHOT) as unknown as {
      ams: { trays: Record<string, unknown>[] }[];
      external_spool: Record<string, unknown>;
    };
    const [t0, t1, t2, t3] = snap.ams[0]?.trays ?? [];
    assert.deepEqual(
      [t0?.present, t0?.material, t0?.filament_id, t0?.color_hex, t0?.remain_percent, t0?.bambu_spool],
      [true, 'PCTG', 'GFG97', '#161616FF', null, false],
    );
    assert.deepEqual([t1?.present, t1?.material, t1?.filament_id], [false, null, null]);
    assert.equal(t2?.material, 'TPU-AMS');
    assert.deepEqual([t3?.name, t3?.remain_percent, t3?.bambu_spool], ['PETG HF', 74, true]);
    assert.deepEqual(
      [snap.external_spool.material, snap.external_spool.filament_id, snap.external_spool.present],
      ['PPA-CF', 'GFN97', true],
    );
  });

  test('without tray_exist_bits a tray counts as present when it names a material', () => {
    const report = readJson(REPORT);
    const ams = (report.print as JsonObject).ams as JsonObject;
    delete ams.tray_exist_bits;
    ams.tray_now = '3';
    const snap = snapshotFromReport(report, fixedTimes.connection, fixedTimes.options);
    const trays = snap.ams[0]?.trays ?? [];
    assert.deepEqual(
      trays.map((t) => t.present),
      [true, null, true, true],
    );
    assert.deepEqual(
      trays.map((t) => t.in_use),
      [false, false, false, true],
    );
  });

  test('state while unreachable is unknown; a running print has a job', () => {
    const report = readJson(REPORT);
    Object.assign(report.print as JsonObject, { gcode_state: 'RUNNING', mc_percent: 42, layer_num: 3 });
    const running = snapshotFromReport(report, fixedTimes.connection, fixedTimes.options);
    assert.equal(running.state, 'printing');
    assert.equal(running.job?.progress_percent, 42);
    const offline = snapshotFromReport(
      report,
      { ...fixedTimes.connection, reachable: false },
      fixedTimes.options,
    );
    assert.equal(offline.state, 'unknown');
  });

  test('colorHex', () => {
    assert.equal(colorHex('ff8800ff'), '#FF8800FF');
    assert.equal(colorHex('FF8800'), '#FF8800');
    assert.equal(colorHex('00000000'), null);
    assert.equal(colorHex(''), null);
    assert.equal(colorHex('nope'), null);
  });

  test('fixtures: NDJSON recording, ready snapshot, garbage', () => {
    const lines = [
      { t: 'x', topic: 'device/SERIAL/request', payload: { pushing: { command: 'pushall' } } },
      {
        t: 'x',
        topic: 'device/SERIAL/report',
        payload: { print: { gcode_state: 'IDLE', ams: { tray_now: '1' } } },
      },
      { t: 'x', topic: 'device/SERIAL/report', payload: { print: { ams: { tray_now: '2' } } } },
    ];
    const rec = parseFixture(lines.map((l) => JSON.stringify(l)).join('\n'));
    assert.equal(rec.kind, 'report');
    if (rec.kind === 'report') {
      assert.deepEqual(rec.state, { print: { gcode_state: 'IDLE', ams: { tray_now: '2' } } });
    }
    assert.equal(parseFixture(readFileSync(SNAPSHOT, 'utf8')).kind, 'snapshot');
    assert.throws(() => parseFixture('hello'), /neither a report/);
  });
});

describe('HTTP', () => {
  const fixture = join(tmp, 'report.json');
  writeFileSync(fixture, readFileSync(REPORT));
  const log: string[] = [];
  const server = createSlotsServer({ snapshot: fixtureSource(fixture), key: 'k3y', log: (l) => log.push(l) });
  let base = '';
  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  test('tokenMatches', () => {
    assert.equal(tokenMatches('Bearer k3y', 'k3y'), true);
    assert.equal(tokenMatches('bearer   k3y ', 'k3y'), true);
    assert.equal(tokenMatches('Bearer nope', 'k3y'), false);
    assert.equal(tokenMatches('k3y', 'k3y'), false);
    assert.equal(tokenMatches(undefined, 'k3y'), false);
  });

  test('without or with a wrong token: 401', async () => {
    assert.equal((await fetch(`${base}/api/printer`)).status, 401);
    const wrong = await fetch(`${base}/api/printer`, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
    assert.equal(((await wrong.json()) as { error: { code: string } }).error.code, 'invalid_token');
  });

  test('GET /api/health and /api/printer', async () => {
    const auth = { headers: { Authorization: 'Bearer k3y' } };
    const health = (await (await fetch(`${base}/api/health`, auth)).json()) as { status: string };
    assert.equal(health.status, 'ok');
    const res = await fetch(`${base}/api/printer`, auth);
    assert.equal(res.status, 200);
    const snap = (await res.json()) as { schema_version: number; source: string; ams: unknown[] };
    assert.equal(snap.schema_version, 1);
    assert.equal(snap.source, 'replay');
    assert.equal(snap.ams.length, 1);
    assert.equal((await fetch(`${base}/api/other`, auth)).status, 404);
    assert.ok(
      log.every((l) => !l.includes('k3y')),
      'the token is never logged',
    );
  });

  test('the fixture is read again on every request', async () => {
    const auth = { headers: { Authorization: 'Bearer k3y' } };
    const report = readJson(REPORT);
    const trays = (((report.print as JsonObject).ams as JsonObject).ams as JsonObject[])[0]
      ?.tray as JsonObject[];
    Object.assign(trays[1] ?? {}, { tray_type: 'PLA', tray_color: 'FF0000FF', tray_info_idx: 'GFA00' });
    ((report.print as JsonObject).ams as JsonObject).tray_exist_bits = 'f';
    writeFileSync(fixture, JSON.stringify(report));
    const snap = (await (await fetch(`${base}/api/printer`, auth)).json()) as {
      ams: { trays: { material: string | null; filament_id: string | null }[] }[];
    };
    assert.deepEqual([snap.ams[0]?.trays[1]?.material, snap.ams[0]?.trays[1]?.filament_id], ['PLA', 'GFA00']);
  });
});

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('slots-server.ts against a fake printer', () => {
  const cert = makeTestCert();
  let broker: FakeMqtt | undefined;
  let child: ChildProcess | undefined;
  let output = '';

  after(async () => {
    child?.kill();
    await broker?.close();
  });

  test('serves the AMS the printer reports', { skip: cert ? false : 'openssl CLI not found' }, async () => {
    if (!cert) return;
    const serial = '01P99A0TEST0001';
    broker = await startFakeMqtt(cert, serial, '13572468');
    const envPath = join(tmp, 'mqtt.env');
    writeFileSync(
      envPath,
      `PRINTER_HOST=127.0.0.1\nPRINTER_SERIAL=${serial}\nPRINTER_ACCESS_CODE=13572468\nPRINTER_MQTT_PORT=${broker.port}\n`,
    );
    const port = await freePort();
    child = spawn(
      process.execPath,
      ['orca-plugin/slots-server.ts', '--port', String(port), '--host', '127.0.0.1', '--key', 'k3y'],
      { cwd: SPIKES, env: { ...process.env, SPIKES_ENV_FILE: envPath, SPIKE_DEBUG: '' } },
    );
    child.stdout?.on('data', (c: Buffer) => (output += c.toString()));
    child.stderr?.on('data', (c: Buffer) => (output += c.toString()));

    const auth = { headers: { Authorization: 'Bearer k3y' } };
    let material: unknown;
    for (let i = 0; i < 100 && material !== 'PCTG'; i++) {
      broker.publish(readJson(REPORT));
      await new Promise((r) => setTimeout(r, 100));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/printer`, auth);
        if (res.status !== 200) continue;
        const snap = (await res.json()) as { source: string; ams: { trays: { material: unknown }[] }[] };
        assert.equal(snap.source, 'printer');
        material = snap.ams[0]?.trays[0]?.material;
      } catch {
        // not listening yet
      }
    }
    assert.equal(material, 'PCTG', output);
    assert.ok(
      broker.requests.some((r) => JSON.stringify(r).includes('pushall')),
      'sent pushall',
    );
    assert.match(output, /AMS 0\/0:PCTG GFG97 #161616FF/);
  });
});
