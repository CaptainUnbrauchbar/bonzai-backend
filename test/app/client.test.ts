// The app client against a fake of the app's HTTP API: requests, retries, time limits and the mapping of errors.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRequestError, createAppClient, type AppClientOptions } from '../../src/adapters/app/client.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createSpoolService, SpoolConflictError } from '../../src/services/spools/service.ts';
import { SpoolCreateSchema } from '../../src/shared/spools.ts';
import { closedAddress, FAKE_APP_TOKEN, startFakeAppServer, type FakeAppServer } from './fake-app-server.ts';

let server: FakeAppServer;
let pauses: number[];

beforeEach(async () => {
  server = await startFakeAppServer();
  pauses = [];
});

afterEach(async () => {
  await server.close();
});

function client(overrides: Partial<AppClientOptions> = {}) {
  return createAppClient({
    url: server.url,
    token: FAKE_APP_TOKEN,
    timeoutMs: 1000,
    sleep: async (ms) => {
      pauses.push(ms);
    },
    ...overrides,
  });
}

async function failureOf(promise: Promise<unknown>): Promise<AppRequestError> {
  const error = await promise.then(
    () => {
      throw new Error('did not fail');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppRequestError);
  return error as AppRequestError;
}

describe('requests', () => {
  it('lists the filament items with the token, the language and the type filter', async () => {
    const { items, skipped } = await client().listFilaments({ language: 'de' });

    expect(items.map((item) => item.name)).toEqual(['PETG Black', 'PLA Basic White', 'PLA Matte Grey']);
    expect(skipped).toBe(0);
    expect(server.requests[0]).toMatchObject({
      method: 'GET',
      url: '/api/admin/inventory/items?type=filament&limit=100&offset=0',
      authorization: `Bearer ${FAKE_APP_TOKEN}`,
      language: 'de',
    });
  });

  it('reads the list page by page until a short page', async () => {
    await server.close();
    server = await startFakeAppServer(
      Array.from({ length: 250 }, (_, i) => ({
        name: `Spool ${String(i).padStart(3, '0')}`,
        quantity: 1,
        attributes: {},
      })),
    );

    const { items } = await client().listFilaments();

    expect(new Set(items.map((item) => item.id)).size).toBe(250);
    expect(server.requests.map((r) => r.url)).toEqual([
      '/api/admin/inventory/items?type=filament&limit=100&offset=0',
      '/api/admin/inventory/items?type=filament&limit=100&offset=100',
      '/api/admin/inventory/items?type=filament&limit=100&offset=200',
    ]);
  });

  it.each([3, 100, 250])('takes %i items from an app that ignores the paging, once each', async (count) => {
    await server.close();
    server = await startFakeAppServer(
      Array.from({ length: count }, (_, i) => ({ name: `Spool ${i}`, quantity: 1, attributes: {} })),
    );
    server.setPaging(false);

    const { items } = await client().listFilaments();

    expect(items).toHaveLength(count);
    expect(server.requests.length).toBeLessThanOrEqual(2);
  });

  it('leaves out items that are not in the form it reads', async () => {
    server.script.push({
      kind: 'status',
      status: 200,
      body: {
        items: [
          { id: 1, item_type: 'filament', name: 'A', quantity: 1, attributes: {}, updated_at: 'x' },
          { id: 2, item_type: 'filament', name: 'B' },
          { id: 3, item_type: 'part', name: 'C', quantity: 1, attributes: {}, updated_at: 'x' },
        ],
      },
    });

    const { items, skipped } = await client().listFilaments();

    expect(items.map((item) => item.id)).toEqual([1]);
    expect(skipped).toBe(2);
  });

  it('creates items and sets their spool fields through the key-only route, sending only those keys', async () => {
    const app = client();
    const created = await app.createItem({
      item_type: 'filament',
      category: 'Filament',
      attributes: { material: 'ASA', farbe_name: 'Red', nfc_uid: '04AABBCCDDEEFF' },
    });
    expect(created).toMatchObject({ name: 'ASA Red', attributes: { nfc_uid: '04AABBCCDDEEFF' } });

    const updated = await app.setSpoolFields(created.id, { tray_info_idx: 'GFB98' });
    expect(updated.attributes).toEqual({
      material: 'ASA',
      farbe_name: 'Red',
      nfc_uid: '04AABBCCDDEEFF',
      tray_info_idx: 'GFB98',
    });
    expect(server.requests.at(-1)).toMatchObject({
      method: 'PATCH',
      url: `/api/admin/inventory/items/${created.id}/spool-fields`,
      body: { tray_info_idx: 'GFB98' },
    });

    // `null` removes a key.
    const removed = await app.setSpoolFields(created.id, { nfc_uid: null });
    expect(removed.attributes).toEqual({ material: 'ASA', farbe_name: 'Red', tray_info_idx: 'GFB98' });
    expect(server.requests.at(-1)?.body).toEqual({ nfc_uid: null });
  });

  it('never sends a PATCH of a whole item', async () => {
    const app = client();
    await app.listFilaments();
    await app.getItem(3);
    await app.setSpoolFields(3, { nfc_uid: '04AABBCCDDEE11' });

    const patches = server.requests.filter((r) => r.method === 'PATCH');
    expect(patches.map((r) => r.url)).toEqual(['/api/admin/inventory/items/3/spool-fields']);
    expect('updateItem' in app).toBe(false);
  });

  it('reports the 404 of an app older than v1.8.1, which lacks the key-only route', async () => {
    server.controls.setSpoolFieldsRoute(false);

    const error = await failureOf(client().setSpoolFields(3, { nfc_uid: '04AABBCCDDEE11' }));

    expect(error).toMatchObject({ failure: 'not_found', status: 404 });
    expect(server.controls.items().find((item) => item.id === 3)?.attributes.nfc_uid).toBeUndefined();
  });
});

describe('errors', () => {
  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [400, 'rejected'],
    [415, 'rejected'],
  ] as const)('maps %i to %s, keeps the app’s error and does not try again', async (status, failure) => {
    server.script.push({
      kind: 'status',
      status,
      body: { error: { code: 'x', message: 'Said the app.', details: [{ path: 'name', message: 'bad' }] } },
    });

    const error = await failureOf(client().getItem(1));

    expect(error).toMatchObject({ failure, status, appError: { message: 'Said the app.' } });
    expect(server.requests).toHaveLength(1);
    expect(pauses).toEqual([]);
  });

  it('reports a token the app does not take, and one of someone who is no admin', async () => {
    expect((await failureOf(client({ token: 'pq_wrong' }).listFilaments())).failure).toBe('unauthorized');
    server.setAdmin(false);
    expect((await failureOf(client().listFilaments())).failure).toBe('forbidden');
  });

  it('never puts the token or the address into the error message', async () => {
    server.script.push(
      { kind: 'status', status: 500 },
      { kind: 'status', status: 500 },
      { kind: 'status', status: 500 },
    );

    const error = await failureOf(client().listFilaments());

    expect(error.message).not.toContain(FAKE_APP_TOKEN);
    expect(error.message).not.toContain('127.0.0.1');
    expect(error.message).toBe('Request to the app failed: server_error (HTTP 500)');
  });

  it('takes an answer that is not JSON, or not an item, as invalid', async () => {
    server.script.push({ kind: 'status', status: 200, raw: '<html>' });
    expect((await failureOf(client().getItem(1))).failure).toBe('invalid_response');
    server.script.push({ kind: 'status', status: 200, body: { id: 'one' } });
    expect((await failureOf(client().getItem(1))).failure).toBe('invalid_response');
    server.script.push({ kind: 'status', status: 200, body: { list: [] } });
    expect((await failureOf(client().listFilaments())).failure).toBe('invalid_response');
  });
});

describe('retries', () => {
  it('tries a GET again after 5xx answers with a growing pause', async () => {
    server.script.push({ kind: 'status', status: 502 }, { kind: 'status', status: 503 });

    const { items } = await client().listFilaments();

    expect(items).toHaveLength(3);
    expect(server.requests).toHaveLength(3);
    expect(pauses).toEqual([500, 1000]);
  });

  it('gives up after the last retry', async () => {
    server.script.push(
      { kind: 'status', status: 503 },
      { kind: 'status', status: 503 },
      { kind: 'status', status: 503 },
      { kind: 'status', status: 503 },
    );

    expect((await failureOf(client({ retries: 2 }).listFilaments())).failure).toBe('server_error');
    expect(server.requests).toHaveLength(3);
  });

  it('tries again after a dropped connection and after a time-out', async () => {
    server.script.push({ kind: 'drop' }, { kind: 'delay', ms: 400 });

    const { items } = await client({ timeoutMs: 150 }).listFilaments();

    expect(items).toHaveLength(3);
    expect(server.requests).toHaveLength(3);
  });

  it('reports a time-out when every attempt takes too long', async () => {
    server.script.push({ kind: 'delay', ms: 400 }, { kind: 'delay', ms: 400 });

    expect((await failureOf(client({ timeoutMs: 100, retries: 1 }).getItem(1))).failure).toBe('timeout');
  });

  it('sends the PATCH of spool fields again, as it is the same change twice', async () => {
    server.script.push({ kind: 'status', status: 503 });

    const item = await client().setSpoolFields(3, { nfc_uid: '04AABBCCDDEE11' });

    expect(item.attributes.nfc_uid).toBe('04AABBCCDDEE11');
    expect(server.requests.filter((r) => r.method === 'PATCH')).toHaveLength(2);
  });

  it('never sends a POST again once the app may have seen it', async () => {
    server.script.push({ kind: 'status', status: 503 });
    const create = { item_type: 'filament' as const, category: 'Filament', attributes: { material: 'PLA' } };

    expect((await failureOf(client().createItem(create))).failure).toBe('server_error');
    server.script.push({ kind: 'drop' });
    expect((await failureOf(client().createItem(create))).failure).toBe('network');
    expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(2);
    expect(server.controls.items()).toHaveLength(3);
  });

  it('sends a POST again when the connection was never made', async () => {
    const app = client({ url: await closedAddress() });

    const error = await failureOf(
      app.createItem({ item_type: 'filament', category: 'Filament', attributes: { material: 'PLA' } }),
    );

    expect(error).toMatchObject({ failure: 'network', notSent: true });
    expect(pauses).toEqual([500, 1000]);
  });

  it('stops when the caller aborts, also during a pause', async () => {
    const controller = new AbortController();
    server.script.push({ kind: 'status', status: 503 });
    const app = createAppClient({ url: server.url, token: FAKE_APP_TOKEN });

    const pending = app.listFilaments({ signal: controller.signal });
    setTimeout(() => controller.abort(), 100);

    expect((await failureOf(pending)).failure).toBe('aborted');
    expect(server.requests).toHaveLength(1);
  });
});

describe('deliveries of the outbox', () => {
  const entry = (key: string) => ({
    method: 'POST' as const,
    path: '/api/bridge/events',
    body: { type: 'job_finished', job_id: 4 },
    idempotencyKey: key,
  });
  const KEY = '5b1f0c2e-8d4a-4c3b-9e7f-0a1b2c3d4e5f';

  it('sends the entry with its id as Idempotency-Key and the token', async () => {
    await client().deliver(entry(KEY));

    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      url: '/api/bridge/events',
      authorization: `Bearer ${FAKE_APP_TOKEN}`,
      idempotencyKey: KEY,
      body: { type: 'job_finished', job_id: 4 },
    });
    expect(server.controls.received()).toEqual([expect.objectContaining({ id: KEY, receipts: 1 })]);
  });

  it('sends a POST with a key again after a time-out, with the same key; the app takes it once', async () => {
    // The first attempt reaches the app, which answers too late.
    server.script.push({ kind: 'delay', ms: 400 });

    await client({ timeoutMs: 150 }).deliver(entry(KEY));
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(server.requests.map((r) => r.idempotencyKey)).toEqual([KEY, KEY]);
    expect(server.controls.received()).toEqual([expect.objectContaining({ id: KEY, receipts: 2 })]);
  });

  it('sends it again after a 5xx and a dropped connection, unlike a POST without a key', async () => {
    server.script.push({ kind: 'status', status: 503 }, { kind: 'drop' });

    await client().deliver(entry(KEY));

    expect(server.requests).toHaveLength(3);
    expect(pauses).toEqual([500, 1000]);
    expect(server.controls.received()).toEqual([expect.objectContaining({ id: KEY, receipts: 1 })]);
  });

  it('never sends it again after a 4xx', async () => {
    server.script.push({
      kind: 'status',
      status: 422,
      body: { error: { code: 'validation_error', message: 'No.' } },
    });

    expect(await failureOf(client().deliver(entry(KEY)))).toMatchObject({ failure: 'rejected', status: 422 });
    expect(server.requests).toHaveLength(1);
  });

  it('asks hello and reads the contracts the app speaks', async () => {
    const hello = await client().hello();

    expect(server.requests[0]).toMatchObject({ method: 'GET', url: '/api/bridge/hello' });
    expect(hello).toMatchObject({ contract: 1, contracts: [1], app_version: '1.9.0', token: 'bridge' });
  });

  it('reports an app without the channel as not_found, and a hello it cannot read as invalid', async () => {
    server.controls.setHello('no_endpoints');
    expect(await failureOf(client().hello())).toMatchObject({ failure: 'not_found', status: 404 });

    server.controls.setHello('ok');
    server.script.push({ kind: 'status', status: 200, body: { hello: 'world' } });
    expect(await failureOf(client().hello())).toMatchObject({ failure: 'invalid_response', status: 200 });
  });

  it('counts a 2xx whose body cannot be read as delivered, without an answer', async () => {
    server.script.push({ kind: 'status', status: 200, raw: 'OK' });

    await expect(client().deliver(entry(KEY))).resolves.toBeNull();
  });

  it('gives the app’s answer to a delivery back, for the outbox to read', async () => {
    const answer = {
      results: [{ id: KEY, result: 'booked', duplicate: false, spool: { id: 2, remaining_g: 900 } }],
    };
    server.script.push({ kind: 'status', status: 200, body: answer });

    await expect(client().deliver(entry(KEY))).resolves.toEqual(answer);
  });
});

describe('the spool service over HTTP', () => {
  it('refreshes, creates, and names the spool behind a 409 of the app', async () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const spools = createSpoolService({
      db,
      app: client(),
      source: 'app',
      syncIntervalMinutes: 10,
      log: silentLogger,
    });

    await spools.refresh();
    expect(spools.state()).toMatchObject({ reachable: true, spoolCount: 3 });

    const created = await spools.create(
      SpoolCreateSchema.parse({ material: 'TPU', nfc_uid: '04AA00BB11CC22' }),
    );
    expect(spools.byNfcUid('04AA00BB11CC22').id).toBe(created.id);

    // Another spool got the tag in the app since the last refresh: the app answers 409 over HTTP.
    server.controls.edit(3, { attributes: { material: 'PLA', nfc_uid: '04DD00EE11FF22' } });
    const conflict = await spools
      .create(SpoolCreateSchema.parse({ material: 'PLA', nfc_uid: '04DD00EE11FF22' }))
      .catch((e: unknown) => e);
    expect(conflict).toBeInstanceOf(SpoolConflictError);
    expect((conflict as SpoolConflictError).spool?.id).toBe(3);
    db.close();
  });
});
