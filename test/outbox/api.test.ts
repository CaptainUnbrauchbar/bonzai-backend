// GET /api/outbox (admin) and the outbox's summary in GET /api/app-access (admin, panel): what waits and why, never
// a payload.

import { afterEach, describe, expect, it } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createOutbox, type Outbox } from '../../src/services/outbox/service.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import { OutboxListSchema } from '../../src/shared/outbox.ts';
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
