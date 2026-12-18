// `askGate` of the outbox: a sender outside the outbox (the progress snapshots, never queued) wants the gate while
// nothing waits. `hello` is asked once while unchecked, never while open, and a closed gate keeps its time.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createOutbox, type Outbox } from '../../src/services/outbox/service.ts';

const HOUR = 3_600_000;
let db: Database;
let fake: ReturnType<typeof createFakeApp>;
let outbox: Outbox;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });
  db = openDatabase(':memory:');
  migrate(db);
  fake = createFakeApp();
  outbox = createOutbox({ db, log: silentLogger, delivery: fake.delivery });
});

afterEach(async () => {
  await outbox.stop();
  vi.useRealTimers();
  db.close();
});

const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe('askGate', () => {
  it('asks hello once with nothing waiting, and not again once the gate is open', async () => {
    outbox.start();
    await advance(HOUR);
    expect(fake.controls.helloCalls()).toBe(0);

    outbox.askGate();
    await advance();
    expect(fake.controls.helloCalls()).toBe(1);
    expect(outbox.status().gate.state).toBe('open');

    outbox.askGate();
    await advance(HOUR);
    expect(fake.controls.helloCalls()).toBe(1);
  });

  it('keeps the time of a closed gate: no hello before it, one after it, and no timer of its own', async () => {
    fake.controls.setHello('no_endpoints');
    outbox.start();
    outbox.askGate();
    await advance();
    expect(fake.controls.helloCalls()).toBe(1);
    expect(outbox.status().gate).toMatchObject({ state: 'closed', reason: 'no_endpoints' });

    outbox.askGate();
    await advance(HOUR - 1000);
    expect(fake.controls.helloCalls()).toBe(1);
    // Nothing waits: the hour passes without a hello of its own.
    await advance(2 * HOUR);
    expect(fake.controls.helloCalls()).toBe(1);

    fake.controls.setHello('ok');
    outbox.askGate();
    await advance();
    expect(fake.controls.helloCalls()).toBe(2);
    expect(outbox.status().gate.state).toBe('open');
  });

  it('does nothing before the start, after the stop and without app access', async () => {
    outbox.askGate();
    await advance();
    await outbox.stop();
    outbox.askGate();
    const off = createOutbox({ db, log: silentLogger, delivery: null });
    off.start();
    off.askGate();
    await advance();

    expect(fake.controls.helloCalls()).toBe(0);
    await off.stop();
  });
});

describe('onGateOpened', () => {
  it('tells its listeners when the gate opens after it was unchecked or closed, not while it stays open', async () => {
    const opened = vi.fn();
    const unsubscribe = outbox.onGateOpened(opened);
    fake.controls.setHello('no_endpoints');
    outbox.start();
    outbox.askGate();
    await advance();
    expect(opened).not.toHaveBeenCalled();

    // The channel is back: the next hello after the hour opens the gate.
    fake.controls.setHello('ok');
    await advance(HOUR);
    outbox.askGate();
    await advance();
    expect(outbox.status().gate.state).toBe('open');
    expect(opened).toHaveBeenCalledTimes(1);

    outbox.enqueue({ kind: 'job_started', path: '/api/bridge/events', payload: {} });
    await advance();
    expect(opened).toHaveBeenCalledTimes(1);

    unsubscribe();
    fake.controls.setHello('no_endpoints');
    outbox.enqueue({ kind: 'job_started', path: '/api/bridge/events', payload: {} });
    await advance();
    fake.controls.setHello('ok');
    await advance(HOUR);
    expect(opened).toHaveBeenCalledTimes(1);
  });
});
