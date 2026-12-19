// The outbox (AP-27) against the fake app's receiver: every delivery outcome, the order, one delivery at a time,
// the time to live, a restart with entries waiting, the stop in the middle of a delivery, and invariant 10 of the
// development plan: an entry reaches the app exactly once, also after an internet outage.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp, type FakeDeliveryOutcome } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { capturingLogger } from '../helpers.ts';
import { AppError } from '../../src/lib/errors.ts';
import { createOutboxStore } from '../../src/services/outbox/store.ts';
import {
  BOOKING_OUTBOX_KIND,
  createOutbox,
  signalReachable,
  type Outbox,
} from '../../src/services/outbox/service.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';

let db: Database;
let fake: ReturnType<typeof createFakeApp>;
let outboxes: Outbox[];

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });
  db = openDatabase(':memory:');
  migrate(db);
  fake = createFakeApp();
  outboxes = [];
});

afterEach(async () => {
  for (const outbox of outboxes) await outbox.stop();
  vi.useRealTimers();
  db.close();
});

/** An outbox on the test database; started unless said otherwise. */
function open(options: { start?: boolean; delivery?: 'fake' | null } = {}): Outbox {
  const outbox = createOutbox({
    db,
    log: silentLogger,
    delivery: options.delivery === null ? null : fake.delivery,
  });
  outboxes.push(outbox);
  if (options.start !== false) outbox.start();
  return outbox;
}

/** Lets the clock run on by `ms`, with every timer and promise that falls due. */
const store = () => createOutboxStore(db);
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const event = (n: number) => ({ kind: 'job_event', path: '/api/bridge/events', payload: { n } });
const received = () => fake.controls.received().map((receipt) => (receipt.body as { n: number }).n);
const entry = (outbox: Outbox, id: string) => outbox.list({ limit: 200 }).find((e) => e.id === id);

describe('a delivery', () => {
  it('goes out with its id as the idempotency key and counts as delivered', async () => {
    const outbox = open();
    const id = outbox.enqueue(event(1));
    await advance();

    expect(fake.controls.received()).toEqual([
      { id, method: 'POST', path: '/api/bridge/events', body: { n: 1 }, receipts: 1 },
    ]);
    expect(entry(outbox, id)).toMatchObject({
      state: 'delivered',
      attempts: 1,
      delivered_at: '2026-12-18T12:00:00Z',
    });
    expect(outbox.status()).toMatchObject({
      worker: 'idle',
      pending: 0,
      lastDeliveredAt: '2026-12-18T12:00:00Z',
    });
  });

  it('takes a PUT and an id the caller chose, to put it into the payload as well', async () => {
    const outbox = open();
    const id = '0f9e8d7c-6b5a-4f3e-9d2c-1b0a9f8e7d6c';
    outbox.enqueue({ kind: 'progress', method: 'PUT', path: '/api/bridge/progress/17', payload: { id }, id });
    await advance();

    expect(fake.controls.received()).toEqual([
      { id, method: 'PUT', path: '/api/bridge/progress/17', body: { id }, receipts: 1 },
    ]);
  });

  it('goes again with the same id after a time-out, and the app takes the repeat as one', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('accept_then_timeout');
    const id = outbox.enqueue(event(1));
    await advance();

    expect(entry(outbox, id)).toMatchObject({ state: 'pending', attempts: 1, last_error: 'timeout' });
    await advance(2000);

    expect(fake.controls.deliveryAttempts()).toEqual([
      { id, outcome: 'accept_then_timeout' },
      { id, outcome: 'accept' },
    ]);
    // Two receipts, one effect.
    expect(fake.controls.received()).toEqual([expect.objectContaining({ id, receipts: 2 })]);
    expect(entry(outbox, id)).toMatchObject({ state: 'delivered', attempts: 2 });
  });

  it.each<[string, FakeDeliveryOutcome, number | null]>([
    ['a time-out', 'timeout', null],
    ['a lost connection', 'network', null],
    ['a 5xx', 'server_error', 503],
    ['a 429', 'too_many_requests', 429],
    ['a 408', 'request_timeout', 408],
  ])('waits after %s and goes again', async (_name, outcome, status) => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes(outcome);
    const id = outbox.enqueue(event(1));
    await advance();

    expect(entry(outbox, id)).toMatchObject({
      state: 'pending',
      attempts: 1,
      last_status: status,
      next_attempt_at: '2026-12-18T12:00:02Z',
    });
    expect(outbox.status()).toMatchObject({
      worker: 'waiting',
      pending: 1,
      nextAttemptAt: '2026-12-18T12:00:02Z',
    });
    expect(outbox.status().lastError?.status).toBe(status);
    await advance(1900);
    expect(fake.controls.received()).toEqual([]);
    await advance(100);
    expect(received()).toEqual([1]);
  });

  it('waits longer after each failure, up to five minutes', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes(...Array<FakeDeliveryOutcome>(10).fill('server_error'));
    const id = outbox.enqueue(event(1));

    const waits: number[] = [];
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      await advance(attempt === 1 ? 0 : waits.at(-1));
      waits.push(Date.parse(entry(outbox, id)?.next_attempt_at ?? '') - Date.now());
    }
    expect(waits).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 300, 300].map((s) => s * 1000));
    await advance(300_000);
    expect(received()).toEqual([1]);
  });

  it('parks an entry the app refuses for good (400, 413, 415), and the next one goes', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected', 'payload_too_large', 'unsupported_media_type');
    const refused = outbox.enqueue(event(1));
    const tooLarge = outbox.enqueue(event(2));
    const wrongType = outbox.enqueue(event(4));
    const fine = outbox.enqueue(event(3));
    await advance();

    expect(received()).toEqual([3]);
    expect(entry(outbox, refused)).toMatchObject({
      state: 'parked',
      attempts: 1,
      last_error: 'rejected',
      last_status: 400,
    });
    expect(entry(outbox, tooLarge)).toMatchObject({ state: 'parked', last_status: 413 });
    expect(entry(outbox, wrongType)).toMatchObject({ state: 'parked', last_status: 415 });
    expect(entry(outbox, fine)).toMatchObject({ state: 'delivered', attempts: 1, last_error: null });
    expect(outbox.status()).toMatchObject({ worker: 'idle', pending: 0, parked: 3 });
    // Never again by itself.
    await advance(3_600_000);
    expect(fake.controls.deliveryAttempts()).toHaveLength(4);
  });

  it.each<[FakeDeliveryOutcome, string]>([
    ['unauthorized', 'unauthorized'],
    ['forbidden', 'forbidden'],
  ])('closes the gate on %s until hello answers again', async (outcome, code) => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes(outcome);
    const first = outbox.enqueue(event(1));
    outbox.enqueue(event(2));
    await advance(60_000);

    expect(fake.controls.deliveryAttempts()).toEqual([{ id: first, outcome }]);
    expect(outbox.status()).toMatchObject({
      worker: 'paused',
      pending: 2,
      parked: 0,
      gate: {
        state: 'closed',
        reason: code,
        since: '2026-12-18T12:00:00Z',
        nextCheckAt: '2026-12-18T12:15:00Z',
      },
    });
    expect(fake.controls.helloCalls()).toBe(1);

    // Another request of the bridge reaches the app: hello is asked again, and it decides.
    outbox.appReachable();
    await advance();
    expect(fake.controls.helloCalls()).toBe(2);
    expect(received()).toEqual([1, 2]);
    expect(outbox.status()).toMatchObject({ worker: 'idle', gate: { state: 'open', reason: null } });
  });

  it('tries once more after a pause of 15 minutes', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('unauthorized', 'unauthorized');
    outbox.enqueue(event(1));
    await advance(15 * 60_000 - 1000);
    expect(fake.controls.deliveryAttempts()).toHaveLength(1);

    await advance(1000);
    expect(fake.controls.deliveryAttempts()).toHaveLength(2);
    expect(outbox.status().worker).toBe('paused');

    await advance(15 * 60_000);
    expect(received()).toEqual([1]);
  });

  it('goes at once when the app is reached again, without waiting out its delay', async () => {
    const outbox = open();
    fake.controls.setFailure('network');
    outbox.enqueue(event(1));
    for (const ms of [0, 2000, 4000, 8000]) await advance(ms);
    expect(outbox.status().gate).toMatchObject({
      state: 'closed',
      reason: 'unreachable',
      nextCheckAt: '2026-12-18T12:00:30Z',
    });
    expect(fake.controls.helloCalls()).toBe(4);

    fake.controls.setFailure(null);
    outbox.appReachable();
    await advance();
    expect(received()).toEqual([1]);
  });

  it('hears that the app is reachable from every successful request of the spool copy', async () => {
    const outbox = open();
    const inventory = signalReachable(fake.inventory, () => outbox.appReachable(), silentLogger);
    fake.controls.setFailure('network');
    outbox.enqueue(event(1));
    await advance();
    fake.controls.setFailure(null);

    await inventory.listFilaments();
    await advance();

    expect(received()).toEqual([1]);
  });
});

describe('the gate: the app’s hello (contract 1)', () => {
  const HOUR = 3_600_000;

  it('asks nothing while nothing waits: a start with an empty outbox sends no request for a day', async () => {
    const outbox = open();
    await advance(24 * HOUR);

    expect(fake.controls.helloCalls()).toBe(0);
    expect(fake.controls.deliveryAttempts()).toEqual([]);
    expect(outbox.status()).toMatchObject({
      worker: 'idle',
      pending: 0,
      gate: { state: 'unchecked', checkedAt: null, nextCheckAt: null },
    });
  });

  it('asks hello once for the first entry that waits, and not again for the next ones', async () => {
    const outbox = open();
    await advance(HOUR);
    outbox.enqueue(event(1));
    expect(outbox.status().worker).toBe('checking');
    await advance();
    expect(fake.controls.helloCalls()).toBe(1);
    expect(received()).toEqual([1]);

    await advance(24 * HOUR);
    outbox.enqueue(event(2));
    await advance();
    expect(received()).toEqual([1, 2]);
    expect(fake.controls.helloCalls()).toBe(1);
  });

  it('stops asking once the last waiting entry expired behind a closed gate; the next entry asks when due', async () => {
    fake.controls.setHello('no_endpoints');
    const outbox = open();
    outbox.enqueue({ ...event(1), ttlMs: 1.5 * HOUR });
    outbox.enqueue({ ...event(2), ttlMs: 2.5 * HOUR });
    await advance();
    expect(fake.controls.helloCalls()).toBe(1);
    await advance(2 * HOUR);
    expect(fake.controls.helloCalls()).toBe(3);

    // 14:30: the second entry expires too; the check planned for 15:00 is dropped.
    await advance(HOUR / 2);
    expect(outbox.status()).toMatchObject({
      worker: 'paused',
      pending: 0,
      expired: 2,
      gate: { state: 'closed', reason: 'no_endpoints', checkedAt: '2026-12-18T14:00:00Z', nextCheckAt: null },
    });
    await advance(HOUR);
    expect(fake.controls.helloCalls()).toBe(3);

    // 15:30, the last answer is older than the hour: the next entry asks at once.
    fake.controls.setHello('ok');
    outbox.enqueue(event(3));
    await advance();
    expect(fake.controls.helloCalls()).toBe(4);
    expect(received()).toEqual([3]);
  });

  it('keeps the time of the next ask for an entry that comes before it, and drops it with the entry', async () => {
    fake.controls.setHello('no_endpoints');
    const outbox = open();
    outbox.enqueue({ ...event(1), ttlMs: 10 * 60_000 });
    await advance(10 * 60_000);
    expect(outbox.status()).toMatchObject({ pending: 0, expired: 1 });

    // 12:20, the last answer came at 12:00: this entry waits for the ask at 13:00 and expires at 12:50 before it.
    await advance(10 * 60_000);
    outbox.enqueue({ ...event(2), ttlMs: 30 * 60_000 });
    await advance();
    expect(outbox.status().gate.nextCheckAt).toBe('2026-12-18T13:00:00Z');
    await advance(24 * HOUR);
    expect(fake.controls.helloCalls()).toBe(1);
    expect(outbox.status()).toMatchObject({ pending: 0, expired: 2, gate: { nextCheckAt: null } });
  });

  it('asks hello once for the first entries, not before every delivery', async () => {
    const outbox = open();
    for (const n of [1, 2, 3]) outbox.enqueue(event(n));
    await advance();

    expect(received()).toEqual([1, 2, 3]);
    expect(fake.controls.helloCalls()).toBe(1);
    expect(outbox.status().gate).toMatchObject({
      state: 'open',
      reason: null,
      appVersion: '1.9.0',
      contracts: [1],
      checkedAt: '2026-12-18T12:00:00Z',
      nextCheckAt: null,
    });
  });

  it('holds everything against an app without the channel: none parked, hello once, then every hour', async () => {
    fake.controls.setHello('no_endpoints');
    const outbox = open();
    for (const n of [1, 2, 3]) outbox.enqueue(event(n));
    await advance();

    expect(fake.controls.helloCalls()).toBe(1);
    expect(fake.controls.deliveryAttempts()).toEqual([]);
    expect(outbox.status()).toMatchObject({
      worker: 'paused',
      pending: 3,
      parked: 0,
      gate: { state: 'closed', reason: 'no_endpoints', status: 404, nextCheckAt: '2026-12-18T13:00:00Z' },
    });

    await advance(HOUR - 1000);
    expect(fake.controls.helloCalls()).toBe(1);
    await advance(1000);
    expect(fake.controls.helloCalls()).toBe(2);
    await advance(HOUR);
    expect(fake.controls.helloCalls()).toBe(3);
    expect(outbox.status()).toMatchObject({ pending: 3, parked: 0 });

    // The app gets the channel: the next hourly hello opens the gate, and the entries go in their order.
    fake.controls.setHello('ok');
    await advance(HOUR);
    expect(received()).toEqual([1, 2, 3]);
    expect(outbox.status()).toMatchObject({ worker: 'idle', pending: 0, parked: 0, gate: { state: 'open' } });
  });

  it.each<['other_contract' | 'invalid', string, number[] | null]>([
    ['other_contract', 'contract', [2]],
    ['invalid', 'invalid_answer', null],
  ])('holds everything when hello answers %s, and asks again every hour', async (mode, reason, contracts) => {
    fake.controls.setHello(mode);
    const outbox = open();
    outbox.enqueue(event(1));
    await advance();

    expect(outbox.status()).toMatchObject({
      worker: 'paused',
      pending: 1,
      gate: { state: 'closed', reason, contracts },
    });
    expect(fake.controls.deliveryAttempts()).toEqual([]);
    await advance(HOUR);
    expect(fake.controls.helloCalls()).toBe(2);
  });

  it('parks nothing on a 404 in the middle of a run: the gate closes and hello decides', async () => {
    const outbox = open();
    outbox.enqueue(event(1));
    await advance();
    expect(received()).toEqual([1]);

    // A rollback of the app: the channel is gone.
    fake.controls.setHello('no_endpoints');
    const second = outbox.enqueue(event(2));
    outbox.enqueue(event(3));
    await advance();

    expect(entry(outbox, second)).toMatchObject({
      state: 'pending',
      attempts: 1,
      last_error: 'not_found',
      last_status: 404,
    });
    expect(outbox.status()).toMatchObject({
      worker: 'paused',
      pending: 2,
      parked: 0,
      gate: { state: 'closed', reason: 'no_endpoints' },
    });
    // Asked at once after the 404, then the hour.
    expect(fake.controls.helloCalls()).toBe(2);
    expect(fake.controls.deliveryAttempts()).toHaveLength(2);

    fake.controls.setHello('ok');
    await advance(HOUR);
    expect(received()).toEqual([1, 2, 3]);
    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0 });
  });

  it('asks hello again after a single 404 and goes on once it answers, the entry after its delay', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('not_found');
    const id = outbox.enqueue(event(1));
    await advance();

    expect(fake.controls.helloCalls()).toBe(2);
    expect(outbox.status().gate.state).toBe('open');
    expect(entry(outbox, id)).toMatchObject({ state: 'pending', next_attempt_at: '2026-12-18T12:00:02Z' });
    await advance(2000);
    expect(received()).toEqual([1]);
  });

  it('is not opened by a successful spool request while the app lacks the channel', async () => {
    fake.controls.setHello('no_endpoints');
    const outbox = open();
    const inventory = signalReachable(fake.inventory, () => outbox.appReachable(), silentLogger);
    outbox.enqueue(event(1));
    await advance();

    // The app is there and takes the token for its spools – and has the channel by now, but only hello says so.
    fake.controls.setHello('ok');
    await inventory.listFilaments();
    await advance(60_000);

    expect(fake.controls.helloCalls()).toBe(1);
    expect(fake.controls.deliveryAttempts()).toEqual([]);
    expect(outbox.status()).toMatchObject({
      worker: 'paused',
      gate: { state: 'closed', reason: 'no_endpoints' },
    });

    await advance(HOUR);
    expect(received()).toEqual([1]);
  });

  it('waits out an unreachable app with the growing delay, and asks at once when it is reached', async () => {
    fake.controls.setFailure('timeout');
    const outbox = open();
    outbox.enqueue(event(1));
    await advance();
    expect(outbox.status().gate).toMatchObject({
      state: 'closed',
      reason: 'unreachable',
      nextCheckAt: '2026-12-18T12:00:02Z',
    });
    await advance(2000);
    expect(fake.controls.helloCalls()).toBe(2);

    fake.controls.setFailure(null);
    outbox.appReachable();
    await advance();
    expect(fake.controls.helloCalls()).toBe(3);
    expect(received()).toEqual([1]);
  });

  it('stops cleanly while the gate is closed, and goes on after the restart', async () => {
    fake.controls.setHello('no_endpoints');
    const before = open();
    const id = before.enqueue(event(1));
    await advance();
    await before.stop();
    expect(before.status()).toMatchObject({ worker: 'stopped', pending: 1 });

    await advance(2 * HOUR);
    expect(fake.controls.helloCalls()).toBe(1);

    fake.controls.setHello('ok');
    open();
    await advance();
    expect(fake.controls.received()).toEqual([expect.objectContaining({ id, receipts: 1 })]);
  });
});

describe('the signal from the spool copy', () => {
  it('never turns a request the app answered into an error', async () => {
    const { log, lines } = capturingLogger();
    const inventory = signalReachable(
      fake.inventory,
      () => {
        throw new Error('the outbox failed');
      },
      log,
    );

    const item = await inventory.createItem({
      item_type: 'filament',
      category: 'Filament',
      attributes: { material: 'PLA' },
    });

    expect(item).toMatchObject({ name: 'PLA', item_type: 'filament' });
    expect(fake.controls.items()).toHaveLength(4);
    expect(lines.map((line) => line.msg)).toEqual(['Telling the outbox that the app is reachable failed']);
  });

  it('keeps a request of the copy as it was when the outbox cannot write', async () => {
    const outbox = open();
    const inventory = signalReachable(fake.inventory, () => outbox.appReachable(), silentLogger);
    db.exec('DROP TABLE outbox');

    await expect(inventory.listFilaments()).resolves.toMatchObject({ skipped: 0 });
  });
});

describe('sending a parked entry again', () => {
  const DAY = 24 * 3_600_000;

  /** The error `work` throws, which must be one of the API's. */
  function refusal(work: () => unknown): AppError {
    let caught: unknown = null;
    try {
      work();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    return caught as AppError;
  }

  it('delivers it once after the app was fixed, with its same id, keeping why it was parked until then', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue(event(1));
    await advance();
    expect(entry(outbox, id)).toMatchObject({
      state: 'parked',
      attempts: 1,
      last_error: 'rejected',
      last_status: 400,
      app_error: { code: 'rejected', message: 'The fake app answers 400.' },
    });
    expect(outbox.status().parked).toBe(1);

    expect(outbox.retry(id)).toMatchObject({
      id,
      state: 'pending',
      attempts: 1,
      next_attempt_at: '2026-12-18T12:00:00Z',
      last_error: 'rejected',
      app_error: { code: 'rejected' },
    });
    await advance();

    expect(fake.controls.received()).toEqual([expect.objectContaining({ id, receipts: 1 })]);
    expect(entry(outbox, id)).toMatchObject({ state: 'delivered', attempts: 2 });
    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0 });
    await advance(DAY);
    expect(fake.controls.deliveryAttempts()).toHaveLength(2);
  });

  it('puts it back at its old place in the order, before the entries made after it', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected');
    const first = outbox.enqueue(event(1));
    await advance();
    fake.controls.setFailure('network');
    outbox.enqueue(event(2));
    outbox.enqueue(event(3));
    await advance();

    outbox.retry(first);
    fake.controls.setFailure(null);
    outbox.appReachable();
    await advance();

    expect(received()).toEqual([1, 2, 3]);
  });

  it('refuses an entry that is not parked, and an unknown one, changing nothing', async () => {
    const outbox = open();
    const delivered = outbox.enqueue(event(1));
    await advance();
    fake.controls.setFailure('network');
    const waiting = outbox.enqueue(event(2));
    await advance();
    const unknown = '00000000-0000-4000-8000-000000000000';

    const cases: [string, number, string][] = [
      [delivered, 409, 'The app took this entry already.'],
      [waiting, 409, 'This entry waits for its delivery already.'],
      [unknown, 404, `There is no outbox entry ${unknown}.`],
    ];
    for (const [id, status, text] of cases) {
      const error = refusal(() => outbox.retry(id));
      expect(error.status).toBe(status);
      expect(error.text(API_MESSAGES.en)).toBe(text);
    }
    expect(entry(outbox, delivered)?.state).toBe('delivered');
    expect(entry(outbox, waiting)).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('refuses a parked entry whose time to live has run out and marks it expired; nothing is sent', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue({ ...event(1), ttlMs: 10_000 });
    await advance();
    await advance(10_000);
    // Nothing waits, so no round ran since: the retry itself finds the entry past its time to live.
    expect(store().byId(id)?.state).toBe('parked');

    const error = refusal(() => outbox.retry(id));

    expect(error.status).toBe(409);
    expect(error.text(API_MESSAGES.de)).toBe(
      'Die Lebensdauer dieses Eintrags ist abgelaufen; er wird nicht mehr gesendet.',
    );
    expect(entry(outbox, id)).toMatchObject({ state: 'expired', last_error: 'rejected' });
    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0, expired: 1 });
    await advance(60_000);
    expect(fake.controls.deliveryAttempts()).toHaveLength(1);
  });

  it('counts a parked entry past its time to live as expired at once, before any round of the worker', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue({ ...event(1), ttlMs: 10_000 });
    await advance();
    expect(outbox.status()).toMatchObject({ parked: 1, expired: 0 });
    await advance(10_000);
    // Nothing waits, so the worker looks at nothing: the entry is still parked in the table until somebody asks.
    expect(store().byId(id)?.state).toBe('parked');

    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0, expired: 1 });
    expect(entry(outbox, id)?.state).toBe('expired');
  });

  it('shows a parked entry past its time to live as expired in the list too, also when filtering by state', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue({ ...event(1), ttlMs: 10_000 });
    await advance(10_000);

    expect(outbox.list({ state: 'parked', limit: 10 })).toEqual([]);
    expect(outbox.list({ state: 'expired', limit: 10 }).map((e) => e.id)).toEqual([id]);
  });

  it('expires only the entry whose retry is asked for, never another one, above all not one under delivery', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected');
    const parked = outbox.enqueue({ ...event(1), ttlMs: 10_000 });
    await advance();
    // A second one is under delivery right now (the app does not answer) and its time to live runs out meanwhile.
    fake.controls.queueDeliveryOutcomes('hang');
    const other = outbox.enqueue({ ...event(2), ttlMs: 10_000 });
    await advance(10_000);

    const error = refusal(() => outbox.retry(parked));

    expect(error.status).toBe(409);
    expect(store().byId(parked)?.state).toBe('expired');
    expect(store().byId(other)?.state).toBe('pending');
  });

  it('keeps an entry parked again after a retry for 30 days from that try, not from its making', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected', 'rejected');
    const id = outbox.enqueue(event(1));
    await advance();
    await advance(29 * DAY);
    outbox.retry(id);
    await advance();
    expect(entry(outbox, id)).toMatchObject({ state: 'parked', attempts: 2 });

    // Made 31 days ago, but tried again two days ago: the prune of the next round keeps it.
    await advance(2 * DAY);
    outbox.enqueue(event(2));
    await advance();
    expect(entry(outbox, id)?.state).toBe('parked');

    await advance(29 * DAY);
    outbox.enqueue(event(3));
    await advance();
    expect(entry(outbox, id)).toBeUndefined();
  });
});

describe('a parked usage booking and dropping a parked entry', () => {
  const DAY = 24 * 3_600_000;
  const booking = (n: number) => ({
    kind: BOOKING_OUTBOX_KIND,
    path: '/api/bridge/bookings',
    payload: { n },
  });

  function refusal(work: () => unknown): AppError {
    let caught: unknown = null;
    try {
      work();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    return caught as AppError;
  }

  it('is never pruned by age while parked, whereas every other parked kind is after 30 days', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected', 'rejected');
    const kept = outbox.enqueue(booking(1));
    const gone = outbox.enqueue(event(2));
    await advance();
    expect(outbox.status().parked).toBe(2);

    await advance(200 * DAY);
    outbox.enqueue(event(3));
    await advance();

    expect(entry(outbox, kept)).toMatchObject({ state: 'parked', kind: 'booking' });
    expect(entry(outbox, gone)).toBeUndefined();
  });

  it('is still sent again after months, and its delivered entry is pruned like any other after 7 days', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue(booking(1));
    await advance();
    await advance(100 * DAY);

    outbox.retry(id);
    await advance();
    expect(entry(outbox, id)?.state).toBe('delivered');

    await advance(8 * DAY);
    outbox.enqueue(event(2));
    await advance();
    expect(entry(outbox, id)).toBeUndefined();
  });

  it('drops a parked entry: it is gone, nothing is sent, and the log has its id and kind but not its payload', async () => {
    const logs = capturingLogger();
    const outbox = createOutbox({ db, log: logs.log, delivery: fake.delivery });
    outboxes.push(outbox);
    outbox.start();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue({ ...booking(1), payload: { secret: 'grams' } });
    await advance();

    outbox.drop(id);

    expect(entry(outbox, id)).toBeUndefined();
    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0, expired: 0 });
    await advance(DAY);
    expect(fake.controls.deliveryAttempts()).toHaveLength(1);
    const text = JSON.stringify(logs.lines);
    expect(text).toContain(id);
    expect(text).toContain('booking');
    expect(text).not.toContain('grams');
  });

  it('refuses to drop an entry that is not parked, an expired one or an unknown one, changing nothing', async () => {
    const outbox = open();
    const delivered = outbox.enqueue(event(1));
    await advance();
    fake.controls.queueDeliveryOutcomes('rejected');
    const parked = outbox.enqueue({ ...event(2), ttlMs: 10_000 });
    await advance();
    fake.controls.setFailure('network');
    const waiting = outbox.enqueue(event(3));
    await advance();
    await advance(10_000);
    const unknown = '00000000-0000-4000-8000-000000000000';

    const cases: [string, number, string][] = [
      [delivered, 409, 'The app took this entry already; there is nothing to drop.'],
      [
        waiting,
        409,
        'This entry waits for its delivery; only an entry the app refused (parked) can be dropped.',
      ],
      [parked, 409, 'The time to live of this entry has run out; it is deleted on its own later.'],
      [unknown, 404, `There is no outbox entry ${unknown}.`],
    ];
    for (const [id, status, text] of cases) {
      const error = refusal(() => outbox.drop(id));
      expect(error.status).toBe(status);
      expect(error.text(API_MESSAGES.en)).toBe(text);
    }
    expect(refusal(() => outbox.drop(delivered)).text(API_MESSAGES.de)).toBe(
      'Die App hat diesen Eintrag schon angenommen; es gibt nichts zu verwerfen.',
    );
    expect(entry(outbox, delivered)?.state).toBe('delivered');
    expect(entry(outbox, waiting)?.state).toBe('pending');
    expect(entry(outbox, parked)?.state).toBe('expired');
  });

  it('forgets the error of an earlier refusal once the entry is delivered', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('rejected');
    const id = outbox.enqueue(event(1));
    await advance();
    expect(entry(outbox, id)).toMatchObject({
      last_error: 'rejected',
      last_status: 400,
      app_error: { code: 'rejected' },
    });

    outbox.retry(id);
    await advance();

    expect(entry(outbox, id)).toMatchObject({
      state: 'delivered',
      attempts: 2,
      last_error: null,
      last_status: null,
      app_error: null,
    });
  });
});

describe('the time to live', () => {
  it('drops an entry that could not be delivered in time and marks it expired', async () => {
    const outbox = open();
    fake.controls.setFailure('server_error');
    const progress = outbox.enqueue({ ...event(1), ttlMs: 10_000 });
    const booking = outbox.enqueue(event(2));
    await advance(0);
    await advance(2000);
    await advance(4000);
    await advance(4000);

    expect(entry(outbox, progress)).toMatchObject({ state: 'expired', expires_at: '2026-12-18T12:00:10Z' });
    expect(entry(outbox, booking)).toMatchObject({ state: 'pending', expires_at: null });
    expect(outbox.status()).toMatchObject({ pending: 1, expired: 1 });

    fake.controls.setFailure(null);
    outbox.appReachable();
    await advance();
    expect(received()).toEqual([2]);
  });

  it('marks an entry expired also while the outbox is paused', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('unauthorized');
    const progress = outbox.enqueue({ ...event(1), ttlMs: 30_000 });
    await advance();
    expect(outbox.status().worker).toBe('paused');

    await advance(30_000);

    expect(entry(outbox, progress)?.state).toBe('expired');
    expect(outbox.status()).toMatchObject({ worker: 'paused', pending: 0, expired: 1 });
  });
});

describe('the order', () => {
  it('delivers the entries in the order they were made, the later ones waiting behind a failure', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('server_error', 'timeout');
    for (const n of [1, 2, 3, 4, 5]) outbox.enqueue(event(n));
    await advance();

    expect(received()).toEqual([]);
    await advance(2000);
    expect(received()).toEqual([]);
    await advance(4000);
    expect(received()).toEqual([1, 2, 3, 4, 5]);
  });

  it('never has two deliveries under way at the same time', async () => {
    const outbox = open();
    fake.controls.queueDeliveryOutcomes('hang');
    outbox.enqueue(event(1));
    await advance();
    outbox.enqueue(event(2));
    outbox.enqueue(event(3));
    outbox.appReachable();
    await advance(60_000);

    expect(fake.controls.maxConcurrentDeliveries()).toBe(1);
    expect(outbox.status().worker).toBe('delivering');
  });
});

describe('a restart and the stop', () => {
  it('delivers after a restart what waited before it, with the same ids', async () => {
    const before = open();
    fake.controls.queueDeliveryOutcomes('server_error');
    const ids = [before.enqueue(event(1)), before.enqueue(event(2))];
    await advance();
    await before.stop();

    // The wait the first one got before the restart still holds.
    open();
    await advance();
    expect(fake.controls.received()).toEqual([]);
    await advance(2000);

    expect(fake.controls.received().map((receipt) => receipt.id)).toEqual(ids);
  });

  it('cuts off the delivery under way at the stop; after the restart it goes again with its id, once', async () => {
    const before = open();
    fake.controls.queueDeliveryOutcomes('hang');
    const id = before.enqueue(event(1));
    await advance();
    expect(before.status().worker).toBe('delivering');

    await before.stop();
    expect(before.status().worker).toBe('stopped');
    expect(entry(before, id)).toMatchObject({ state: 'pending' });

    const after = open();
    await advance();
    expect(fake.controls.received()).toEqual([expect.objectContaining({ id, receipts: 1 })]);
    expect(entry(after, id)?.state).toBe('delivered');
  });

  it('keeps what is enqueued before the start and delivers it once started', async () => {
    const outbox = open({ start: false });
    outbox.enqueue(event(1));
    await advance(10_000);
    expect(received()).toEqual([]);

    outbox.start();
    await advance();
    expect(received()).toEqual([1]);
  });
});

describe('enqueueing', () => {
  it('belongs to the caller’s transaction: rolled back, nothing goes out', async () => {
    const outbox = open();
    expect(() =>
      db.transaction(() => {
        outbox.enqueue(event(1));
        throw new Error('the change failed');
      }),
    ).toThrow('the change failed');
    db.transaction(() => outbox.enqueue(event(2)));
    await advance();

    expect(received()).toEqual([2]);
    expect(outbox.list({ limit: 10 })).toHaveLength(1);
  });

  it('refuses an id that is not a UUID in lower case and a path outside the app’s API', () => {
    const outbox = open();

    expect(() => outbox.enqueue({ ...event(1), id: 'not-a-uuid' })).toThrow();
    expect(() => outbox.enqueue({ ...event(1), id: '0F9E8D7C-6B5A-4F3E-9D2C-1B0A9F8E7D6C' })).toThrow();
    expect(() => outbox.enqueue({ ...event(1), path: 'https://elsewhere.example/api' })).toThrow();
  });

  it('keeps entries waiting while the app access is off', async () => {
    const outbox = open({ delivery: null });
    outbox.enqueue(event(1));
    await advance(60_000);

    expect(outbox.status()).toMatchObject({ worker: 'off', pending: 1 });
  });
});

describe('invariant 10', () => {
  it('delivers every entry exactly once, also after an internet outage', async () => {
    const outbox = open();
    fake.controls.setFailure('network');
    for (const n of [1, 2, 3]) outbox.enqueue(event(n));
    // An hour without the internet, entries added meanwhile, and one answer lost on the way back afterwards.
    for (let minute = 0; minute < 60; minute += 1) await advance(60_000);
    outbox.enqueue(event(4));
    fake.controls.setFailure(null);
    fake.controls.queueDeliveryOutcomes('accept_then_timeout');
    outbox.appReachable();
    await advance();
    await advance(2000);

    expect(received()).toEqual([1, 2, 3, 4]);
    expect(fake.controls.received().every((receipt) => receipt.receipts <= 2)).toBe(true);
    expect(outbox.status()).toMatchObject({ pending: 0, worker: 'idle' });
  });
});
