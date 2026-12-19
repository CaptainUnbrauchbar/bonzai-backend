// The kiosk proxy (deploy/ansible/roles/kiosk/files/proxy.mjs) as the kiosk's Chromium meets it: run as its own
// process against a bridge that is down, then against a small stand-in bridge.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PROXY = join(import.meta.dirname, '..', 'deploy', 'ansible', 'roles', 'kiosk', 'files', 'proxy.mjs');
const TOKEN = 'test-panel-token-0123456789';

async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string };

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () =>
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
      );
    });
    request.on('error', reject);
    request.end();
  });
}

const NAVIGATE = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', accept: 'text/html' };

describe('the kiosk proxy', () => {
  let proxy: ChildProcess;
  let proxyPort = 0;
  let bridgePort = 0;
  let credentials = '';
  let bridge: http.Server | null = null;
  const seen: http.IncomingHttpHeaders[] = [];
  let proxyLog = '';

  beforeAll(async () => {
    credentials = mkdtempSync(join(tmpdir(), 'kiosk-proxy-'));
    writeFileSync(join(credentials, 'panel-token'), `${TOKEN}\n`);
    proxyPort = await freePort();
    bridgePort = await freePort();
    proxy = spawn(process.execPath, [PROXY], {
      env: {
        ...process.env,
        KIOSK_PROXY_PORT: String(proxyPort),
        BRIDGE_PORT: String(bridgePort),
        CREDENTIALS_DIRECTORY: credentials,
        KIOSK_STATE_FILE: join(credentials, 'state.json'),
        KIOSK_STANDBY_IMAGE: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proxy.stderr?.on('data', (chunk: Buffer) => (proxyLog += chunk.toString()));
    await new Promise<void>((resolve, reject) => {
      proxy.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('listening')) resolve();
      });
      proxy.on('exit', (code) => reject(new Error(`proxy exited with ${code}`)));
    });
  });

  afterAll(async () => {
    proxy?.kill();
    if (bridge) await new Promise<void>((resolve) => bridge?.close(() => resolve()));
    rmSync(credentials, { recursive: true, force: true });
  });

  describe('while the bridge is down', () => {
    it('answers a page load with a waiting page that loads the address again every 3 s', async () => {
      const answer = await get(proxyPort, '/panel?lang=de', NAVIGATE);
      expect(answer.status).toBe(503);
      expect(answer.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(answer.headers['cache-control']).toBe('no-store');
      expect(answer.headers['retry-after']).toBe('3');
      expect(answer.body).toContain('<meta http-equiv="refresh" content="3">');
      expect(answer.body).toContain('Die Bridge startet');
      expect(answer.body).toContain('The bridge is starting');
      // Self-contained: no script, nothing loaded from anywhere, and never the token.
      expect(answer.body).not.toMatch(/<script|src=|href=|url\(/i);
      expect(answer.body).not.toContain(TOKEN);
      expect(answer.headers['content-security-policy']).toContain("default-src 'none'");
    });

    it('takes a navigation without Fetch Metadata by its Accept header', async () => {
      const answer = await get(proxyPort, '/panel', { accept: 'text/html,application/xhtml+xml' });
      expect(answer.status).toBe(503);
      expect(answer.body).toContain('Die Bridge startet');
    });

    it('keeps the plain 502 for the page script, the API and a prefetch of the page', async () => {
      for (const [path, headers] of [
        ['/api/health', { accept: 'application/json', 'sec-fetch-dest': 'empty' }],
        ['/api/health', { accept: 'text/html' }],
        ['/panel/assets/panel.js', { 'sec-fetch-dest': 'script', accept: '*/*' }],
        ['/panel', { 'sec-fetch-dest': 'empty', accept: '*/*' }],
      ] as const) {
        const answer = await get(proxyPort, path, headers);
        expect(answer.status, path).toBe(502);
        expect(answer.headers['content-type'], path).toBe('text/plain; charset=utf-8');
      }
    });
  });

  it('logs one line for all the failed requests of the first minute, with no token or query', async () => {
    // The requests of the tests above and a few more, all against the same missing bridge.
    for (let i = 0; i < 5; i += 1) {
      await get(proxyPort, `/panel?lang=de&ticket=secret-ticket-${i}`, NAVIGATE);
      await get(proxyPort, '/api/health', { accept: 'application/json' });
    }
    const lines = proxyLog.split('\n').filter((line) => line.includes('bridge'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('bridge not reachable (ECONNREFUSED)');
    expect(proxyLog).not.toMatch(/secret-ticket|lang=de|\/api|\/panel/);
    expect(proxyLog).not.toContain(TOKEN);
  });

  describe('once the bridge is there', () => {
    let panelStatus = 200;

    beforeAll(async () => {
      bridge = http.createServer((request, response) => {
        seen.push(request.headers);
        if (request.url?.startsWith('/panel')) {
          response.writeHead(panelStatus, { 'content-type': 'text/html; charset=utf-8' });
          response.end('<!doctype html><title>panel</title>');
          return;
        }
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end('{"error":{"code":"unavailable","message":"Later."}}');
      });
      await new Promise<void>((resolve) => bridge?.listen(bridgePort, '127.0.0.1', resolve));
    });

    it("passes the bridge's page on, so the waiting page's next try brings the panel", async () => {
      const answer = await get(proxyPort, '/panel?lang=de', NAVIGATE);
      expect(answer.status).toBe(200);
      expect(answer.body).toBe('<!doctype html><title>panel</title>');
      // A page load carries no token; only /api/* does.
      expect(seen.at(-1)?.['x-api-key']).toBeUndefined();
      // The proxy says so once that the bridge is back.
      expect(proxyLog).toMatch(/bridge reachable again after \d+ s \(\d+ failed requests in that time\)/);
      expect(proxyLog).not.toContain(TOKEN);
    });

    it('shows the waiting page for a gateway error of a page load, and passes API answers on as they are', async () => {
      panelStatus = 503;
      const page = await get(proxyPort, '/panel', NAVIGATE);
      expect(page.status).toBe(503);
      expect(page.body).toContain('Die Bridge startet');
      panelStatus = 500;
      expect((await get(proxyPort, '/panel', NAVIGATE)).status).toBe(500);
      const api = await get(proxyPort, '/api/queue', { accept: 'application/json' });
      expect(api.status).toBe(503);
      expect(api.body).toContain('Later.');
      expect(seen.at(-1)?.['x-api-key']).toBe(TOKEN);
      panelStatus = 200;
    });
  });
});
