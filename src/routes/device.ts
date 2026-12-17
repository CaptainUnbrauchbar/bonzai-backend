// The device page for OrcaSlicer's Device tab (to-do orca-device-tab-page): the print status and the camera,
// read-only. Outside /api and without a token: OrcaSlicer loads the page itself without a key and adds the printer
// preset's API key (the slicer token) as `X-API-Key` only to the page's own requests, which go to /api like the
// app's. Static files from `public/device/` (no build step), served from a fixed list – nothing else of the folder
// and no path a request names can be reached. Read on every request: a few kilobytes, loaded once per view.

import { readFile } from 'node:fs/promises';
import type { Context } from 'hono';
import { createRouter } from '../lib/openapi.ts';

/** The page's address. */
export const DEVICE_PATH = '/device';

// `src/routes/` and `dist/routes/` are both two levels below the repository, whose files a release has.
const ROOT = new URL('../../public/device/', import.meta.url);

const ASSETS = new Map<string, { file: string; type: string }>([
  ['device.js', { file: 'device.js', type: 'text/javascript; charset=utf-8' }],
  ['logic.js', { file: 'logic.js', type: 'text/javascript; charset=utf-8' }],
  ['device.css', { file: 'device.css', type: 'text/css; charset=utf-8' }],
  // go2rtc's player, vendored unchanged (public/device/vendor/NOTICE).
  ['video-rtc.js', { file: 'vendor/video-rtc.js', type: 'text/javascript; charset=utf-8' }],
  // The two typefaces, Latin subsets, OFL (public/device/vendor/NOTICE): OrcaSlicer runs on Windows, where Inter is
  // not installed. The stylesheet names them relative to itself, so they are served beside it.
  ['inter-latin-wght-normal.woff2', { file: 'vendor/inter-latin-wght-normal.woff2', type: 'font/woff2' }],
  [
    'jetbrains-mono-latin-wght-normal.woff2',
    { file: 'vendor/jetbrains-mono-latin-wght-normal.woff2', type: 'font/woff2' },
  ],
]);

/**
 * Only the page's own files; no inline script or style. `connect-src 'self'` covers the same origin's `wss:` in
 * CSP 3 (Chromium, which WebView2 is). `media-src blob:` for the player's MSE (a MediaSource as a blob URL); WebRTC
 * needs no CSP source. `font-src 'self'` for the bundled typefaces. No images, no forms, no frames.
 */
export const DEVICE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const COMMON_HEADERS = {
  'Content-Security-Policy': DEVICE_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

async function serve(c: Context, file: string, type: string, cache: string) {
  const body = await readFile(new URL(file, ROOT));
  return c.body(body, 200, { ...COMMON_HEADERS, 'Content-Type': type, 'Cache-Control': cache });
}

export function deviceRoutes() {
  const app = createRouter();

  const page = (c: Context) => serve(c, 'index.html', 'text/html; charset=utf-8', 'no-store');
  app.get(DEVICE_PATH, page);
  app.get(`${DEVICE_PATH}/`, page);

  app.get(`${DEVICE_PATH}/assets/:name`, (c) => {
    const asset = ASSETS.get(c.req.param('name'));
    // Not found: the app's answer for an unknown path.
    if (!asset) return c.notFound();
    return serve(c, asset.file, asset.type, 'no-cache');
  });

  return app;
}
