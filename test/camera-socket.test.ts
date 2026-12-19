// The camera WebSocket end to end: the bridge on 127.0.0.1 with the WebSocket server of src/index.ts, a `ws` client
// that sends the headers a browser would, and a fake go2rtc – a WebSocket server that answers like go2rtc's
// `/api/ws` – in place of the real one.

import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createGo2rtcConnector } from '../src/adapters/camera/go2rtc.ts';
import { silentLogger, type Logger } from '../src/lib/log.ts';
import { createTicketStore, type TicketStore } from '../src/lib/tickets.ts';
import { createWebSocketServer, WEBSOCKET_MAX_PAYLOAD } from '../src/lib/websocket.ts';
import { CAMERA_CLOSE, createCameraRelay, type CameraRelay } from '../src/services/camera/relay.ts';
import { CameraStatusSchema } from '../src/shared/camera.ts';
import { LiveTicketSchema } from '../src/shared/live.ts';
import type { Role } from '../src/shared/roles.ts';
import type { ErrorResponse } from '../src/shared/schemas.ts';
import { APP_ORIGIN, as, capturingLogger, TEST_TOKENS, testApp, testPrinter } from './helpers.ts';

const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n';
const MIME = 'video/mp4; codecs="avc1.640029"';
const SEGMENT = Buffer.from([0, 0, 0, 24, 0x6d, 0x6f, 0x6f, 0x66, 1, 2, 3, 4]);

/** A stand-in for go2rtc's `/api/ws`: answers an offer and `mse` the way go2rtc does, and records what it got. */
async function fakeGo2rtc() {
  const requests: { path: string; query: URLSearchParams; origin: string | undefined }[] = [];
  const received: string[] = [];
  const sockets: WebSocket[] = [];
  const closed: number[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server.on('connection', (socket, req: IncomingMessage) => {
    const url = new URL(req.url ?? '/', 'http://go2rtc');
    requests.push({ path: url.pathname, query: url.searchParams, origin: req.headers.origin });
    sockets.push(socket);
    socket.on('close', (code) => closed.push(code));
    socket.on('message', (data, isBinary) => {
      if (isBinary) return;
      const text = String(data);
      received.push(text);
      const message = JSON.parse(text) as { type: string; value: string };
      if (message.type === 'webrtc/offer') {
        socket.send(JSON.stringify({ type: 'webrtc/answer', value: SDP }));
        socket.send(
          JSON.stringify({
            type: 'webrtc/candidate',
            value: 'candidate:1 1 udp 2130706431 127.0.0.1 8555 typ host',
          }),
        );
      }
      if (message.type === 'mse') {
        socket.send(JSON.stringify({ type: 'mse', value: MIME }));
        socket.send(SEGMENT, { binary: true });
      }
    });
  });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const stop = () =>
    new Promise<void>((resolve) => {
      for (const socket of server.clients) socket.terminate();
      server.close(() => resolve());
    });
  return { url: `http://127.0.0.1:${port}`, port, requests, received, sockets, closed, stop };
}

type Go2rtc = Awaited<ReturnType<typeof fakeGo2rtc>>;
type Running = { base: string; camera: CameraRelay | null; server: ServerType; go2rtc: Go2rtc };
const running: Running[] = [];

afterEach(async () => {
  for (const { camera, server, go2rtc } of running.splice(0)) {
    await camera?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await go2rtc.stop();
  }
});

async function start(
  options: {
    maxClients?: number;
    tickets?: TicketStore;
    log?: Logger;
    noCamera?: boolean;
    go2rtcUrl?: string;
  } = {},
): Promise<Running> {
  const go2rtc = await fakeGo2rtc();
  const log = options.log ?? silentLogger;
  const camera = options.noCamera
    ? null
    : createCameraRelay({
        connect: createGo2rtcConnector({
          url: options.go2rtcUrl ?? go2rtc.url,
          streams: { '1080p': 'printer', '720p': 'printer_720p' },
        }),
        log,
        maxClients: options.maxClients,
      });
  const app = testApp({}, log, testPrinter(), { tickets: options.tickets, camera });
  const server = serve({
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port: 0,
    websocket: { server: createWebSocketServer() },
  });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const run = { base: `127.0.0.1:${port}`, camera, server, go2rtc };
  running.push(run);
  return run;
}

async function fetchTicket(base: string, role: Role = 'admin', path = '/api/camera/live'): Promise<string> {
  const res = await fetch(`http://${base}${path}/ticket`, {
    method: 'POST',
    headers: as(role, { Origin: APP_ORIGIN }),
  });
  expect(res.status).toBe(200);
  return LiveTicketSchema.parse(await res.json()).ticket;
}

type Viewer = { socket: WebSocket; texts: { type: string; value?: unknown }[]; binaries: Buffer[] };

/** Opens the camera WebSocket; resolves once it is open, or rejects with the HTTP status. */
function connect(
  base: string,
  {
    ticket,
    headers = { Origin: APP_ORIGIN },
    query = '',
  }: { ticket?: string; headers?: Record<string, string>; query?: string },
): Promise<Viewer> {
  const params = ticket === undefined ? query : `ticket=${encodeURIComponent(ticket)}${query}`;
  const socket = new WebSocket(`ws://${base}/api/camera/live${params ? `?${params}` : ''}`, { headers });
  const viewer: Viewer = { socket, texts: [], binaries: [] };
  socket.on('message', (data, isBinary) => {
    if (isBinary) viewer.binaries.push(data as Buffer);
    else viewer.texts.push(JSON.parse(String(data)) as Viewer['texts'][number]);
  });
  return new Promise((resolve, reject) => {
    socket.on('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP ${res.statusCode}`));
      socket.terminate();
    });
    socket.on('error', reject);
    socket.on('open', () => resolve(viewer));
  });
}

const closeOf = (socket: WebSocket) =>
  new Promise<{ code: number; reason: string }>((resolve) =>
    socket.on('close', (code, reason) => resolve({ code, reason: String(reason) })),
  );

const send = (viewer: Viewer, message: unknown) => viewer.socket.send(JSON.stringify(message));

describe('whether there is a camera', () => {
  it('is answered to the admin, the panel and the slicer', async () => {
    const { camera } = await start();
    for (const role of ['admin', 'panel', 'slicer'] as const) {
      const on = await testApp({}, silentLogger, testPrinter(), { camera }).request('/api/camera', {
        headers: as(role),
      });
      expect(CameraStatusSchema.parse(await on.json())).toEqual({ available: true });
    }
    const off = await testApp().request('/api/camera', { headers: as() });
    expect(await off.json()).toEqual({ available: false });
  });
});

describe('the ticket for the camera WebSocket', () => {
  it('is issued to the admin, the panel and the slicer (with X-API-Key, as OrcaSlicer sends it)', async () => {
    const { base } = await start();

    await fetchTicket(base, 'admin');
    await fetchTicket(base, 'panel');
    await fetchTicket(base, 'slicer');
    const res = await fetch(`http://${base}/api/camera/live/ticket`, {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer, Origin: APP_ORIGIN },
    });
    expect(res.status).toBe(200);
    expect((await fetch(`http://${base}/api/camera/live/ticket`, { method: 'POST' })).status).toBe(401);
  });

  it('is not issued without a camera (503)', async () => {
    const res = await testApp().request('/api/camera/live/ticket', { method: 'POST', headers: as() });

    expect(res.status).toBe(503);
    expect((await res.json()) as ErrorResponse).toEqual({
      error: { code: 'unavailable', message: 'This bridge has no camera set up.' },
    });
  });

  it('opens the camera only, and a ticket of the live API does not open it', async () => {
    const { base } = await start();

    await expect(
      connect(base, { ticket: await fetchTicket(base, 'admin', '/api/printer/live') }),
    ).rejects.toThrow('HTTP 401');
    const ticket = await fetchTicket(base);
    const live = new WebSocket(`ws://${base}/api/printer/live?ticket=${ticket}`, {
      headers: { Origin: APP_ORIGIN },
    });
    // Terminating a refused handshake reports an error of its own.
    live.on('error', () => undefined);
    const status = await new Promise<number | undefined>((resolve) =>
      live.on('unexpected-response', (_req, res) => resolve(res.statusCode)),
    );
    live.terminate();
    expect(status).toBe(401);
  });
});

describe('the camera WebSocket', () => {
  it('relays go2rtc both ways: signalling and MSE as text, the video as binary', async () => {
    const { base, go2rtc } = await start();
    const viewer = await connect(base, { ticket: await fetchTicket(base) });

    // At once, as go2rtc's player does: the relay holds them until go2rtc is open.
    send(viewer, { type: 'webrtc/offer', value: SDP });
    send(viewer, { type: 'mse', value: 'avc1.640029,mp4a.40.2' });
    send(viewer, { type: 'webrtc/candidate', value: '' });
    await expect.poll(() => viewer.binaries.length).toBe(1);
    await expect.poll(() => go2rtc.received.length).toBe(3);

    expect(go2rtc.received).toEqual([
      JSON.stringify({ type: 'webrtc/offer', value: SDP }),
      '{"type":"mse","value":"avc1.640029,mp4a.40.2"}',
      '{"type":"webrtc/candidate","value":""}',
    ]);
    expect(viewer.texts).toEqual([
      { type: 'webrtc/answer', value: SDP },
      { type: 'webrtc/candidate', value: 'candidate:1 1 udp 2130706431 127.0.0.1 8555 typ host' },
      { type: 'mse', value: MIME },
    ]);
    expect(viewer.binaries[0]?.equals(SEGMENT)).toBe(true);
    viewer.socket.close();
  });

  it('reaches only the configured stream on /api/ws, whatever the viewer puts into the URL', async () => {
    const { base, go2rtc } = await start();

    const viewer = await connect(base, {
      ticket: await fetchTicket(base),
      query: '&src=rtsp%3A%2F%2Fevil.example%2Fx&dst=printer&path=/api/restart',
      headers: { Origin: APP_ORIGIN, Cookie: 'a=b' },
    });
    send(viewer, { type: 'mse', value: '' });
    await expect.poll(() => go2rtc.requests.length).toBe(1);

    const [request] = go2rtc.requests;
    expect(request?.path).toBe('/api/ws');
    expect([...(request?.query.entries() ?? [])]).toEqual([['src', 'printer']]);
    // go2rtc's own origin check lets a request without Origin through.
    expect(request?.origin).toBeUndefined();
    viewer.socket.close();
  });

  it('maps the chosen quality to its configured stream, and keeps 1080p the default', async () => {
    const { base, go2rtc } = await start();

    for (const query of ['', '&quality=1080p', '&quality=720p']) {
      const viewer = await connect(base, { ticket: await fetchTicket(base), query });
      send(viewer, { type: 'mse', value: '' });
      await expect.poll(() => viewer.binaries.length).toBe(1);
      viewer.socket.close();
    }

    expect(go2rtc.requests.map((request) => [...request.query.entries()])).toEqual([
      [['src', 'printer']],
      [['src', 'printer']],
      [['src', 'printer_720p']],
    ]);
  });

  it.each(['480p', '720P', 'printer_720p', 'rtsp://evil.example/x', '__proto__', 'toString'])(
    'refuses the quality %s in the handshake (400) and never asks go2rtc',
    async (quality) => {
      const { base, go2rtc } = await start();

      await expect(
        connect(base, { ticket: await fetchTicket(base), query: `&quality=${encodeURIComponent(quality)}` }),
      ).rejects.toThrow('HTTP 400');
      expect(go2rtc.requests).toEqual([]);
    },
  );

  it('answers types go2rtc has but the bridge does not pass with an error, and passes nothing else along', async () => {
    const { base, go2rtc } = await start();
    const viewer = await connect(base, { ticket: await fetchTicket(base) });

    send(viewer, {
      type: 'webrtc',
      value: { type: 'offer', sdp: SDP, ice_servers: [{ urls: ['stun:evil.example'] }] },
    });
    send(viewer, { type: 'hls', value: 'avc1.640029' });
    send(viewer, { type: 'mjpeg' });
    send(viewer, { type: 'webrtc/offer', value: { sdp: SDP } });
    send(viewer, { type: 'mse', value: 'avc1.640029', src: 'other', dst: 'printer' });
    await expect.poll(() => go2rtc.received.length).toBe(1);

    expect(go2rtc.received).toEqual(['{"type":"mse","value":"avc1.640029"}']);
    expect(viewer.texts.slice(0, 4)).toEqual([
      { type: 'error', value: 'webrtc: not available through the bridge' },
      { type: 'error', value: 'hls: not available through the bridge' },
      { type: 'error', value: 'mjpeg: not available through the bridge' },
      { type: 'error', value: 'webrtc/offer: the value must be a string' },
    ]);
    viewer.socket.close();
  });

  it('closes for a binary message from the viewer (1003) and for a text that is not a message (1007)', async () => {
    const { base } = await start();
    const a = await connect(base, { ticket: await fetchTicket(base) });
    const b = await connect(base, { ticket: await fetchTicket(base) });
    const closedA = closeOf(a.socket);
    const closedB = closeOf(b.socket);

    a.socket.send(Buffer.from([1, 2, 3]));
    b.socket.send('{"value":"no type"}');

    expect((await closedA).code).toBe(CAMERA_CLOSE.unsupportedData);
    expect((await closedB).code).toBe(CAMERA_CLOSE.invalidPayload);
  });

  it('closes a connection that sends a message over the size limit (1009)', async () => {
    const { base } = await start();
    const viewer = await connect(base, { ticket: await fetchTicket(base) });
    const closed = closeOf(viewer.socket);

    send(viewer, { type: 'webrtc/offer', value: 'x'.repeat(WEBSOCKET_MAX_PAYLOAD) });

    expect((await closed).code).toBe(1009);
  });

  it('takes an offer of a real size', async () => {
    const { base, go2rtc } = await start();
    const viewer = await connect(base, { ticket: await fetchTicket(base) });

    send(viewer, { type: 'webrtc/offer', value: `${SDP}${'a=x\r\n'.repeat(3000)}` });

    await expect.poll(() => viewer.texts.length).toBe(2);
    expect(go2rtc.received).toHaveLength(1);
    viewer.socket.close();
  });

  it('opens with a token of the panel in the header, for a client that can send one', async () => {
    const { base } = await start();

    const viewer = await connect(base, { headers: as('panel') });

    viewer.socket.close();
  });

  it('refuses without a token or ticket (401) and a page of another origin (403)', async () => {
    const tickets = createTicketStore();
    const { base } = await start({ tickets });

    await expect(connect(base, {})).rejects.toThrow('HTTP 401');
    const ticket = await fetchTicket(base);
    await expect(connect(base, { ticket, headers: { Origin: 'https://evil.example' } })).rejects.toThrow(
      'HTTP 403',
    );
    expect(tickets.size).toBe(1);
  });

  it("opens for the slicer's ticket: the page in OrcaSlicer's Device tab", async () => {
    const { base } = await start();

    const viewer = await connect(base, { ticket: await fetchTicket(base, 'slicer') });

    viewer.socket.close();
  });

  it('refuses a ticket a second time', async () => {
    const { base } = await start();
    const ticket = await fetchTicket(base);
    const viewer = await connect(base, { ticket });

    await expect(connect(base, { ticket })).rejects.toThrow('HTTP 401');
    viewer.socket.close();
  });

  it('answers a plain GET with 426, and a handshake without a camera with 503', async () => {
    const plain = await testApp().request('/api/camera/live', { headers: as() });
    expect(plain.status).toBe(426);

    const { base } = await start({ noCamera: true });
    await expect(connect(base, { headers: as() })).rejects.toThrow('HTTP 503');
  });

  it('refuses a handshake beyond the cap of viewers with 503', async () => {
    const { base, camera } = await start({ maxClients: 1 });
    const viewer = await connect(base, { ticket: await fetchTicket(base) });

    await expect(connect(base, { ticket: await fetchTicket(base) })).rejects.toThrow('HTTP 503');
    expect(camera?.size).toBe(1);
    viewer.socket.close();
  });

  it('closes with 1014 and a reason when go2rtc cannot be reached', async () => {
    const { base, camera } = await start({ go2rtcUrl: 'http://127.0.0.1:1' });
    const viewer = await connect(base, { ticket: await fetchTicket(base) });

    expect(await closeOf(viewer.socket)).toEqual({ code: 1014, reason: 'The camera is not reachable' });
    expect(camera?.size).toBe(0);
  });

  it('closes with 1014 when go2rtc closes its side', async () => {
    const { base, go2rtc, camera } = await start();
    const viewer = await connect(base, { ticket: await fetchTicket(base) });
    await expect.poll(() => go2rtc.sockets.length).toBe(1);
    const closed = closeOf(viewer.socket);

    go2rtc.sockets[0]?.terminate();

    expect(await closed).toEqual({ code: 1014, reason: 'The camera connection closed' });
    await expect.poll(() => camera?.size).toBe(0);
  });

  it("closes go2rtc's side when the viewer goes", async () => {
    const { base, go2rtc, camera } = await start();
    const viewer = await connect(base, { ticket: await fetchTicket(base) });
    await expect.poll(() => go2rtc.sockets.length).toBe(1);

    viewer.socket.close();

    await expect.poll(() => go2rtc.closed).toEqual([1000]);
    await expect.poll(() => camera?.size).toBe(0);
  });

  it("closes every viewer with 1001 and go2rtc's side when the bridge stops", async () => {
    const { base, go2rtc, camera } = await start();
    const a = await connect(base, { ticket: await fetchTicket(base) });
    const b = await connect(base, { headers: as('panel') });
    await expect.poll(() => go2rtc.sockets.length).toBe(2);
    const closedA = closeOf(a.socket);
    const closedB = closeOf(b.socket);

    await camera?.close();

    expect((await closedA).code).toBe(CAMERA_CLOSE.goingAway);
    expect((await closedB).code).toBe(CAMERA_CLOSE.goingAway);
    expect(camera?.size).toBe(0);
    await expect.poll(() => go2rtc.closed.length).toBe(2);
    await expect(connect(base, { ticket: await fetchTicket(base) })).rejects.toThrow('HTTP 503');
  });

  it("keeps the ticket and go2rtc's address out of the log", async () => {
    const { log, lines } = capturingLogger();
    const { base } = await start({ log, go2rtcUrl: 'http://127.0.0.1:1' });
    const ticket = await fetchTicket(base);

    const viewer = await connect(base, { ticket });
    await closeOf(viewer.socket);

    const handshake = lines.find((line) => line.msg === 'request' && line.path === '/api/camera/live');
    expect(handshake).toMatchObject({ method: 'GET', role: 'admin' });
    expect(lines.find((line) => line.msg === 'The camera is not reachable')).toMatchObject({
      cause: 'ECONNREFUSED',
    });
    const all = JSON.stringify(lines);
    expect(all).not.toContain(ticket);
    expect(all).not.toContain('127.0.0.1:1');
    expect(all).not.toContain('src=');
  });
});
