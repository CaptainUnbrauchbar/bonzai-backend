// Loopback proxy between the touch display's Chromium and the bridge (role kiosk of the Ansible playbook).
//
// Chromium shows the bridge's pages (today the device page), and those pages call /api/*, which needs a token. The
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
// Settings come from the environment (the systemd unit sets them), the token from the systemd credential
// `panel-token` ($CREDENTIALS_DIRECTORY/panel-token). Nothing is logged but start, stop and error codes: never the
// token, headers, paths or query strings (a ticket stands in the query).
//
//   KIOSK_PROXY_HOST  address to listen on, default 127.0.0.1 (loopback only: this proxy holds a token)
//   KIOSK_PROXY_PORT  port to listen on, default 8788
//   BRIDGE_HOST       the bridge's address, default 127.0.0.1
//   BRIDGE_PORT       the bridge's port, default 8787

import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const listenHost = process.env.KIOSK_PROXY_HOST ?? '127.0.0.1';
const listenPort = Number(process.env.KIOSK_PROXY_PORT ?? 8788);
const bridgeHost = process.env.BRIDGE_HOST ?? '127.0.0.1';
const bridgePort = Number(process.env.BRIDGE_PORT ?? 8787);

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

const server = http.createServer((request, response) => {
  const upstream = bridgeRequest(request, {
    headers: bridgeHeaders(request, { addToken: isApi(request.url ?? '') }),
  });

  upstream.on('response', (answer) => {
    const headers = {};
    for (const [name, value] of Object.entries(answer.headers)) {
      if (!hopByHop.has(name)) headers[name] = value;
    }
    response.writeHead(answer.statusCode ?? 502, answer.statusMessage, headers);
    answer.pipe(response);
    answer.on('error', () => response.destroy());
  });
  upstream.on('error', (error) => {
    console.error(`kiosk-proxy: bridge request failed (${error.code ?? 'error'})`);
    if (response.headersSent) {
      response.destroy();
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
    console.error(`kiosk-proxy: bridge upgrade failed (${error.code ?? 'error'})`);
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
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  });
}
