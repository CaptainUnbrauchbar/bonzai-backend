// The load window with tokens over the whole path of mock hardware – the mock reader with emulated tags, the simulated
// printer with its AMS, the fake app – as a developer tries it without the printer: scan, push in, assigned. And the
// `spool_load` messages of the live WebSocket.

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
import { createPrinterLive } from '../../src/services/printer/live.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createSlotService } from '../../src/services/slots/service.ts';
import { pollingSlotSource } from '../../src/services/slots/source.ts';
import { createSpoolLoadService } from '../../src/services/spool-load/service.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import {
  LiveTicketSchema,
  PrinterLiveMessageSchema,
  type PrinterLiveMessage,
} from '../../src/shared/live.ts';
import type { Role } from '../../src/shared/roles.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { SlotListSchema, SlotSchema } from '../../src/shared/slots.ts';
import {
  SpoolLoadCancelResultSchema,
  SpoolLoadScanResultSchema,
  SpoolLoadStateSchema,
  type SpoolLoadState,
} from '../../src/shared/spool-load.ts';
import { SpoolSchema } from '../../src/shared/spools.ts';
import { APP_ORIGIN, as, testApp, testNfc } from '../helpers.ts';

const WHITE = 1; // the fake app's original Bambu spool, in simulated slot 0
const PETG = 2; // its spool with the tag below
const PETG_TAG = '04A1B2C3D4E5F6';
const BAMBU_TAG = 'A1B2C3D4';
const WHITE_UUID = '0123456789ABCDEF0123456789ABCDEF';

const stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** `printing`: the simulated printer is two minutes into a print and feeds from slot 0. */
async function setup(options: { printing?: boolean } = {}) {
  const db = openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
  const spools = createSpoolService({
    db,
    app: fake.inventory,
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
  });
  await spools.refresh();
  // The simulation stands still in its idle first minute; the AMS of the mock reads a spool for 250 ms.
  const start = new Date('2026-12-16T12:00:00Z');
  let clock = start;
  const simulation = createPrinterSimulation({ now: () => clock });
  if (options.printing) clock = new Date(start.getTime() + 120_000);
  const simulated = createSimulatedPrinterControl({
    source: simulation,
    plate: () => ({ state: 'unknown', type: null }),
    log: silentLogger,
    now: () => '2026-12-16T12:00:00Z',
    slotTimeline: { checkMs: 0, rereadMs: 0, insertReadMs: 250 },
  });
  const source = pollingSlotSource(simulated.slots, 10);
  const slots = createSlotService({ db, source, control: simulated.control, spools, log: silentLogger });
  slots.start();
  const { nfc, mock } = testNfc();
  const spoolLoad = createSpoolLoadService({
    nfc,
    source,
    slots,
    spools,
    control: simulated.control,
    log: silentLogger,
    settleMs: 100,
  });
  spoolLoad.start();
  const printer = createPrinterService({
    source: simulated.source,
    plate: () => ({ state: 'unknown', since: '2026-12-16T12:00:00Z', type: null }),
    now: () => '2026-12-16T12:00:00Z',
  });
  const live = createPrinterLive({ printer, log: silentLogger, nfc, slots, spoolLoad });
  const app = testApp({}, silentLogger, printer, {
    live,
    control: simulated.control,
    spools,
    slots,
    slotMock: simulated.slotControls,
    spoolLoad,
    nfc: { nfc, mock },
  });
  stops.push(async () => {
    await live.close();
    spoolLoad.stop();
    slots.stop();
    await nfc.close();
  });

  const json = (role: Role, body: unknown, headers: Record<string, string> = {}) => ({
    headers: as(role, { 'Content-Type': 'application/json', ...headers }),
    body: JSON.stringify(body),
  });
  const load = async (role: Role = 'panel'): Promise<SpoolLoadState> =>
    SpoolLoadStateSchema.parse(await (await app.request('/api/spool-load', { headers: as(role) })).json());
  /** Waits until the window has this status. */
  const until = async (status: string): Promise<NonNullable<SpoolLoadState['window']>> => {
    for (let i = 0; i < 300; i++) {
      const { window } = await load();
      if (window?.status === status) return window;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`the window never was ${status}: ${JSON.stringify((await load()).window)}`);
  };
  const scan = (body: unknown) =>
    app.request('/api/nfc/mock/tag', { method: 'POST', ...json('admin', body) });
  const scanPetg = () =>
    scan({
      uid: PETG_TAG,
      openspool: { type: 'PETG', color_hex: '1A1A1A', brand: 'eSUN', min_temp: 230, max_temp: 250 },
    });
  const insert = (trayId: number, body: unknown = {}, role: Role = 'admin') =>
    app.request(`/api/slots/mock/0/${trayId}/insert`, { method: 'POST', ...json(role, body) });
  const remove = (trayId: number, role: Role = 'admin') =>
    app.request(`/api/slots/mock/0/${trayId}/remove`, { method: 'POST', headers: as(role) });
  const slotList = async () =>
    SlotListSchema.parse(await (await app.request('/api/slots', { headers: as('panel') })).json()).slots;
  return { app, live, spools, load, until, scan, scanPetg, insert, remove, slotList, json };
}

describe('a scanned spool into the slot it is pushed into, with mock hardware', () => {
  it('opens a window at the scan, detects the insertion, writes the slot and selects the K profile', async () => {
    const { load, until, scanPetg, insert, slotList } = await setup();
    expect(await load()).toEqual({ enabled: true, window_seconds: 60, window: null });

    expect((await scanPetg()).status).toBe(200);
    const waiting = (await load()).window;
    expect(waiting).toMatchObject({
      mode: 'load',
      status: 'waiting',
      uid: PETG_TAG,
      spool: { id: PETG, name: 'PETG Black' },
      slot: null,
    });
    expect(waiting?.expires_in_seconds).toBeGreaterThan(55);

    const pushed = await insert(3);
    expect(pushed.status).toBe(200);
    expect(SlotSchema.parse(await pushed.json())).toMatchObject({ tray_id: 3, present: true, state: 5 });

    const done = await until('assigned');
    expect(done).toMatchObject({
      slot: { ams_id: 0, tray_id: 3 },
      detection: 'automatic',
      source: 'scan',
      k_profile: { status: 'set', cali_idx: 1, name: 'Generic PETG', reason: 'matched' },
      teach: null,
      failure: null,
    });
    expect((await slotList())[3]).toMatchObject({
      present: true,
      state: 11,
      unverified: false,
      reported: { tray_type: 'PETG', tray_info_idx: 'GFG99', color_hex: '#1A1A1AFF', cali_idx: 1 },
      assignment: { spool_id: PETG, source: 'scan', cali_idx: 1 },
      spool: { id: PETG },
    });
  });

  it('learns the tag of an original Bambu spool from what the AMS reads', async () => {
    const { app, until, scan, insert, remove, slotList, load } = await setup();
    // The White spool sits in slot 0; it is taken out and its tag scanned, which nobody knows yet.
    expect((await remove(0)).status).toBe(200);
    for (let i = 0; i < 200 && (await slotList())[0]?.assignment; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await slotList())[0]).toMatchObject({ present: false, assignment: null });

    expect((await scan({ chip: 'mifare_classic_1k', uid: BAMBU_TAG })).status).toBe(200);
    expect((await load()).window).toMatchObject({ mode: 'learn', status: 'waiting', spool: null });

    await insert(3, { bambu: true, tray_uuid: WHITE_UUID, tag_uid: BAMBU_TAG });
    await until('assigned');
    // The tag is stored in the app after the window has ended: `teach` is `pending` until then.
    let done = (await load()).window;
    for (let i = 0; i < 300 && done?.teach?.status === 'pending'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      done = (await load()).window;
    }

    expect(done).toMatchObject({
      slot: { ams_id: 0, tray_id: 3 },
      source: 'bambu',
      k_profile: null,
      tray_uuid: WHITE_UUID,
      spool: { id: WHITE, nfc_uid: BAMBU_TAG },
      teach: { status: 'linked', verified: true },
    });
    expect((await slotList())[3]).toMatchObject({ assignment: { spool_id: WHITE, source: 'bambu' } });
    const known = await app.request(`/api/spools/by-nfc-uid/${BAMBU_TAG}`, { headers: as('panel') });
    expect(SpoolSchema.parse(await known.json()).id).toBe(WHITE);
  });

  it('hands an original Bambu spool nobody knows to the panel', async () => {
    const { until, scan, insert } = await setup();
    await scan({ chip: 'mifare_classic_1k', uid: BAMBU_TAG });

    await insert(3, { bambu: true });
    const done = await until('unknown_spool');

    expect(done).toMatchObject({ uid: BAMBU_TAG, slot: { ams_id: 0, tray_id: 3 }, spool: null });
    expect(done.tray_uuid).toMatch(/^[0-9A-F]{32}$/);
  });

  it('never writes a slot into which an original Bambu spool was pushed after the scan of another spool', async () => {
    const { until, scanPetg, insert, slotList } = await setup();
    await scanPetg();

    await insert(3, { bambu: true });
    const failed = await until('failed');

    expect(failed.failure).toMatchObject({ code: 'bambu_mismatch', error_code: null });
    expect(failed.failure?.message.de).toContain('Original-Bambu-Spule');
    expect((await slotList())[3]).toMatchObject({
      assignment: null,
      unknown_bambu_spool: true,
      reported: { bambu: true, tray_type: 'PLA' },
    });
  });

  it('takes the external holder by hand, and cancels a window', async () => {
    const { app, until, scanPetg, load, json, slotList } = await setup();
    const choose = (body: unknown, role: Role = 'panel', headers: Record<string, string> = {}) =>
      app.request('/api/spool-load/slot', { method: 'PUT', ...json(role, body, headers) });
    const cancel = (role: Role = 'panel') =>
      app.request('/api/spool-load', { method: 'DELETE', headers: as(role) });

    const none = await choose({ ams_id: 0, tray_id: 1 }, 'panel', { 'Accept-Language': 'de' });
    expect(none.status).toBe(409);
    expect(((await none.json()) as ErrorResponse).error.message).toContain('Scanne die Spule zuerst');
    expect(SpoolLoadCancelResultSchema.parse(await (await cancel()).json()).cancelled).toBe(false);

    const noTag = await app.request('/api/spool-load', { method: 'POST', headers: as('panel') });
    expect(noTag.status).toBe(409);

    await scanPetg();
    const cancelled = SpoolLoadCancelResultSchema.parse(await (await cancel()).json());
    expect(cancelled).toMatchObject({
      cancelled: true,
      state: { window: { status: 'cancelled', cancel_reason: 'user' } },
    });

    // The tag still lies on the reader: its window opens again without placing it anew.
    const again = await app.request('/api/spool-load', { method: 'POST', headers: as('panel') });
    expect(SpoolLoadScanResultSchema.parse(await again.json())).toMatchObject({
      opened: true,
      reason: null,
      state: { window: { id: 2, status: 'waiting', spool: { id: PETG } } },
    });
    expect((await choose({ ams_id: 0 })).status).toBe(400);
    expect((await choose({ ams_id: 300, tray_id: 0 })).status).toBe(400);
    expect((await choose({ ams_id: 1, tray_id: 0 })).status).toBe(404);
    expect((await choose({ ams_id: 0, tray_id: 3 })).status).toBe(409);
    const chosen = await choose({ ams_id: 255, tray_id: 254 });
    expect(chosen.status).toBe(200);
    expect(SpoolLoadStateSchema.parse(await chosen.json()).window).toMatchObject({
      slot: { ams_id: 255, tray_id: 254 },
      detection: 'manual',
    });
    expect(await until('assigned')).toMatchObject({ source: 'scan', k_profile: { status: 'set' } });
    expect((await slotList()).at(-1)).toMatchObject({
      external: true,
      assignment: { spool_id: PETG, source: 'scan' },
    });
    expect((await load()).window?.id).toBe(2);
  });

  it('answers 409 at once for a slot neither ready nor being read: the one the printer feeds from', async () => {
    const { app, load, scanPetg, json, slotList } = await setup({ printing: true });
    expect((await slotList())[0]).toMatchObject({ present: true, state: 27, in_use: true });
    await scanPetg();

    const refused = await app.request('/api/spool-load/slot', {
      method: 'PUT',
      ...json('panel', { ams_id: 0, tray_id: 0 }),
    });

    expect(refused.status).toBe(409);
    expect(((await refused.json()) as ErrorResponse).error.message).toContain(
      'feeding filament from this slot',
    );
    // Nothing was set: the window waits on, and holds nothing up.
    expect((await load()).window).toMatchObject({ status: 'waiting', slot: null });
  });

  it('opens nothing for the same tag while its slot is being read', async () => {
    const { app, until, scanPetg, insert } = await setup();
    await scanPetg();
    await insert(3);
    await until('reading');

    const again = await app.request('/api/spool-load', { method: 'POST', headers: as('panel') });

    expect(again.status).toBe(200);
    expect(SpoolLoadScanResultSchema.parse(await again.json())).toMatchObject({
      opened: false,
      reason: 'busy',
      state: { window: { id: 1, status: 'reading' } },
    });
    expect(await until('assigned')).toMatchObject({ id: 1, slot: { ams_id: 0, tray_id: 3 } });
  });

  it('is for the admin and the panel, the simulated AMS for the admin only, nothing for the slicer', async () => {
    const { app, json, insert, remove } = await setup();

    for (const [method, path, body] of [
      ['GET', '/api/spool-load', undefined],
      ['POST', '/api/spool-load', undefined],
      ['DELETE', '/api/spool-load', undefined],
      ['PUT', '/api/spool-load/slot', { ams_id: 0, tray_id: 0 }],
    ] as const) {
      const init = body === undefined ? { headers: as('slicer') } : json('slicer', body);
      expect((await app.request(path, { method, ...init })).status, `${method} ${path}`).toBe(403);
    }
    for (const role of ['panel', 'slicer'] as const) {
      expect((await insert(3, {}, role)).status).toBe(403);
      expect((await remove(1, role)).status).toBe(403);
    }
    expect((await insert(1)).status).toBe(409);
    expect((await insert(3, { tray_uuid: 'not hex' })).status).toBe(400);
    expect((await remove(9)).status).toBe(400);
  });
});

describe('a bridge without the load window', () => {
  it('says so, cancels nothing and refuses a slot', async () => {
    const app = testApp();

    expect(await (await app.request('/api/spool-load', { headers: as('panel') })).json()).toEqual({
      enabled: false,
      window_seconds: 60,
      window: null,
    });
    const cancelled = await app.request('/api/spool-load', { method: 'DELETE', headers: as() });
    expect(await cancelled.json()).toMatchObject({ cancelled: false, state: { enabled: false } });
    const chosen = await app.request('/api/spool-load/slot', {
      method: 'PUT',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ams_id: 0, tray_id: 0 }),
    });
    expect(chosen.status).toBe(503);
    expect(((await chosen.json()) as ErrorResponse).error.message).toContain('NFC reader');
    expect((await app.request('/api/spool-load', { method: 'POST', headers: as() })).status).toBe(503);
    // The simulated AMS is there, but without the slot assignment there is no slot to answer.
    const pushed = await app.request('/api/slots/mock/0/3/insert', {
      method: 'POST',
      headers: as('admin', { 'Content-Type': 'application/json' }),
      body: '{}',
    });
    expect(pushed.status).toBe(503);
  });
});

describe('the spool_load messages on the live WebSocket', () => {
  it('go to the admin and the panel – the state first, then each event – and not to the slicer', async () => {
    const { app, live, scanPetg, insert } = await setup();
    const server: ServerType = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port: 0,
      websocket: { server: createWebSocketServer() },
    });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    stops.push(async () => {
      await live.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const base = `127.0.0.1:${(server.address() as AddressInfo).port}`;

    async function open(role: Role) {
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
    const wait = async (check: () => boolean) => {
      for (let i = 0; i < 300 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(check()).toBe(true);
    };
    const loads = (client: { messages: PrinterLiveMessage[] }) =>
      client.messages.flatMap((m) => (m.type === 'spool_load' ? [m] : []));

    const admin = await open('admin');
    const panel = await open('panel');
    const slicer = await open('slicer');
    await wait(() => loads(admin).length >= 1 && loads(panel).length >= 1 && slicer.messages.length >= 1);
    // After the snapshot, the NFC state and the slots.
    expect(admin.messages.slice(0, 4).map((m) => m.type)).toEqual(['snapshot', 'nfc', 'slots', 'spool_load']);
    expect(loads(panel)[0]).toEqual({
      type: 'spool_load',
      event: null,
      state: { enabled: true, window_seconds: 60, window: null },
    });

    await scanPetg();
    await insert(3);
    await wait(() => loads(panel).some((m) => m.event?.kind === 'assigned'));

    expect(loads(panel).map((m) => [m.event?.kind ?? null, m.state.window?.status ?? null])).toEqual([
      [null, null],
      ['opened', 'waiting'],
      ['slot_detected', 'reading'],
      ['writing', 'writing'],
      ['assigned', 'assigned'],
    ]);
    expect(loads(panel)[1]).toMatchObject({
      event: { kind: 'opened', window_id: 1, uid: PETG_TAG, reason: null },
      state: { window: { spool: { id: PETG }, expires_in_seconds: 60 } },
    });
    expect(loads(panel).at(-1)?.state.window).toMatchObject({
      slot: { ams_id: 0, tray_id: 3 },
      k_profile: { status: 'set', name: 'Generic PETG' },
    });
    expect(loads(admin).map((m) => m.event?.kind ?? null)).toEqual(
      loads(panel).map((m) => m.event?.kind ?? null),
    );
    expect(loads(slicer)).toEqual([]);
    for (const client of [admin, panel, slicer]) client.socket.close();
  });
});
