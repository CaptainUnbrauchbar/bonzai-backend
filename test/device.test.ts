import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ErrorResponse } from '../src/shared/schemas.ts';
import { as, testApp } from './helpers.ts';

const ASSETS = [
  ['device.js', 'text/javascript; charset=utf-8'],
  ['logic.js', 'text/javascript; charset=utf-8'],
  ['device.css', 'text/css; charset=utf-8'],
  ['video-rtc.js', 'text/javascript; charset=utf-8'],
  ['inter-latin-wght-normal.woff2', 'font/woff2'],
  ['jetbrains-mono-latin-wght-normal.woff2', 'font/woff2'],
] as const;

function expectStrictHeaders(res: Response) {
  const csp = res.headers.get('Content-Security-Policy') ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("font-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain('unsafe');
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
}

describe('the device page for OrcaSlicer', () => {
  it.each(['/device', '/device/'])('is served at %s without a token, never cached', async (path) => {
    const res = await testApp().request(path);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expectStrictHeaders(res);
    expect(await res.text()).toContain('<script type="module" src="/device/assets/device.js"></script>');
  });

  it('is the same with a token, which it does not need', async () => {
    const res = await testApp().request('/device', { headers: as('slicer') });

    expect(res.status).toBe(200);
  });

  it.each(ASSETS)('serves %s with its type and the same headers', async (name, type) => {
    const res = await testApp().request(`/device/assets/${name}`);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe(type);
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    expectStrictHeaders(res);
    expect((await res.text()).length).toBeGreaterThan(100);
  });

  it('serves every file the page and its script name', async () => {
    const app = testApp();
    const html = await (await app.request('/device')).text();
    const script = await (await app.request('/device/assets/device.js')).text();
    const named = [
      ...[...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1] as string),
      ...[...script.matchAll(/from '\.\/([^']+)'/g)].map((m) => `/device/assets/${m[1]}`),
    ];

    expect(named.length).toBeGreaterThanOrEqual(4);
    for (const path of named) expect((await app.request(path)).status, path).toBe(200);
  });

  it('serves the typefaces the stylesheet names, as woff2, and nothing else it names', async () => {
    const app = testApp();
    const css = await (await app.request('/device/assets/device.css')).text();
    const named = [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((m) => m[1] as string);

    expect(named.toSorted()).toEqual([
      'inter-latin-wght-normal.woff2',
      'jetbrains-mono-latin-wght-normal.woff2',
    ]);
    for (const name of named) {
      const res = await app.request(`/device/assets/${name}`);
      expect(res.status, name).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('font/woff2');
      expect(
        Buffer.from(await res.arrayBuffer())
          .subarray(0, 4)
          .toString('latin1'),
      ).toBe('wOF2');
    }
  });

  it('has no inline script or style, which the CSP would block', async () => {
    const html = await (await testApp().request('/device')).text();

    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toContain('<style');
  });

  it.each([
    '/device/assets/unknown.js',
    '/device/assets/index.html',
    '/device/assets/NOTICE',
    '/device/assets/vendor%2Fvideo-rtc.js',
    '/device/assets/..%2F..%2F..%2Fpackage.json',
    '/device/assets/..%2Findex.html',
    '/device/assets/%2e%2e%2f%2e%2e%2f.env',
    '/device/assets/logic.d.ts',
    '/device/assets/',
    '/device/index.html',
    '/device/vendor/video-rtc.js',
    '/device/../package.json',
  ])('answers %s with 404 and nothing of the folder', async (path) => {
    const res = await testApp().request(path);

    expect(res.status).toBe(404);
    expect(((await res.json()) as ErrorResponse).error.code).toBe('not_found');
  });

  it("vendors go2rtc's player unchanged, as its notice says", () => {
    const notice = readFileSync(new URL('../public/device/vendor/NOTICE', import.meta.url), 'utf8');
    const player = readFileSync(new URL('../public/device/vendor/video-rtc.js', import.meta.url));

    expect(notice).toContain('Tag:     v1.10.0');
    expect(notice).toContain('MIT License');
    const sha = /SHA-256: ([0-9a-f]{64})/.exec(notice)?.[1];
    expect(createHash('sha256').update(player).digest('hex')).toBe(sha);
  });

  it('bundles the typefaces unchanged from their npm packages, as the notice says, with their licences', () => {
    const dir = new URL('../public/device/vendor/', import.meta.url);
    const notice = readFileSync(new URL('NOTICE', dir), 'utf8');

    expect(notice).toContain('@fontsource-variable/inter 5.3.2');
    expect(notice).toContain('@fontsource-variable/jetbrains-mono 5.3.1');
    for (const file of ['inter-latin-wght-normal.woff2', 'jetbrains-mono-latin-wght-normal.woff2']) {
      const sha = new RegExp(`${file}[\\s\\S]*?SHA-256: ([0-9a-f]{64})`).exec(notice)?.[1];
      expect(
        createHash('sha256')
          .update(readFileSync(new URL(file, dir)))
          .digest('hex'),
        file,
      ).toBe(sha);
    }
    for (const licence of ['OFL-Inter.txt', 'OFL-JetBrainsMono.txt']) {
      expect(readFileSync(new URL(licence, dir), 'utf8'), licence).toContain(
        'SIL OPEN FONT LICENSE Version 1.1',
      );
    }
  });

  it('sends the player nothing but what the camera relay passes: mode webrtc and mse, no STUN server', () => {
    const script = readFileSync(new URL('../public/device/device.js', import.meta.url), 'utf8');

    expect(script).toContain("this.mode = 'webrtc,mse';");
    expect(script).toContain('iceServers: []');
  });
});
