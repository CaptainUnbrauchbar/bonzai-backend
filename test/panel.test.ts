import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { pageBuildFromHtml } from '../public/panel/logic.js';
import { panelBuild } from '../src/routes/panel.ts';
import type { ErrorResponse } from '../src/shared/schemas.ts';
import { as, testApp } from './helpers.ts';

const ASSETS = [
  ['panel.js', 'text/javascript; charset=utf-8'],
  ['logic.js', 'text/javascript; charset=utf-8'],
  ['panel.css', 'text/css; charset=utf-8'],
  ['icon.svg', 'image/svg+xml'],
  ['inter-latin-wght-normal.woff2', 'font/woff2'],
  ['jetbrains-mono-latin-wght-normal.woff2', 'font/woff2'],
] as const;

function expectStrictHeaders(res: Response) {
  const csp = res.headers.get('Content-Security-Policy') ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("style-src 'self'");
  expect(csp).toContain("font-src 'self'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain('unsafe');
  // No live camera on the panel by default (AP-45).
  expect(csp).not.toContain('media-src');
  expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
}

describe('the touch-panel page (/panel, AP-45)', () => {
  it.each(['/panel', '/panel/'])('is served at %s without a token, never cached', async (path) => {
    const res = await testApp().request(path);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expectStrictHeaders(res);
    expect(await res.text()).toContain('<script type="module" src="/panel/assets/panel.js"></script>');
  });

  it('carries the build of the panel files, the same that GET /api/health names', async () => {
    const app = testApp();
    const html = await (await app.request('/panel')).text();
    const health = (await (await app.request('/api/health', { headers: as('panel') })).json()) as {
      panel_build: string;
    };

    expect(health.panel_build).toMatch(/^[0-9a-f]{16}$/);
    expect(pageBuildFromHtml(html)).toBe(health.panel_build);
    expect(html).toContain(`<meta name="panel-build" content="${panelBuild()}" />`);
    // Stable within the process: a restart of the same files gives the same value (it hashes only their content).
    expect(panelBuild()).toBe(health.panel_build);
    // The file itself has it empty; nothing of the environment is in it.
    const file = readFileSync(new URL('../public/panel/index.html', import.meta.url), 'utf8');
    expect(file).toContain('<meta name="panel-build" content="" />');
  });

  it('is the same with a token, which it does not need', async () => {
    const res = await testApp().request('/panel', { headers: as('panel') });

    expect(res.status).toBe(200);
  });

  it.each(ASSETS)('serves %s with its type and the same headers', async (name, type) => {
    const res = await testApp().request(`/panel/assets/${name}`);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe(type);
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    expectStrictHeaders(res);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(100);
  });

  it('serves every file the page and its script name', async () => {
    const app = testApp();
    const html = await (await app.request('/panel')).text();
    const script = await (await app.request('/panel/assets/panel.js')).text();
    const named = [
      ...[...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1] as string),
      ...[...script.matchAll(/from '\.\/([^']+)'/g)].map((m) => `/panel/assets/${m[1]}`),
    ];

    expect(named.length).toBeGreaterThanOrEqual(4);
    for (const path of named) expect((await app.request(path)).status, path).toBe(200);
  });

  it('serves Inter and JetBrains Mono woff2 as named by the stylesheet', async () => {
    const app = testApp();
    const css = await (await app.request('/panel/assets/panel.css')).text();
    const named = [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((m) => m[1] as string);

    expect(named.toSorted()).toEqual([
      'inter-latin-wght-normal.woff2',
      'jetbrains-mono-latin-wght-normal.woff2',
    ]);
    for (const name of named) {
      const res = await app.request(`/panel/assets/${name}`);
      expect(res.status, name).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('font/woff2');
      expect(
        Buffer.from(await res.arrayBuffer())
          .subarray(0, 4)
          .toString('latin1'),
      ).toBe('wOF2');
    }
  });

  it('has no inline script or style (CSP) and no text input controls (cage has no keyboard)', async () => {
    const html = await (await testApp().request('/panel')).text();

    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toContain('<style');
    expect(html).not.toMatch(/<(?:input|textarea|select)\b/i);
  });

  it('names the printer in the top bar without its state, and ends the bar with the plug button', () => {
    const html = readFileSync(new URL('../public/panel/index.html', import.meta.url), 'utf8');
    const topbar = html.slice(html.indexOf('<header class="topbar">'), html.indexOf('</header>'));

    // The queue column shows the printer's state (owner, 2026-12-19): no state word beside the name.
    expect(topbar).not.toContain('id="printer-state"');
    expect(html).toContain('id="printer-name"');
    // Plate type, chamber light, then the plug at the very right: the last button of the bar.
    const actions = topbar.slice(topbar.indexOf('class="topbar-actions"'));
    const order = ['id="btn-plate-type"', 'id="btn-light"', 'id="btn-plug"'].map((id) => actions.indexOf(id));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(actions.slice(order[2] as number)).not.toMatch(/<button\b[^>]*\bid="(?!btn-plug")/);
    expect(topbar.slice(0, topbar.indexOf('class="topbar-actions"'))).not.toContain('id="btn-plug"');
    // Variant A (owner, 2026-12-19): a plug icon, the watts, a chevron; the label names the plug for screen readers.
    const plug = actions.slice(order[2] as number, actions.indexOf('</button>', order[2] as number));
    expect(plug).toContain('plug-btn-icon');
    expect(plug).toContain('id="plug-value"');
    expect(plug).toContain('plug-btn-more');
    const script = readFileSync(new URL('../public/panel/panel.js', import.meta.url), 'utf8');
    expect(script).toContain(
      "plugBtn.setAttribute('aria-label', reading ? `${t.plug.title}: ${reading.text}` : t.plug.title);",
    );
  });

  it('has a refresh button in the head of the AMS card that refreshes the spool copy', () => {
    const html = readFileSync(new URL('../public/panel/index.html', import.meta.url), 'utf8');
    const script = readFileSync(new URL('../public/panel/panel.js', import.meta.url), 'utf8');
    const head = html.slice(html.indexOf('<section class="card ams-panel"'), html.indexOf('id="ams-list"'));

    expect(head).toContain('id="btn-ams-refresh"');
    expect(script).toContain("apiPost('/api/app-access/refresh')");
    expect(script).not.toContain("$('printer-state')");
  });

  it('calls only API endpoints that the panel token is allowed to use, and no camera endpoint', () => {
    const script = readFileSync(new URL('../public/panel/panel.js', import.meta.url), 'utf8');
    const paths = [...script.matchAll(/['"`](\/api\/[^'"`]+)['"`]/g)].map((m) => m[1] as string);

    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) {
      expect(path).not.toContain('/camera');
      expect(path).not.toContain('/speed');
      expect(path).not.toContain('/files/');
      expect(path).not.toContain('/gcode');
    }
    // It never uploads a job (`POST /api/jobs`), and it runs the queue through the job routes.
    expect(paths).not.toContain('/api/jobs');
    for (const action of ['release', 'hold', 'move', 'requeue']) {
      expect(paths).toContain(`/api/jobs/\${jobId}/${action}`);
    }
  });

  it.each([
    '/panel/assets/unknown.js',
    '/panel/assets/index.html',
    '/panel/assets/logic.d.ts',
    '/panel/assets/video-rtc.js',
    '/panel/assets/..%2F..%2F..%2Fpackage.json',
    '/panel/assets/..%2Findex.html',
    '/panel/assets/%2e%2e%2f%2e%2e%2f.env',
    '/panel/assets/',
    '/panel/index.html',
    '/panel/../package.json',
  ])('answers %s with 404 and nothing of the folder', async (path) => {
    const res = await testApp().request(path);

    expect(res.status).toBe(404);
    expect(((await res.json()) as ErrorResponse).error.code).toBe('not_found');
  });

  it('is configured in the Ansible kiosk role with 30 s dim and +60 s off timings', () => {
    const defaults = readFileSync(
      new URL('../deploy/ansible/roles/kiosk/defaults/main.yml', import.meta.url),
      'utf8',
    );

    expect(defaults).toContain(
      `kiosk_url: 'http://127.0.0.1:{{ kiosk_proxy_port }}/panel?lang=de&dim={{ kiosk_idle_dim_seconds }}&off={{ 0 if kiosk_off_mode == "wlr-randr" else kiosk_idle_off_seconds }}'`,
    );
    expect(defaults).toContain('kiosk_idle_dim_seconds: 30');
    expect(defaults).toContain('kiosk_idle_off_seconds: 60');
    expect(defaults).toContain('kiosk_brightness_standby: 10');
    expect(defaults).toContain('kiosk_off_mode: wlr-randr');
  });
});
