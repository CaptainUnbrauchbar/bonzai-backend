// The touch-panel page for the server's 8-inch display (AP-45, to-do touch-panel-layout): AMS management, machine
// queue, build plate type, deliberate plate clearance, compact active-print controls and chamber light.
//
// Served outside /api and without a token: Chromium runs inside `cage` on the server and loads this page through the
// kiosk loopback proxy (deploy/ansible/roles/kiosk/files/proxy.mjs), which attaches the panel token (`X-API-Key`) to
// `/api/*` requests and rewrites `Origin` and `Host` to loopback so the page never holds the token. Static files from
// `public/panel/` (no build step), served from a fixed allowlist – nothing else of the folder and no path a request
// names can be reached. Read on every request: a few kilobytes, loaded once at kiosk boot.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Context } from 'hono';
import { createRouter } from '../lib/openapi.ts';

/** The page's address. */
export const PANEL_PATH = '/panel';

// `src/routes/` and `dist/routes/` are both two levels below the repository, whose files a release has.
const ROOT = new URL('../../public/panel/', import.meta.url);
// Inter and JetBrains Mono (OFL 1.1) are vendored once under public/device/vendor/ (see its NOTICE).
const FONT_ROOT = new URL('../../public/device/vendor/', import.meta.url);

const ASSETS = new Map<string, { root: URL; file: string; type: string }>([
  ['panel.js', { root: ROOT, file: 'panel.js', type: 'text/javascript; charset=utf-8' }],
  ['logic.js', { root: ROOT, file: 'logic.js', type: 'text/javascript; charset=utf-8' }],
  ['panel.css', { root: ROOT, file: 'panel.css', type: 'text/css; charset=utf-8' }],
  ['icon.svg', { root: ROOT, file: 'icon.svg', type: 'image/svg+xml' }],
  [
    'inter-latin-wght-normal.woff2',
    { root: FONT_ROOT, file: 'inter-latin-wght-normal.woff2', type: 'font/woff2' },
  ],
  [
    'jetbrains-mono-latin-wght-normal.woff2',
    { root: FONT_ROOT, file: 'jetbrains-mono-latin-wght-normal.woff2', type: 'font/woff2' },
  ],
]);

/**
 * Only the page's own files; no inline script or style. `connect-src 'self'` covers the same origin's `ws:` / `wss:`
 * in CSP 3 (Chromium). `font-src 'self'` serves bundled Inter and JetBrains Mono offline (no font CDN). `img-src
 * 'self'` covers the icon and job thumbnails (`/api/jobs/{id}/thumbnail`). No live camera on the panel by default,
 * so no `media-src`. No forms, no frames.
 */
export const PANEL_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const COMMON_HEADERS = {
  'Content-Security-Policy': PANEL_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/** The `<meta>` of the page that carries its build (`panelBuild`); the file has it with an empty `content`. */
const BUILD_META = /(<meta name="panel-build" content=")[^"]*(")/;

let build: string | null = null;

/**
 * The build of the panel this bridge serves: the first 16 hex digits of a SHA-256 over the page and every file of its
 * allowlist, read once per process. It changes exactly when a release changes what the page loads – not at a restart
 * of the same release, and not with a release that leaves the panel alone (its page would be the same). Opaque: no
 * path, host or anything of the environment goes into it. The page carries it in a `<meta>` and compares it with
 * `GET /api/health` to reload itself after a deploy.
 */
export function panelBuild(): string {
  if (build !== null) return build;
  const hash = createHash('sha256');
  const files: [string, URL, string][] = [
    ['index.html', ROOT, 'index.html'],
    ...[...ASSETS].map(([name, asset]): [string, URL, string] => [name, asset.root, asset.file]),
  ];
  for (const [name, root, file] of files) {
    const body = readFileSync(new URL(file, root));
    hash.update(`${name}\0${body.length}\0`);
    hash.update(body);
  }
  build = hash.digest('hex').slice(0, 16);
  return build;
}

async function serve(c: Context, root: URL, file: string, type: string, cache: string) {
  const body = await readFile(new URL(file, root));
  return c.body(body, 200, { ...COMMON_HEADERS, 'Content-Type': type, 'Cache-Control': cache });
}

/** The page with its build in the `<meta name="panel-build">`. */
async function servePage(c: Context) {
  const html = (await readFile(new URL('index.html', ROOT), 'utf8')).replace(
    BUILD_META,
    `$1${panelBuild()}$2`,
  );
  return c.body(html, 200, {
    ...COMMON_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
}

export function panelRoutes() {
  const app = createRouter();
  // Pinned when the bridge starts, so that the value names the release that runs.
  panelBuild();

  app.get(PANEL_PATH, servePage);
  app.get(`${PANEL_PATH}/`, servePage);

  app.get(`${PANEL_PATH}/assets/:name`, (c) => {
    const asset = ASSETS.get(c.req.param('name'));
    // Not found: the app's answer for an unknown path.
    if (!asset) return c.notFound();
    return serve(c, asset.root, asset.file, asset.type, 'no-cache');
  });

  return app;
}
