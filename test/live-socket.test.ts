// The live WebSocket end to end: a real HTTP server on 127.0.0.1 with the WebSocket server of src/index.ts, and a
// `ws` client that can set the headers a browser would (Origin) or would not (Authorization).

import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { silentLogger, type Logger } from '../src/lib/log.ts';
import { createTicketStore, type TicketStore } from '../src/lib/tickets.ts';
import { createWebSocketServer, LIVE_MAX_MESSAGE } from '../src/lib/websocket.ts';
import { createHmsCatalogue } from '../src/services/hms/catalogue.ts';
import { createPrinterLive, LIVE_CLOSE, type PrinterLive } from '../src/services/printer/live.ts';
import { createPrinterService, type PrinterService } from '../src/services/printer/snapshot.ts';
import { LiveTicketSchema, PrinterLiveMessageSchema, type PrinterLiveMessage } from '../src/shared/live.ts';
import { PrinterSnapshotSchema } from '../src/shared/printer.ts';
import type { Role } from '../src/shared/roles.ts';
import type { ErrorResponse } from '../src/shared/schemas.ts';
import { HMS_READING, readingSource, TEST_TEXTS, testHmsFile } from './hms/fixtures.ts';
import { APP_ORIGIN, as, capturingLogger, testApp, testPrinter } from './helpers.ts';

type Running = { base: string; live: PrinterLive; server: ServerType };
const running: Running[] = [];

afterEach(async () => {
  for (const { live, server } of running.splice(0)) {
    await live.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function start(
  options: { maxClients?: number; tickets?: TicketStore; log?: Logger; printer?: PrinterService } = {},
): Promise<Running> {
  const printer = options.printer ?? testPrinter();
  const log = options.log ?? silentLogger;
  const live = createPrinterLive({ printer, log, maxClients: options.maxClients });
  const app = testApp({}, log, printer, { live, tickets: options.tickets });
  const server = serve({
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port: 0,
    websocket: { server: createWebSocketServer() },
  });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const run = { base: `127.0.0.1:${port}`, live, server };
  running.push(run);
  return run;
}

async function fetchTicket(
  base: string,
  role: Role = 'admin',
  headers: Record<string, string> = {},
): Promise<string> {
  const res = await fetch(`http://${base}/api/printer/live/ticket`, {
    method: 'POST',
    headers: as(role, { Origin: APP_ORIGIN, ...headers }),
  });
  expect(res.status).toBe(200);
  return LiveTicketSchema.parse(await res.json()).ticket;
}

/** Opens a WebSocket; resolves with the socket and its first message, or rejects with the HTTP status. */
function connect(
  base: string,
  { ticket, headers = { Origin: APP_ORIGIN } }: { ticket?: string; headers?: Record<string, string> },
): Promise<{ socket: WebSocket; first: PrinterLiveMessage; messages: PrinterLiveMessage[] }> {
  const query = ticket === undefined ? '' : `?ticket=${encodeURIComponent(ticket)}`;
  const socket = new WebSocket(`ws://${base}/api/printer/live${query}`, { headers });
  const messages: PrinterLiveMessage[] = [];
  return new Promise((resolve, reject) => {
    socket.on('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP ${res.statusCode}`));
      socket.terminate();
    });
    socket.on('error', reject);
    socket.on('message', (data) => {
      const message = PrinterLiveMessageSchema.parse(JSON.parse(String(data)));
      messages.push(message);
      if (messages.length === 1) resolve({ socket, first: message, messages });
    });
  });
}

const closeOf = (socket: WebSocket) =>
  new Promise<{ code: number; reason: string }>((resolve) =>
    socket.on('close', (code, reason) => resolve({ code, reason: String(reason) })),
  );

describe('the ticket for the live WebSocket', () => {
  it('is issued to the admin and the panel, with its expiry', async () => {
    for (const role of ['admin', 'panel'] as const) {
      const res = await testApp().request('/api/printer/live/ticket', { method: 'POST', headers: as(role) });

      expect(res.status).toBe(200);
      const body = LiveTicketSchema.parse(await res.json());
      expect(body.expires_in_seconds).toBe(30);
      expect(Date.parse(body.expires_at)).toBeGreaterThan(Date.now());
    }
  });

  it("is issued to the slicer as well (the page in OrcaSlicer's Device tab), and refused without a token", async () => {
    const app = testApp();

    expect(
      (await app.request('/api/printer/live/ticket', { method: 'POST', headers: as('slicer') })).status,
    ).toBe(200);
    expect((await app.request('/api/printer/live/ticket', { method: 'POST' })).status).toBe(401);
  });

  it('opens no REST route', async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });
    const { ticket } = tickets.issue('admin', '/api/printer');

    const res = await app.request(`/api/printer?ticket=${ticket}`);

    expect(res.status).toBe(401);
  });
});

describe('the live WebSocket', () => {
  it('opens with a ticket and sends the snapshot first', async () => {
    const { base } = await start();

    const { socket, first } = await connect(base, { ticket: await fetchTicket(base) });

    expect(first.type).toBe('snapshot');
    expect(first.type === 'snapshot' && PrinterSnapshotSchema.safeParse(first.snapshot).success).toBe(true);
    socket.close();
  });

  it('keeps the ticket out of the log', async () => {
    const { log, lines } = capturingLogger();
    const { base } = await start({ log });
    const ticket = await fetchTicket(base);

    const { socket } = await connect(base, { ticket });
    socket.close();

    const handshake = lines.find((line) => line.msg === 'request' && line.path === '/api/printer/live');
    expect(handshake).toMatchObject({ method: 'GET', role: 'admin' });
    expect(JSON.stringify(lines)).not.toContain(ticket);
  });

  it('opens with a ticket of the panel', async () => {
    const { base } = await start();

    const { socket, first } = await connect(base, { ticket: await fetchTicket(base, 'panel') });

    expect(first.type).toBe('snapshot');
    socket.close();
  });

  it('opens with a token in the header, for a client that can send one', async () => {
    const { base } = await start();

    const { socket, first } = await connect(base, { headers: as('panel') });

    expect(first.type).toBe('snapshot');
    socket.close();
  });

  it('refuses a handshake without a token or ticket', async () => {
    const { base } = await start();

    await expect(connect(base, {})).rejects.toThrow('HTTP 401');
  });

  it('refuses a ticket a second time', async () => {
    const { base } = await start();
    const ticket = await fetchTicket(base);
    const { socket } = await connect(base, { ticket });

    await expect(connect(base, { ticket })).rejects.toThrow('HTTP 401');
    socket.close();
  });

  it('refuses an expired ticket', async () => {
    let now = Date.now();
    const tickets = createTicketStore({ now: () => now });
    const { base } = await start({ tickets });
    const ticket = await fetchTicket(base);

    now += 30_000;

    await expect(connect(base, { ticket })).rejects.toThrow('HTTP 401');
  });

  it('refuses a made-up ticket', async () => {
    const { base } = await start();

    await expect(connect(base, { ticket: 'not-a-ticket' })).rejects.toThrow('HTTP 401');
  });

  it("opens for the slicer's ticket: the page in OrcaSlicer's Device tab", async () => {
    const { base } = await start();

    const { socket, first } = await connect(base, { ticket: await fetchTicket(base, 'slicer') });

    expect(first.type).toBe('snapshot');
    socket.close();
  });

  it.each(['https://evil.example', 'null', 'http://127.0.0.1:9999'])(
    'refuses a page of another origin (%s) before it looks at the ticket',
    async (origin) => {
      const tickets = createTicketStore();
      const { base } = await start({ tickets });
      const ticket = await fetchTicket(base);

      await expect(connect(base, { ticket, headers: { Origin: origin } })).rejects.toThrow('HTTP 403');
      expect(tickets.size).toBe(1);
    },
  );

  it("accepts the bridge's own page on loopback (the touch panel)", async () => {
    const { base } = await start();

    const { socket } = await connect(base, {
      ticket: await fetchTicket(base, 'panel'),
      headers: { Origin: 'http://127.0.0.1:8787' },
    });

    socket.close();
  });

  it('answers a plain GET with 426', async () => {
    const res = await testApp().request('/api/printer/live', { headers: as() });

    expect(res.status).toBe(426);
    expect(((await res.json()) as ErrorResponse).error.code).toBe('upgrade_required');
  });

  it('refuses a handshake beyond the cap of connections with 503', async () => {
    const { base, live } = await start({ maxClients: 1 });
    const { socket } = await connect(base, { ticket: await fetchTicket(base) });

    await expect(connect(base, { ticket: await fetchTicket(base) })).rejects.toThrow('HTTP 503');
    expect(live.size).toBe(1);
    socket.close();
  });

  it('closes a connection that sends a message over the size limit (1009)', async () => {
    const { base } = await start();
    const { socket } = await connect(base, { ticket: await fetchTicket(base) });
    const closed = closeOf(socket);

    socket.send('x'.repeat(LIVE_MAX_MESSAGE + 1));

    expect((await closed).code).toBe(1009);
  });

  it('forgets a connection the client closed', async () => {
    const { base, live } = await start();
    const { socket } = await connect(base, { ticket: await fetchTicket(base) });
    expect(live.size).toBe(1);
    const closed = closeOf(socket);

    socket.close();
    await closed;
    await expect.poll(() => live.size).toBe(0);
  });

  it('closes every connection with 1001 when the bridge stops', async () => {
    const { base, live } = await start();
    const a = await connect(base, { ticket: await fetchTicket(base) });
    const b = await connect(base, { headers: as('panel') });
    const closedA = closeOf(a.socket);
    const closedB = closeOf(b.socket);

    await live.close();

    expect((await closedA).code).toBe(LIVE_CLOSE.goingAway);
    expect((await closedB).code).toBe(LIVE_CLOSE.goingAway);
    expect(live.size).toBe(0);
    await expect(connect(base, { ticket: await fetchTicket(base) })).rejects.toThrow('HTTP 503');
  });
});

describe('the texts on the live WebSocket (AP-43)', () => {
  const hmsPrinter = () =>
    createPrinterService({
      source: readingSource(HMS_READING),
      plate: () => ({ state: 'unknown', since: '2026-12-18T10:00:00Z', type: null }),
      hms: createHmsCatalogue(testHmsFile()),
    });
  const texts = (message: PrinterLiveMessage) =>
    message.type === 'snapshot'
      ? [message.snapshot.hms?.[0]?.message, message.snapshot.print_error_message]
      : [];

  it("are in the language of the ticket request, not in that of the browser's handshake", async () => {
    const { base } = await start({ printer: hmsPrinter() });

    const german = await connect(base, {
      ticket: await fetchTicket(base, 'panel', { 'Accept-Language': 'de' }),
      headers: { Origin: APP_ORIGIN, 'Accept-Language': 'en-US,en' },
    });
    const english = await connect(base, {
      ticket: await fetchTicket(base, 'admin', { 'Accept-Language': 'en' }),
      headers: { Origin: APP_ORIGIN, 'Accept-Language': 'de' },
    });

    expect(texts(german.first)).toEqual([TEST_TEXTS.door.de, TEST_TEXTS.wrongPlate.de]);
    expect(texts(english.first)).toEqual([TEST_TEXTS.door.en, TEST_TEXTS.wrongPlate.en]);
    german.socket.close();
    english.socket.close();
  });

  it("are in the language of the handshake's Accept-Language with a header token", async () => {
    const { base } = await start({ printer: hmsPrinter() });

    const { socket, first } = await connect(base, { headers: as('panel', { 'Accept-Language': 'de-AT' }) });

    expect(texts(first)).toEqual([TEST_TEXTS.door.de, TEST_TEXTS.wrongPlate.de]);
    socket.close();
  });
});
