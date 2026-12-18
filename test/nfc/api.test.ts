// The NFC routes with tokens, over the mock reader, and the NFC messages of the live WebSocket.

import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { silentLogger } from '../../src/lib/log.ts';
import { createWebSocketServer } from '../../src/lib/websocket.ts';
import { createPrinterLive, type PrinterLive } from '../../src/services/printer/live.ts';
import {
  LiveTicketSchema,
  PrinterLiveMessageSchema,
  type PrinterLiveMessage,
} from '../../src/shared/live.ts';
import { NfcStateSchema, type NfcState } from '../../src/shared/nfc.ts';
import type { Role } from '../../src/shared/roles.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { APP_ORIGIN, as, testApp, testNfc, testPrinter } from '../helpers.ts';

const RECORD = { type: 'PLA', color_hex: 'FFAA00', brand: 'Generic', min_temp: 190, max_temp: 220 };
const UID = '04A1B2C3D4E5F6';
const json = (body: unknown, headers: Record<string, string> = {}) => ({
  headers: as('admin', { 'Content-Type': 'application/json', ...headers }),
  body: JSON.stringify(body),
});

async function stateOf(res: Response): Promise<NfcState> {
  expect(res.status).toBe(200);
  return NfcStateSchema.parse(await res.json());
}

describe('GET /api/nfc', () => {
  it('answers the admin and the panel, and refuses the slicer', async () => {
    const app = testApp();

    const state = await stateOf(await app.request('/api/nfc', { headers: as('panel') }));
    expect(state).toMatchObject({ reader: { status: 'connected' }, tag: null, write: null, mock: true });
    expect((await app.request('/api/nfc', { headers: as('slicer') })).status).toBe(403);
  });

  it('says off when NFC is switched off, and refuses a write then', async () => {
    const app = testApp({ nfc: null }, silentLogger, undefined, { nfc: null });

    expect((await stateOf(await app.request('/api/nfc', { headers: as() }))).reader.status).toBe('off');
    const res = await app.request('/api/nfc/write', { method: 'POST', ...json({ openspool: RECORD }) });
    expect(res.status).toBe(503);
    expect(((await res.json()) as ErrorResponse).error.message).toContain('NFC_ENABLED');
    expect((await app.request('/api/nfc/mock/tag', { method: 'DELETE', headers: as() })).status).toBe(404);
  });
});

describe('writing a tag over the API', () => {
  it('writes the tag on the mock reader and shows it as OpenSpool', async () => {
    const app = testApp();
    const placed = await stateOf(
      await app.request('/api/nfc/mock/tag', { method: 'POST', ...json({ uid: UID.toLowerCase() }) }),
    );
    expect(placed.tag).toMatchObject({ uid: UID, kind: 'empty', writable: true });

    const res = await app.request('/api/nfc/write', {
      method: 'POST',
      ...json({ openspool: { ...RECORD, color_hex: '#ffaa00' }, expected_uid: UID }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ uid: UID, openspool: { type: 'PLA', color_hex: 'FFAA00' } });
    const state = await stateOf(await app.request('/api/nfc', { headers: as() }));
    expect(state).toMatchObject({ tag: { kind: 'openspool' }, write: { status: 'succeeded', uid: UID } });
  });

  it('names the reason in the language of the request', async () => {
    const app = testApp();
    await app.request('/api/nfc/mock/tag', { method: 'POST', ...json({ chip: 'mifare_classic_1k' }) });

    const res = await app.request('/api/nfc/write', {
      method: 'POST',
      ...json({ openspool: RECORD }, { 'Accept-Language': 'de' }),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ErrorResponse;
    expect(body.error.code).toBe('conflict');
    expect(body.error.details?.[0]?.path).toBe('nfc.foreign');
    expect(body.error.message).toContain('Bambu-Spule');
  });

  it('checks the record and translates the schema messages', async () => {
    const app = testApp();

    const res = await app.request('/api/nfc/write', {
      method: 'POST',
      ...json(
        { openspool: { ...RECORD, color_hex: 'orange', min_temp: 300, max_temp: 200 } },
        { 'Accept-Language': 'de' },
      ),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorResponse;
    expect(body.error.details).toEqual(
      expect.arrayContaining([
        { path: 'openspool.color_hex', message: 'Muss eine Farbe als RRGGBB in Hex sein.' },
        {
          path: 'openspool.min_temp',
          message: 'Die niedrigste Temperatur darf nicht über der höchsten liegen.',
        },
      ]),
    );
  });

  it('cancels a request that waits, whose POST then answers 409', async () => {
    const app = testApp();
    const writing = app.request('/api/nfc/write', { method: 'POST', ...json({ openspool: RECORD }) });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const cancel = await app.request('/api/nfc/write', { method: 'DELETE', headers: as('panel') });
    expect(await cancel.json()).toEqual({ cancelled: true });
    const res = await writing;
    expect(res.status).toBe(409);
    expect(((await res.json()) as ErrorResponse).error.details?.[0]?.path).toBe('nfc.cancelled');
    const again = await app.request('/api/nfc/write', { method: 'DELETE', headers: as() });
    expect(await again.json()).toEqual({ cancelled: false });
  });

  it('times out after timeout_seconds', async () => {
    const app = testApp();

    const res = await app.request('/api/nfc/write', {
      method: 'POST',
      ...json({ openspool: RECORD, timeout_seconds: 1 }),
    });

    expect(res.status).toBe(504);
    expect(((await res.json()) as ErrorResponse).error.details?.[0]?.path).toBe('nfc.timed_out');
  });

  it('answers 503 without a reader', async () => {
    const app = testApp();
    await app.request('/api/nfc/mock/reader', { method: 'PUT', ...json({ connected: false }) });

    const res = await app.request('/api/nfc/write', { method: 'POST', ...json({ openspool: RECORD }) });

    expect(res.status).toBe(503);
  });
});

describe('the mock routes', () => {
  it('are for the admin only', async () => {
    const app = testApp();

    const res = await app.request('/api/nfc/mock/tag', { method: 'DELETE', headers: as('panel') });
    expect(res.status).toBe(403);
  });

  it('refuse a tag that cannot be made', async () => {
    const app = testApp();

    const res = await app.request('/api/nfc/mock/tag', { method: 'POST', ...json({ uid: 'A1B2C3D4' }) });
    expect(res.status).toBe(400);
  });

  it('plug the reader in and out, and put tags with content on it', async () => {
    const app = testApp();

    const other = await stateOf(
      await app.request('/api/nfc/mock/tag', { method: 'POST', ...json({ content: 'other' }) }),
    );
    expect(other.tag?.kind).toBe('ntag_other_content');
    const os = await stateOf(
      await app.request('/api/nfc/mock/tag', {
        method: 'POST',
        ...json({ openspool: RECORD, locked: true }),
      }),
    );
    expect(os.tag).toMatchObject({ kind: 'openspool', writable: false, refusal: 'locked' });
    const pulled = await stateOf(
      await app.request('/api/nfc/mock/reader', { method: 'PUT', ...json({ connected: false }) }),
    );
    expect(pulled).toMatchObject({ reader: { status: 'absent' }, tag: null });
    const back = await stateOf(
      await app.request('/api/nfc/mock/reader', { method: 'PUT', ...json({ connected: true }) }),
    );
    expect(back.tag?.kind).toBe('openspool');
    const off = await stateOf(await app.request('/api/nfc/mock/tag', { method: 'DELETE', headers: as() }));
    expect(off.tag).toBeNull();
  });

  it('do not exist without the mock reader', async () => {
    const app = testApp({}, silentLogger, undefined, { nfc: { nfc: testNfc().nfc, mock: null } });

    expect((await app.request('/api/nfc/mock/tag', { method: 'DELETE', headers: as() })).status).toBe(404);
  });
});

describe('the NFC messages on the live WebSocket', () => {
  type Running = { base: string; live: PrinterLive; server: ServerType };
  const running: Running[] = [];
  afterEach(async () => {
    for (const { live, server } of running.splice(0)) {
      await live.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function start() {
    const printer = testPrinter();
    const nfc = testNfc();
    const live = createPrinterLive({ printer, log: silentLogger, nfc: nfc.nfc });
    const app = testApp({}, silentLogger, printer, { live, nfc });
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
    return { ...run, app };
  }

  async function open(base: string, role: Role) {
    const res = await fetch(`http://${base}/api/printer/live/ticket`, {
      method: 'POST',
      headers: as(role, { Origin: APP_ORIGIN }),
    });
    const { ticket } = LiveTicketSchema.parse(await res.json());
    const socket = new WebSocket(`ws://${base}/api/printer/live?ticket=${ticket}`, {
      headers: { Origin: APP_ORIGIN },
    });
    const messages: PrinterLiveMessage[] = [];
    socket.on('message', (data) => messages.push(PrinterLiveMessageSchema.parse(JSON.parse(String(data)))));
    await new Promise((resolve) => socket.once('open', resolve));
    return { socket, messages };
  }

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(check()).toBe(true);
  };

  it('go to the admin and the panel – the state first, then each event – and not to the slicer', async () => {
    const { base, app } = await start();
    const admin = await open(base, 'admin');
    const panel = await open(base, 'panel');
    const slicer = await open(base, 'slicer');
    await until(
      () => admin.messages.length >= 2 && panel.messages.length >= 2 && slicer.messages.length >= 1,
    );

    expect(admin.messages[0]?.type).toBe('snapshot');
    expect(admin.messages[1]).toMatchObject({
      type: 'nfc',
      event: null,
      state: { reader: { status: 'connected' } },
    });

    await app.request('/api/nfc/mock/tag', { method: 'POST', ...json({ uid: UID }) });
    await until(() => admin.messages.some((m) => m.type === 'nfc' && m.event?.kind === 'tag_placed'));

    expect(panel.messages.find((m) => m.type === 'nfc' && m.event?.kind === 'tag_placed')).toMatchObject({
      event: { tag: { uid: UID, kind: 'empty' } },
      state: { tag: { uid: UID } },
    });
    expect(slicer.messages.filter((m) => m.type === 'nfc')).toEqual([]);
    for (const client of [admin, panel, slicer]) client.socket.close();
  });
});
