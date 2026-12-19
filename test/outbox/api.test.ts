// GET /api/outbox (admin) and the outbox's summary in GET /api/app-access (admin, panel): what waits and why, never
// a payload.

import { afterEach, describe, expect, it } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createOutbox, type Outbox } from '../../src/services/outbox/service.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import { OutboxEntrySchema, OutboxListSchema } from '../../src/shared/outbox.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { AppAccessStatusSchema } from '../../src/shared/spools.ts';
import { as, testApp } from '../helpers.ts';

let outbox: Outbox | null = null;

afterEach(async () => {
  await outbox?.stop();
  outbox = null;
});

/** Waits until the outbox has nothing under way. */
async function settle(): Promise<void> {
  const busy = () => ['delivering', 'checking'].includes(outbox?.status().worker ?? '');
  for (let i = 0; i < 50 && busy(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function appWithOutbox(start = true) {
  const db = openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp();
  outbox = createOutbox({ db, log: silentLogger, delivery: fake.delivery });
  if (start) outbox.start();
  const spools = createSpoolService({
    db,
    app: fake.inventory,
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
  });
  return { app: testApp({}, silentLogger, undefined, { spools, outbox }), fake, outbox };
}

describe('the entries that could not be written (lost)', () => {
  it('are counted since the start, with the time and kind of the last, in both summaries', async () => {
    const { app, outbox } = appWithOutbox();
    const none = OutboxListSchema.parse(await (await app.request('/api/outbox', { headers: as() })).json());
    expect(none.summary.lost).toEqual({ count: 0, last_at: null, last_kind: null });

    outbox.lost('job_started');
    outbox.lost('job_completed');

    const list = OutboxListSchema.parse(await (await app.request('/api/outbox', { headers: as() })).json());
    expect(list.summary.lost).toEqual({ count: 2, last_at: expect.any(String), last_kind: 'job_completed' });
    const access = AppAccessStatusSchema.parse(
      await (await app.request('/api/app-access', { headers: as('panel') })).json(),
    );
    expect(access.outbox?.lost).toMatchObject({ count: 2, last_kind: 'job_completed' });
  });
});

describe('GET /api/outbox', () => {
  it('lists the entries newest first with their state and last error, never the payload', async () => {
    const { app, fake, outbox } = appWithOutbox();
    fake.controls.queueDeliveryOutcomes('rejected');
    const parked = outbox.enqueue({
      kind: 'usage_booking',
      path: '/api/bridge/bookings',
      payload: { secret: 'x' },
    });
    const delivered = outbox.enqueue({
      kind: 'job_event',
      path: '/api/bridge/events',
      payload: { secret: 'y' },
    });
    await settle();

    const res = await app.request('/api/outbox', { headers: as('admin', { 'Accept-Language': 'de' }) });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('secret');
    const list = OutboxListSchema.parse(JSON.parse(text));

    expect(list.entries.map((entry) => [entry.id, entry.state])).toEqual([
      [delivered, 'delivered'],
      [parked, 'parked'],
    ]);
    expect(list.entries[1]).toMatchObject({
      kind: 'usage_booking',
      method: 'POST',
      path: '/api/bridge/bookings',
      attempts: 1,
      next_attempt_at: null,
      last_error: { code: 'rejected', status: 400, message: 'Die App hat die Anfrage abgelehnt.' },
    });
    expect(list.summary).toMatchObject({ worker: 'idle', pending: 0, parked: 1, expired: 0 });
  });

  it('filters by state', async () => {
    const { app, fake, outbox } = appWithOutbox();
    fake.controls.queueDeliveryOutcomes('rejected');
    outbox.enqueue({ kind: 'job_event', path: '/api/bridge/events', payload: {} });
    outbox.enqueue({ kind: 'job_event', path: '/api/bridge/events', payload: {} });
    await settle();

    const list = OutboxListSchema.parse(
      await (await app.request('/api/outbox?state=parked', { headers: as() })).json(),
    );

    expect(list.entries.map((entry) => entry.state)).toEqual(['parked']);
  });

  it('answers 503 on a bridge without an outbox', async () => {
    const res = await testApp().request('/api/outbox', { headers: as() });

    expect(res.status).toBe(503);
  });
});

describe('POST /api/outbox/{id}/retry', () => {
  const retry = async (app: ReturnType<typeof testApp>, id: string, headers = as()) =>
    app.request(`/api/outbox/${id}/retry`, { method: 'POST', headers });

  it('sends a parked entry again for the admin, after showing why the app refused it', async () => {
    const { app, fake, outbox } = appWithOutbox();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue({
      kind: 'usage_booking',
      path: '/api/bridge/bookings',
      payload: { secret: 'x' },
    });
    await settle();

    const list = OutboxListSchema.parse(await (await app.request('/api/outbox', { headers: as() })).json());
    expect(list.entries[0]).toMatchObject({
      id,
      state: 'parked',
      last_error: { code: 'rejected', status: 400 },
      app_error: { code: 'rejected', message: 'The fake app answers 400.' },
    });
    // The count for a hint, in the app access's summary for the panel and the app.
    const access = AppAccessStatusSchema.parse(
      await (await app.request('/api/app-access', { headers: as('panel') })).json(),
    );
    expect(access.outbox).toMatchObject({ parked: 1, pending: 0 });

    const res = await retry(app, id);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('secret');
    expect(OutboxEntrySchema.parse(JSON.parse(text))).toMatchObject({ id, state: 'pending', attempts: 1 });
    await settle();

    expect(fake.controls.received()).toEqual([expect.objectContaining({ id, receipts: 1 })]);
    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0 });
  });

  it('refuses the panel and the slicer, a delivered entry (409), an unknown one (404) and a malformed id (400)', async () => {
    const { app, outbox } = appWithOutbox();
    const id = outbox.enqueue({ kind: 'job_event', path: '/api/bridge/events', payload: {} });
    await settle();

    expect((await retry(app, id, as('panel'))).status).toBe(403);
    expect((await retry(app, id, as('slicer'))).status).toBe(403);
    const delivered = await retry(app, id, as('admin', { 'Accept-Language': 'de' }));
    expect(delivered.status).toBe(409);
    expect(((await delivered.json()) as ErrorResponse).error).toEqual({
      code: 'conflict',
      message: 'Die App hat diesen Eintrag schon angenommen.',
    });
    expect((await retry(app, '0f8fad5b-d9cb-469f-a165-70867728950e')).status).toBe(404);
    expect((await retry(app, 'not-an-id')).status).toBe(400);
  });

  it('answers 503 on a bridge without an outbox', async () => {
    expect((await retry(testApp(), '0f8fad5b-d9cb-469f-a165-70867728950e')).status).toBe(503);
  });
});

describe('the outbox in GET /api/app-access', () => {
  it('shows the closed gate for a refused token, for the panel too', async () => {
    const { app, fake, outbox } = appWithOutbox();
    fake.controls.queueDeliveryOutcomes('unauthorized');
    outbox.enqueue({ kind: 'job_event', path: '/api/bridge/events', payload: {} });
    await settle();

    const status = AppAccessStatusSchema.parse(
      await (await app.request('/api/app-access', { headers: as('panel') })).json(),
    );

    expect(status.outbox).toMatchObject({
      worker: 'paused',
      pending: 1,
      gate: { state: 'closed', reason: 'unauthorized', status: 401 },
      last_error: { code: 'unauthorized', status: 401 },
    });
    expect(status.outbox?.gate.message).toContain('APP_API_TOKEN');
  });

  it('shows an app without the channel, in German too', async () => {
    const { app, fake, outbox } = appWithOutbox(false);
    fake.controls.setHello('no_endpoints');
    outbox.start();
    outbox.enqueue({ kind: 'job_event', path: '/api/bridge/events', payload: {} });
    await settle();

    const list = OutboxListSchema.parse(
      await (await app.request('/api/outbox', { headers: as('admin', { 'Accept-Language': 'de' }) })).json(),
    );

    expect(list.summary).toMatchObject({
      worker: 'paused',
      pending: 1,
      parked: 0,
      gate: { state: 'closed', reason: 'no_endpoints', status: 404, app_version: null },
    });
    expect(list.summary.gate.message).toContain('jede Stunde');
    expect(list.summary.gate.next_check_at).not.toBeNull();
  });

  it('is null on a bridge without an outbox', async () => {
    const status = AppAccessStatusSchema.parse(
      await (await testApp().request('/api/app-access', { headers: as() })).json(),
    );

    expect(status.outbox).toBeNull();
  });
});

describe('DELETE /api/outbox/{id}', () => {
  const drop = async (app: ReturnType<typeof testApp>, id: string, headers = as()) =>
    app.request(`/api/outbox/${id}`, { method: 'DELETE', headers });

  it('drops a parked entry for the admin and answers 204', async () => {
    const { app, fake, outbox } = appWithOutbox();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue({ kind: 'booking', path: '/api/bridge/bookings', payload: {} });
    await settle();
    expect(outbox.status().parked).toBe(1);

    const res = await drop(app, id);

    expect(res.status).toBe(204);
    expect(outbox.status()).toMatchObject({ parked: 0, pending: 0 });
    const list = OutboxListSchema.parse(await (await app.request('/api/outbox', { headers: as() })).json());
    expect(list.entries).toEqual([]);
    expect((await drop(app, id)).status).toBe(404);
  });

  it('refuses the panel and the slicer (403), an entry that is not parked (409), an unknown one (404), a bad id (400)', async () => {
    const { app, outbox } = appWithOutbox();
    const id = outbox.enqueue({ kind: 'job_event', path: '/api/bridge/events', payload: {} });
    await settle();

    expect((await drop(app, id, as('panel'))).status).toBe(403);
    expect((await drop(app, id, as('slicer'))).status).toBe(403);
    const delivered = await drop(app, id, as('admin', { 'Accept-Language': 'de' }));
    expect(delivered.status).toBe(409);
    expect(((await delivered.json()) as ErrorResponse).error).toEqual({
      code: 'conflict',
      message: 'Die App hat diesen Eintrag schon angenommen; es gibt nichts zu verwerfen.',
    });
    expect((await drop(app, '0f8fad5b-d9cb-469f-a165-70867728950e')).status).toBe(404);
    expect((await drop(app, 'not-an-id')).status).toBe(400);
    expect(outbox.list({ limit: 10 })).toHaveLength(1);
  });

  it('answers 503 on a bridge without an outbox', async () => {
    expect((await drop(testApp(), '0f8fad5b-d9cb-469f-a165-70867728950e')).status).toBe(503);
  });
});
