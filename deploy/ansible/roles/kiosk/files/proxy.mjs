// Loopback proxy between the touch display's Chromium and the bridge (role kiosk of the Ansible playbook).
//
// Chromium shows the bridge's touch-panel page (/panel), and that page calls /api/*, which needs a token. The
// panel's token must never reach the browser, so the proxy adds it: Chromium talks to this proxy, the proxy talks to
// the bridge.
//
//  - Requests to /api/*: any incoming X-API-Key and Authorization header is removed and X-API-Key is set to the
//    panel token.
//  - WebSocket upgrades are forwarded without a key: the page fetches a ticket (a request to /api/*, which carries
//    the token here) and opens the socket with that ticket in the query.
//  - Origin: the bridge's origin guard accepts only configured origins and its own loopback origin. A page loaded
//    from this proxy sends `Origin: http://<proxy>`; the proxy rewrites that to `http://<bridge>`. Host is
//    rewritten to the bridge as well. Any other origin is passed on unchanged and refused by the bridge.
//
//  - A page the browser navigates to (not /api/*) that the bridge cannot answer – it is down or still starting –
//    gets a small page of the proxy's own instead of an error: it says that the bridge is starting and loads the
//    same address again every 3 s, so the kiosk comes back by itself (Chromium never retries a failed navigation,
//    and its plain error page has no script). Self-contained, no token, no external asset.
//
//  - Local kiosk helper routes (never forwarded to the bridge, never carry a token):
//      * GET /kiosk/standby  serves KIOSK_STANDBY_IMAGE (JPEG/PNG/WebP) when present, else 404.
//      * GET /kiosk/events   Server-Sent Events pushing power-state changes from KIOSK_STATE_FILE (tmpfs) so
//                            /panel shows the standby lockscreen and enters low-power sleep in lockstep with
//                            bruno-kiosk-idle.service.
//
// Settings come from the environment (the systemd unit sets them), the token from the systemd credential
// `panel-token` ($CREDENTIALS_DIRECTORY/panel-token). Nothing is logged but start, stop and error codes: never the
// token, headers, paths or query strings (a ticket stands in the query). While the bridge is down the waiting page
// retries every 3 s, so its failures are rate-limited (proxy-down-log.mjs): a line at the first failure, a summary
// at most once a minute, a line when the bridge answers again.
//
//   KIOSK_PROXY_HOST     address to listen on, default 127.0.0.1 (loopback only: this proxy holds a token)
//   KIOSK_PROXY_PORT     port to listen on, default 8788
//   BRIDGE_HOST          the bridge's address, default 127.0.0.1
//   BRIDGE_PORT          the bridge's port, default 8787
//   KIOSK_STATE_FILE     JSON file written by display-idle.mjs (default /run/bruno-kiosk-idle/state.json)
//   KIOSK_STANDBY_IMAGE  optional standby image path (default /etc/bruno-kiosk/standby.jpg)

import { readFile, readFileSync, watch } from 'node:fs';
import http from 'node:http';
import { basename, dirname, join } from 'node:path';
import { createBridgeDownLog } from './proxy-down-log.mjs';

const listenHost = process.env.KIOSK_PROXY_HOST ?? '127.0.0.1';
const listenPort = Number(process.env.KIOSK_PROXY_PORT ?? 8788);
const bridgeHost = process.env.BRIDGE_HOST ?? '127.0.0.1';
const bridgePort = Number(process.env.BRIDGE_PORT ?? 8787);
const stateFile = (process.env.KIOSK_STATE_FILE ?? '/run/bruno-kiosk-idle/state.json').trim() || null;
const standbyImageFile = (process.env.KIOSK_STANDBY_IMAGE ?? '/etc/bruno-kiosk/standby.jpg').trim() || null;

for (const [name, port] of [
  ['KIOSK_PROXY_PORT', listenPort],
  ['BRIDGE_PORT', bridgePort],
]) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`kiosk-proxy: ${name} is not a port number`);
    process.exit(1);
  }
}

if (!process.env.CREDENTIALS_DIRECTORY) {
  console.error(
    'kiosk-proxy: CREDENTIALS_DIRECTORY is not set (the unit needs LoadCredential=panel-token:...)',
  );
  process.exit(1);
}
let token;
try {
  token = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'panel-token'), 'utf8').trim();
} catch (error) {
  console.error(`kiosk-proxy: cannot read the panel token (${error.code ?? 'error'})`);
  process.exit(1);
}
if (token === '') {
  console.error('kiosk-proxy: the panel token is empty');
  process.exit(1);
}

const bridgeDownLog = createBridgeDownLog();

const ownOrigin = `http://127.0.0.1:${listenPort}`;
const bridgeOrigin = `http://127.0.0.1:${bridgePort}`;
const bridgeHostHeader = `127.0.0.1:${bridgePort}`;

// Headers that belong to one connection and are not passed on (RFC 9110, 7.6.1); a WebSocket upgrade keeps its own.
const hopByHop = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
]);

function isApi(url) {
  return url === '/api' || url.startsWith('/api/') || url.startsWith('/api?');
}

/** The headers for the bridge: the browser's, with Host, Origin and the token set as described above. */
function bridgeHeaders(request, { addToken }) {
  const headers = {};
  const upgrading = request.headers.upgrade !== undefined;
  for (const [name, value] of Object.entries(request.headers)) {
    if (!upgrading && hopByHop.has(name)) continue;
    headers[name] = value;
  }
  headers.host = bridgeHostHeader;
  if (headers.origin === ownOrigin) headers.origin = bridgeOrigin;
  if (addToken) {
    delete headers.authorization;
    headers['x-api-key'] = token;
  }
  return headers;
}

function bridgeRequest(request, options) {
  // agent: false = a connection of its own per request; nothing is kept open between a request and the next.
  return http.request({
    host: bridgeHost,
    port: bridgePort,
    method: request.method,
    path: request.url,
    agent: false,
    ...options,
  });
}

// --- local kiosk standby image & power-state SSE --------------------------------------------------------------

const VALID_POWER_STATES = new Set(['active', 'dimmed', 'standby', 'off']);
const MAX_SSE_CLIENTS = 8;
const sseClients = new Set();
let currentPowerState = 'active';
let stateWatcher = null;
let stateDirRetryTimer = null;

function detectImageMime(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function readPowerState() {
  if (!stateFile) return currentPowerState;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (typeof parsed?.state === 'string' && VALID_POWER_STATES.has(parsed.state)) {
      return parsed.state;
    }
  } catch {
    // Missing or mid-boot; keep last known state.
  }
  return currentPowerState;
}

function broadcastPowerState(next) {
  if (next === currentPowerState) return;
  currentPowerState = next;
  const payload = `data: ${JSON.stringify({ state: currentPowerState })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

function attachStateWatcher() {
  if (!stateFile || stateWatcher) return;
  const dir = dirname(stateFile);
  const name = basename(stateFile);
  try {
    stateWatcher = watch(dir, (_eventType, filename) => {
      if (filename && filename !== name) return;
      broadcastPowerState(readPowerState());
    });
    stateWatcher.on('error', () => {
      stateWatcher?.close();
      stateWatcher = null;
      scheduleStateWatcherRetry();
    });
    broadcastPowerState(readPowerState());
  } catch {
    scheduleStateWatcherRetry();
  }
}

function scheduleStateWatcherRetry() {
  if (!stateFile || stateDirRetryTimer) return;
  stateDirRetryTimer = setTimeout(() => {
    stateDirRetryTimer = null;
    attachStateWatcher();
  }, 5_000);
  stateDirRetryTimer.unref();
}

attachStateWatcher();

const sseKeepalive = setInterval(() => {
  for (const client of sseClients) {
    try {
      client.write(': keepalive\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
}, 60_000);
sseKeepalive.unref();

function serveStandbyImage(response) {
  if (!standbyImageFile) {
    response.writeHead(404, {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
    });
    response.end('No standby image configured.\n');
    return;
  }
  readFile(standbyImageFile, (error, body) => {
    if (error) {
      response.writeHead(404, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end('Standby image not found.\n');
      return;
    }
    const mime = detectImageMime(body);
    if (!mime) {
      response.writeHead(404, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end('Unsupported standby image format.\n');
      return;
    }
    response.writeHead(200, {
      'content-type': mime,
      'content-length': String(body.length),
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    response.end(body);
  });
}

function servePowerEvents(request, response) {
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Too many kiosk event listeners.\n');
    return;
  }
  currentPowerState = readPowerState();
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-content-type-options': 'nosniff',
  });
  response.write(`data: ${JSON.stringify({ state: currentPowerState })}\n\n`);
  sseClients.add(response);
  request.on('close', () => sseClients.delete(response));
  response.on('error', () => sseClients.delete(response));
}

// --- the page while the bridge is not there ------------------------------------------------------------------

/** Seconds between two tries of the waiting page. */
const WAITING_RETRY_S = 3;

/**
 * Whether a request is the browser loading a page (a navigation), not a call of the page's script: a GET outside
 * /api/ that Chromium marks as a document (`Sec-Fetch-Dest`), or – without that header – one that accepts HTML.
 */
function isPageLoad(request) {
  if (request.method !== 'GET' || isApi(request.url ?? '')) return false;
  const dest = request.headers['sec-fetch-dest'];
  if (typeof dest === 'string' && dest !== '') return dest === 'document' || dest === 'iframe';
  return String(request.headers.accept ?? '').includes('text/html');
}

const WAITING_PAGE = `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${WAITING_RETRY_S}">
<title>bruno</title>
<style>
html,body{height:100%;margin:0;background:#242428;color:#efeff0;font:15px/1.45 system-ui,'Segoe UI',Roboto,sans-serif}
body{display:flex;align-items:center;justify-content:center}
main{display:flex;flex-direction:column;gap:10px;padding:24px;text-align:center}
.state{font:500 13px/1.3 ui-monospace,'DejaVu Sans Mono',Consolas,monospace;color:#4db6ac}
.state::before{content:'[ ';color:#a3a3a8}.state::after{content:' ]';color:#a3a3a8}
h1{margin:0;font-size:22px;font-weight:600;letter-spacing:-0.01em}
p{margin:0;color:#b3b3b5}
.en{color:#a3a3a8;font-size:13px}
</style>
</head>
<body>
<main>
<span class="state">bridge startet</span>
<h1>Die Bridge startet …</h1>
<p>Das Panel lädt neu, sobald sie bereit ist – alle ${WAITING_RETRY_S} s ein neuer Versuch.</p>
<p class="en" lang="en">The bridge is starting. The panel reloads once it is ready – a new try every ${WAITING_RETRY_S} s.</p>
</main>
</body>
</html>
`;

/** The waiting page: 503 with Retry-After, never stored, nothing loaded from anywhere. */
function serveWaitingPage(response) {
  const body = Buffer.from(WAITING_PAGE, 'utf8');
  response.writeHead(503, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'retry-after': String(WAITING_RETRY_S),
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  response.end(body);
}

function pathnameOf(rawUrl) {
  try {
    return new URL(rawUrl || '/', ownOrigin).pathname;
  } catch {
    return '/';
  }
}

const server = http.createServer((request, response) => {
  const pathname = pathnameOf(request.url);
  if (request.method === 'GET' && pathname === '/kiosk/standby') {
    serveStandbyImage(response);
    return;
  }
  if (request.method === 'GET' && pathname === '/kiosk/events') {
    servePowerEvents(request, response);
    return;
  }

  const upstream = bridgeRequest(request, {
    headers: bridgeHeaders(request, { addToken: isApi(request.url ?? '') }),
  });
  const pageLoad = isPageLoad(request);

  upstream.on('response', (answer) => {
    bridgeDownLog.answered();
    // A bridge that answers a page load with a gateway error is not there yet either.
    if (pageLoad && [502, 503, 504].includes(answer.statusCode ?? 0)) {
      answer.resume();
      serveWaitingPage(response);
      return;
    }
    const headers = {};
    for (const [name, value] of Object.entries(answer.headers)) {
      if (!hopByHop.has(name)) headers[name] = value;
    }
    response.writeHead(answer.statusCode ?? 502, answer.statusMessage, headers);
    answer.pipe(response);
    answer.on('error', () => response.destroy());
  });
  upstream.on('error', (error) => {
    // Not the bridge's fault when the browser went away first (the destroy below ends the request).
    if (!response.destroyed) bridgeDownLog.failed(error.code);
    if (response.headersSent) {
      response.destroy();
    } else if (pageLoad) {
      serveWaitingPage(response);
    } else {
      response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('The bridge is not reachable.\n');
    }
  });
  // The browser went away: drop the request to the bridge too.
  response.on('close', () => upstream.destroy());
  request.pipe(upstream);
});

// WebSocket: hand the handshake to the bridge, then connect the two sockets.
server.on('upgrade', (request, socket, head) => {
  const upstream = bridgeRequest(request, { headers: bridgeHeaders(request, { addToken: false }) });

  upstream.on('upgrade', (answer, upstreamSocket, upstreamHead) => {
    bridgeDownLog.answered();
    const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
    for (let i = 0; i < answer.rawHeaders.length; i += 2) {
      lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstreamSocket.write(head);
    socket.pipe(upstreamSocket).pipe(socket);
    socket.on('error', () => upstreamSocket.destroy());
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('close', () => upstreamSocket.destroy());
    upstreamSocket.on('close', () => socket.destroy());
  });
  // The bridge refused the handshake (no ticket, origin, a full feed): pass its answer on as it is.
  upstream.on('response', (answer) => {
    bridgeDownLog.answered();
    const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
    for (let i = 0; i < answer.rawHeaders.length; i += 2) {
      if (!hopByHop.has(answer.rawHeaders[i].toLowerCase())) {
        lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
      }
    }
    lines.push('Connection: close');
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    answer.pipe(socket);
  });
  upstream.on('error', (error) => {
    if (!socket.destroyed) bridgeDownLog.failed(error.code);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.end();
});

server.on('clientError', (_error, socket) => {
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
});

server.on('error', (error) => {
  console.error(`kiosk-proxy: cannot listen on ${listenHost}:${listenPort} (${error.code ?? 'error'})`);
  process.exit(1);
});

server.listen(listenPort, listenHost, () => {
  console.log(`kiosk-proxy: listening on ${listenHost}:${listenPort}, bridge on 127.0.0.1:${bridgePort}`);
});

// systemd stops the unit with SIGTERM: close the listener, cut off the sockets that remain after a second.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    clearInterval(sseKeepalive);
    if (stateDirRetryTimer) clearTimeout(stateDirRetryTimer);
    stateWatcher?.close();
    for (const client of sseClients) client.end();
    sseClients.clear();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
