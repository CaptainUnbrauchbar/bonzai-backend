// The limits of the app's `hello` (contract 1, section 3): the bridge uses them for a connection when they are
// valid, the contract's constants where they are missing or out of range, and the constants again once the gate
// closes, until the next `hello`. An app from before the limits sends none.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { createOutbox, type Outbox } from '../../src/services/outbox/service.ts';
import { CHANNEL_LIMITS, resolveChannelLimits } from '../../src/shared/channel.ts';
import { capturingLogger } from '../helpers.ts';

const HOUR = 3_600_000;
let db: Database;
let fake: ReturnType<typeof createFakeApp>;
let outbox: Outbox;
let lines: ReturnType<typeof capturingLogger>['lines'];

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-19T12:00:00Z') });
  db = openDatabase(':memory:');
  migrate(db);
  fake = createFakeApp();
  const captured = capturingLogger();
  lines = captured.lines;
  outbox = createOutbox({ db, log: captured.log, delivery: fake.delivery });
  outbox.start();
});

afterEach(async () => {
  await outbox.stop();
  vi.useRealTimers();
  db.close();
});

const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const warnings = () => lines.filter((line) => line.level === 'warn' && /limits/.test(line.msg));

/** Has the gate ask `hello`, which opens or closes it by what it answers. */
async function ask(): Promise<void> {
  outbox.askGate();
  await advance();
}

describe('the limits of a hello', () => {
  it('uses the contract’s constants before any hello', () => {
    expect(outbox.limits()).toEqual(CHANNEL_LIMITS);
  });

  it('applies the limits of the app’s hello for the connection', async () => {
    fake.controls.setHelloLimits({
      events_per_call: 3,
      bookings_per_call: 4,
      body_bytes: 32_768,
      progress_interval_seconds: 15,
      progress_stale_seconds: 300,
    });
    await ask();
    expect(outbox.status().gate.state).toBe('open');
    expect(outbox.limits()).toEqual({
      eventsPerCall: 3,
      bookingsPerCall: 4,
      bodyBytes: 32_768,
      progressIntervalSeconds: 15,
      progressStaleSeconds: 300,
    });
    expect(warnings()).toEqual([]);
  });

  it('takes each valid limit on its own and falls back for the others, logging the field names once', async () => {
    fake.controls.setHelloLimits({
      events_per_call: 0,
      bookings_per_call: 'many',
      body_bytes: 65_536,
      progress_interval_seconds: 3600,
      progress_stale_seconds: 90,
    });
    await ask();
    expect(outbox.limits()).toEqual({ ...CHANNEL_LIMITS, progressStaleSeconds: 90 });
    const logged = warnings();
    expect(logged).toHaveLength(1);
    expect(logged[0]?.fields).toEqual(['events_per_call', 'bookings_per_call', 'progress_interval_seconds']);
    // The payload itself (the values) is not in the log.
    expect(JSON.stringify(lines)).not.toContain('many');
  });

  it.each([
    ['not an object', 'fast'],
    ['null', null],
    ['an array', [30, 120]],
    ['empty', {}],
    ['fractions', { progress_interval_seconds: 0.5, progress_stale_seconds: 99.5 }],
  ])('keeps the contract’s constants for limits that are %s', async (_name, limits) => {
    fake.controls.setHelloLimits(limits);
    await ask();
    expect(outbox.status().gate.state).toBe('open');
    expect(outbox.limits()).toEqual(CHANNEL_LIMITS);
  });

  it('an old hello without limits: the contract’s constants, no warning', async () => {
    fake.controls.setHelloLimits(undefined);
    await ask();
    expect(outbox.status().gate.state).toBe('open');
    expect(outbox.limits()).toEqual(CHANNEL_LIMITS);
    expect(warnings()).toEqual([]);
  });

  it('falls back to the constants when the gate closes and takes the new hello’s after a reconnect', async () => {
    fake.controls.setHelloLimits({ progress_interval_seconds: 10, progress_stale_seconds: 60 });
    await ask();
    expect(outbox.limits()).toMatchObject({ progressIntervalSeconds: 10, progressStaleSeconds: 60 });

    // The app refuses the token: the gate closes, and the constants stand until the next hello.
    fake.controls.setFailure('unauthorized');
    outbox.enqueue({ kind: 'job_event', path: '/api/bridge/events', payload: { n: 1 } });
    await advance();
    expect(outbox.status().gate.state).toBe('closed');
    expect(outbox.limits()).toEqual(CHANNEL_LIMITS);

    // Back again with other limits.
    fake.controls.setFailure(null);
    fake.controls.setHelloLimits({ progress_interval_seconds: 45, progress_stale_seconds: 200 });
    await advance(HOUR);
    expect(outbox.status().gate.state).toBe('open');
    expect(outbox.limits()).toMatchObject({ progressIntervalSeconds: 45, progressStaleSeconds: 200 });
  });
});

describe('resolveChannelLimits', () => {
  it('accepts the bounds and refuses what is just outside', () => {
    expect(
      resolveChannelLimits({ progress_interval_seconds: 5, progress_stale_seconds: 3600 }).invalid,
    ).toEqual(['events_per_call', 'bookings_per_call', 'body_bytes']);
    const outside = resolveChannelLimits({
      events_per_call: 51,
      bookings_per_call: 51,
      body_bytes: 1023,
      progress_interval_seconds: 4,
      progress_stale_seconds: 3601,
    });
    expect(outside.invalid).toHaveLength(5);
    expect(outside.limits).toEqual(CHANNEL_LIMITS);
  });
});
