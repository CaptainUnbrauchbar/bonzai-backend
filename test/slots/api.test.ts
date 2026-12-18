// The slot routes with tokens over the simulated printer and the fake app – the whole path of mock hardware – and
// the `slots` messages of the live WebSocket.

import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createPrinterSimulation } from '../../src/adapters/printer/simulation.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createWebSocketServer } from '../../src/lib/websocket.ts';
import { createPrinterLive, type PrinterLive } from '../../src/services/printer/live.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createSlotService } from '../../src/services/slots/service.ts';
import { pollingSlotSource } from '../../src/services/slots/source.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import {
  LiveTicketSchema,
  PrinterLiveMessageSchema,
  type PrinterLiveMessage,
} from '../../src/shared/live.ts';
import type { Role } from '../../src/shared/roles.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import {
  SlotAssignResultSchema,
  SlotFeedCheckResultSchema,
  SlotListSchema,
  SlotRereadResultSchema,
  SlotSchema,
} from '../../src/shared/slots.ts';
import { APP_ORIGIN, as, testApp } from '../helpers.ts';

const WHITE = 1; // the fake app's original Bambu spool, in simulated slot 0
const PETG = 2;

async function setup() {
  const db = openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
  const spools = createSpoolService({
    db,
    app: fake.inventory,
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
    now: () => new Date('2026-12-18T12:00:00Z'),
  });
  await spools.refresh();
  const start = new Date('2026-12-16T12:00:00Z');
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation({ now: () => start }),
    plate: () => ({ state: 'unknown', type: null }),
    log: silentLogger,
    now: () => '2026-12-16T12:00:00Z',
    slotTimeline: { checkMs: 0, rereadMs: 0 },
  });
  const slots = createSlotService({
    db,
    source: pollingSlotSource(simulated.slots),
    control: simulated.control,
    spools,
    log: silentLogger,
    now: () => new Date('2026-12-18T12:00:02Z'),
  });
  const printer = createPrinterService({
    source: simulated.source,
    plate: () => ({ state: 'unknown', since: '2026-12-16T12:00:00Z', type: null }),
    now: () => '2026-12-16T12:00:00Z',
  });
  return { slots, spools, simulated, printer };
}

const put = (spoolId: unknown, role: Role = 'panel', headers: Record<string, string> = {}) => ({
  method: 'PUT',
  headers: as(role, { 'Content-Type': 'application/json', ...headers }),
  body: JSON.stringify({ spool_id: spoolId }),
});

describe('the slot routes', () => {
  it('list the simulated slots and put a spool into a third-party slot, writing it', async () => {
    const { slots, spools, simulated, printer } = await setup();
    const app = testApp({}, silentLogger, printer, { control: simulated.control, spools, slots });

    const list = SlotListSchema.parse(
      await (await app.request('/api/slots', { headers: as('panel') })).json(),
    );
    expect(list.slots.map((s) => [s.ams_id, s.tray_id, s.unknown_bambu_spool])).toEqual([
      [0, 0, false],
      [0, 1, false],
      [0, 2, true],
      [0, 3, false],
      [255, 254, false],
    ]);

    const res = await app.request('/api/slots/0/1', put(PETG));
    expect(res.status).toBe(200);
    const result = SlotAssignResultSchema.parse(await res.json());
    expect(result).toMatchObject({
      k_profile: { status: 'set', cali_idx: 1, name: 'Generic PETG', reason: 'matched' },
      slot: {
        ams_id: 0,
        tray_id: 1,
        reported: { tray_type: 'PETG', tray_info_idx: 'GFG99', color_hex: '#1A1A1AFF', cali_idx: 1 },
        assignment: { spool_id: PETG, source: 'manual', cali_idx: 1 },
        spool: { id: PETG },
      },
    });
    // The simulated snapshot shows what was written.
    const snapshot = (await (await app.request('/api/printer', { headers: as('panel') })).json()) as {
      ams: { trays: { color_hex: string; filament_id: string }[] }[];
    };
    expect(snapshot.ams[0]?.trays[1]).toMatchObject({ color_hex: '#1A1A1AFF', filament_id: 'GFG99' });
  });

  it('assign an original Bambu spool only by its spool ID, and forget a slot', async () => {
    const { slots, spools, simulated } = await setup();
    const app = testApp({}, silentLogger, undefined, { control: simulated.control, spools, slots });

    const bambu = SlotAssignResultSchema.parse(
      await (await app.request('/api/slots/0/0', put(WHITE))).json(),
    );
    expect(bambu).toMatchObject({
      k_profile: null,
      slot: { assignment: { spool_id: WHITE, source: 'bambu' } },
    });

    const refused = await app.request('/api/slots/0/2', put(PETG, 'admin', { 'Accept-Language': 'de' }));
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as ErrorResponse).error.message).toContain('Original-Bambu-Spule');

    const released = await app.request('/api/slots/0/0', { method: 'DELETE', headers: as('panel') });
    expect(released.status).toBe(200);
    expect(SlotSchema.parse(await released.json())).toMatchObject({ assignment: null, spool: null });
  });

  it('refuse invalid input, an unknown spool and the slicer', async () => {
    const { slots, spools, simulated } = await setup();
    const app = testApp({}, silentLogger, undefined, { control: simulated.control, spools, slots });

    expect((await app.request('/api/slots/0/1', put('two'))).status).toBe(400);
    expect((await app.request('/api/slots/300/1', put(PETG))).status).toBe(400);
    expect((await app.request('/api/slots/0/9', put(PETG))).status).toBe(400);
    expect((await app.request('/api/slots/0/1', put(99))).status).toBe(404);
    expect((await app.request('/api/slots/0/3', put(PETG))).status).toBe(409);
    for (const [path, init] of [
      ['/api/slots', { headers: as('slicer') }],
      ['/api/slots/0/1', put(PETG, 'slicer')],
      ['/api/slots/0/1', { method: 'DELETE', headers: as('slicer') }],
    ] as const) {
      expect((await app.request(path, init)).status, path).toBe(403);
    }
  });

  it('check the feed of a slot and read its tag again on the simulated printer', async () => {
    const { slots, spools, simulated } = await setup();
    const app = testApp({}, silentLogger, undefined, { control: simulated.control, spools, slots });
    const post = (path: string, role: Role = 'panel', headers: Record<string, string> = {}) =>
      app.request(path, { method: 'POST', headers: as(role, headers) });

    const checked = await post('/api/slots/0/1/check');
    expect(checked.status).toBe(200);
    expect(SlotFeedCheckResultSchema.parse(await checked.json())).toMatchObject({
      slot: { ams_id: 0, tray_id: 1, state: 11 },
    });

    const read = await post('/api/slots/0/0/reread', 'admin');
    expect(read.status).toBe(200);
    expect(SlotRereadResultSchema.parse(await read.json())).toMatchObject({
      slot: {
        ams_id: 0,
        tray_id: 0,
        unverified: false,
        reported: { bambu: true },
        assignment: { spool_id: WHITE, source: 'bambu' },
      },
    });

    const external = await post('/api/slots/255/254/reread', 'panel', { 'Accept-Language': 'de' });
    expect(external.status).toBe(400);
    expect(((await external.json()) as ErrorResponse).error.message).toContain('AMS-Fach');
    expect((await post('/api/slots/0/3/check')).status).toBe(409);
    expect((await post('/api/slots/1/0/reread')).status).toBe(404);
    expect((await post('/api/slots/0/1/check', 'slicer')).status).toBe(403);
    expect((await post('/api/slots/0/1/reread', 'slicer')).status).toBe(403);
  });

  it('answer 503 on a bridge without the slot assignment', async () => {
    const res = await testApp().request('/api/slots', { headers: as() });

    expect(res.status).toBe(503);
    expect(((await res.json()) as ErrorResponse).error.message).toContain('slot assignment');
  });
});

describe('the slots messages on the live WebSocket', () => {
  type Running = { live: PrinterLive; server: ServerType };
  const running: Running[] = [];
  afterEach(async () => {
    for (const { live, server } of running.splice(0)) {
      await live.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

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

  it('go to the admin and the panel – the list first, then each change – and not to the slicer', async () => {
    const { slots, spools, simulated, printer } = await setup();
    const live = createPrinterLive({ printer, log: silentLogger, slots });
    const app = testApp({}, silentLogger, printer, {
      live,
      control: simulated.control,
      spools,
      slots,
      nfc: null,
    });
    const server = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port: 0,
      websocket: { server: createWebSocketServer() },
    });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    running.push({ live, server });
    const base = `127.0.0.1:${(server.address() as AddressInfo).port}`;

    const admin = await open(base, 'admin');
    const panel = await open(base, 'panel');
    const slicer = await open(base, 'slicer');
    await until(
      () => admin.messages.length >= 2 && panel.messages.length >= 2 && slicer.messages.length >= 1,
    );
    expect(admin.messages[1]).toMatchObject({ type: 'slots', event: null });

    await app.request('/api/slots/0/1', put(PETG));
    await until(() => panel.messages.some((m) => m.type === 'slots' && m.event !== null));

    expect(admin.messages.find((m) => m.type === 'slots' && m.event !== null)).toMatchObject({
      event: { kind: 'assigned', ams_id: 0, tray_id: 1, spool_id: PETG, source: 'manual' },
      slots: expect.arrayContaining([expect.objectContaining({ tray_id: 1, assignment: expect.anything() })]),
    });
    expect(slicer.messages.filter((m) => m.type === 'slots')).toEqual([]);
    for (const client of [admin, panel, slicer]) client.socket.close();
  });
});
