// The touch-panel page for the server's 8-inch display (AP-45, to-do touch-panel-layout): AMS management, machine
// queue, build plate type, deliberate plate clearance, compact active-print controls and chamber light.
//
// Served outside /api and without a token: Chromium runs inside `cage` on the server and loads this page through the
// kiosk loopback proxy (deploy/ansible/roles/kiosk/files/proxy.mjs), which attaches the panel token (`X-API-Key`) to
// `/api/*` requests and rewrites `Origin` and `Host` to loopback so the page never holds the token. Static files from
// `public/panel/` (no build step), served from a fixed allowlist – nothing else of the folder and no path a request
// names can be reached. Read on every request: a few kilobytes, loaded once at kiosk boot.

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

async function serve(c: Context, root: URL, file: string, type: string, cache: string) {
  const body = await readFile(new URL(file, root));
  return c.body(body, 200, { ...COMMON_HEADERS, 'Content-Type': type, 'Cache-Control': cache });
}

export function panelRoutes() {
  const app = createRouter();

  const page = (c: Context) => serve(c, ROOT, 'index.html', 'text/html; charset=utf-8', 'no-store');
  app.get(PANEL_PATH, page);
  app.get(`${PANEL_PATH}/`, page);

  app.get(`${PANEL_PATH}/assets/:name`, (c) => {
    const asset = ASSETS.get(c.req.param('name'));
    // Not found: the app's answer for an unknown path.
    if (!asset) return c.notFound();
    return serve(c, asset.root, asset.file, asset.type, 'no-cache');
  });

  return app;
}
