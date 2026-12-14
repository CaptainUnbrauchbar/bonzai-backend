import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createUploadServer, safeFileName } from './upload-server.ts';
import { buildTest3mf } from './test-3mf.ts';
import { inspectZip } from './zip-inspect.ts';

const outDir = mkdtempSync(join(tmpdir(), 'spike-orca-'));
const log: string[] = [];
const server = createUploadServer({ outDir, apiKey: 'key123', log: (line) => log.push(line) });
let base = '';

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

test('GET /api/version answers like OctoPrint 1.x', async () => {
  const res = await fetch(`${base}/api/version`, { headers: { 'X-Api-Key': 'key123' } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { api: string; server: string; text: string };
  assert.equal(body.api, '0.1');
  assert.match(body.text, /^OctoPrint \d/);
});

test('a wrong API key gets 403', async () => {
  const res = await fetch(`${base}/api/version`, { headers: { 'X-Api-Key': 'nope' } });
  assert.equal(res.status, 403);
});

test('POST /api/files/local stores the file, logs fields, never prints', async () => {
  log.length = 0;
  const form = new FormData();
  form.append('file', new Blob([Uint8Array.from(buildTest3mf(2))]), 'My Part.gcode.3mf');
  form.append('print', 'true');
  form.append('select', 'false');
  const res = await fetch(`${base}/api/files/local`, {
    method: 'POST',
    headers: { 'X-Api-Key': 'key123', 'User-Agent': 'test-agent' },
    body: form,
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as {
    files: { local: { name: string } };
    done: boolean;
    effectivePrint: boolean;
  };
  assert.equal(body.files.local.name, 'My Part.gcode.3mf');
  assert.equal(body.done, true);
  assert.equal(body.effectivePrint, false);
  assert.ok(res.headers.get('location')?.endsWith('/api/files/local/My%20Part.gcode.3mf'));
  // The ZIP report is logged after the response; wait for it.
  for (let i = 0; i < 50 && !log.some((l) => l.includes('plates found')); i++)
    await new Promise((r) => setTimeout(r, 20));
  const text = log.join('\n');
  assert.match(text, /header user-agent: test-agent/);
  assert.match(text, /field print = "true"/);
  assert.match(text, /asked to PRINT after upload: ignored/);
  assert.match(text, /Metadata\/slice_info\.config present: yes/);
  assert.match(text, /plates found: 1, 2/);
  const stored = readdirSync(outDir);
  assert.equal(stored.length, 1);
  assert.equal(readFileSync(join(outDir, stored[0] ?? '')).length, buildTest3mf(2).length);
});

test('a file that is not a ZIP is reported as such', async () => {
  log.length = 0;
  const form = new FormData();
  form.append('file', new Blob(['G28\n']), 'plain.gcode');
  const res = await fetch(`${base}/api/files/local`, {
    method: 'POST',
    headers: { 'X-Api-Key': 'key123' },
    body: form,
  });
  assert.equal(res.status, 201);
  for (let i = 0; i < 50 && !log.some((l) => l.includes('NOT a readable ZIP')); i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.ok(log.some((l) => l.includes('NOT a readable ZIP')));
});

test('helpers: file names are made safe, the test 3mf has md5 files per plate', async () => {
  assert.equal(safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(safeFileName('C:\\x\\a<b>.gcode.3mf'), 'a_b_.gcode.3mf');
  const dir = mkdtempSync(join(tmpdir(), 'spike-zip-'));
  const path = join(dir, 't.gcode.3mf');
  writeFileSync(path, buildTest3mf(1));
  const report = await inspectZip(path);
  assert.deepEqual(report.plates, [1]);
  assert.ok(report.entries.some((e) => e.name === 'Metadata/plate_1.gcode.md5'));
});
