import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createJobEvents } from '../../src/services/channel/events.ts';
import { createPrintHistory } from '../../src/services/history/service.ts';
import {
  counterWh,
  createPrintEnergy,
  takeCounter,
  type PrintEnergy,
} from '../../src/services/plug/energy.ts';
import type { PlugEnergyReading } from '../../src/services/plug/types.ts';
import type { OutboxEntryInput } from '../../src/services/outbox/service.ts';
import type { EventsBody, JobEvent } from '../../src/shared/channel.ts';
import { capturingLogger } from '../helpers.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T23:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A plug that reports what the test says, with listeners as the plug service has them. */
function fakePlug() {
  let energy: PlugEnergyReading | null = null;
  let power: { power_w: number; at: string } | null = null;
  const listeners = new Set<() => void>();
  const at = () => new Date(Date.now()).toISOString();
  return {
    energy: () => energy,
    power: () => power,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    counter(kwh: number | null) {
      energy = kwh === null ? null : { today_kwh: kwh, at: at() };
      for (const listener of listeners) listener();
    },
    watts(w: number | null) {
      power = w === null ? null : { power_w: w, at: at() };
      for (const listener of listeners) listener();
    },
  };
}

/** The tests' local day: UTC, so that they run alike in every time zone. */
const utcDay = (iso: string) => iso.slice(0, 10);

function setup(options: { eurPerKwh?: number | null; db?: Database } = {}) {
  const db = options.db ?? openDatabase(':memory:');
  if (!options.db) migrate(db);
  const plug = fakePlug();
  const energy = createPrintEnergy({
    db,
    log: silentLogger,
    plug,
    eurPerKwh: options.eurPerKwh ?? null,
    monotonicMs: () => Date.now(),
    localDay: utcDay,
  });
  energy.start();
  return { db, plug, energy };
}

/** An open print record as the history writes one. */
function openRecord(db: Database, id = 1, at = '2026-12-18T23:00:00Z'): void {
  db.run(
    `INSERT INTO print_records (id, job_id, started_at, filaments_json, created_at, updated_at)
     VALUES (?, NULL, ?, '[]', ?, ?)`,
    id,
    at,
    at,
    at,
  );
}

function endRecord(db: Database, energy: PrintEnergy, id = 1) {
  const at = new Date(Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  db.run("UPDATE print_records SET finished_at = ?, result = 'completed' WHERE id = ?", at, id);
  const row = db.get<Record<string, unknown>>('SELECT * FROM print_records WHERE id = ?', id);
  energy.recordEnded({
    id,
    started_at: row?.started_at,
    sent_at: null,
    finished_at: at,
  } as unknown as Parameters<PrintEnergy['recordEnded']>[0]);
  return db.get<{
    energy_wh: number | null;
    energy_method: string | null;
    energy_power_wh: number | null;
    price_per_kwh: number | null;
  }>('SELECT energy_wh, energy_method, energy_power_wh, price_per_kwh FROM print_records WHERE id = ?', id);
}

/**
 * The plug reports for `minutes`: power every 10 s, the counter every 60 s, rising with `watts` from `startKwh` and
 * shown to the Wh as the plug shows it. Returns the exact counter at the end.
 */
function run(plug: ReturnType<typeof fakePlug>, minutes: number, watts: number, startKwh: number): number {
  let kwh = startKwh;
  for (let second = 10; second <= minutes * 60; second += 10) {
    vi.advanceTimersByTime(10_000);
    kwh += (watts / 1000) * (10 / 3600);
    plug.watts(watts);
    if (second % 60 === 0) plug.counter(Math.round(kwh * 1000) / 1000);
  }
  return kwh;
}

describe('the counter of a print', () => {
  const empty = { day_start_kwh: null, last_kwh: null, carried_wh: 0 };

  it('takes what the counter rose from the start to the end', () => {
    expect(counterWh(takeCounter(empty, 0.5, false))).toBe(0);
    let row = takeCounter(empty, 0.5, false);
    row = takeCounter(row, 0.62, false);
    expect(counterWh(row)).toBeCloseTo(120, 6);
  });

  it('adds the day up to its last value when the counter starts again on a new day', () => {
    let row = takeCounter(empty, 2.4, false);
    row = takeCounter(row, 2.55, false);
    row = takeCounter(row, 0.03, true);
    expect(row).toMatchObject({ day_start_kwh: 0, last_kwh: 0.03 });
    row = takeCounter(row, 0.1, false);
    expect(counterWh(row)).toBeCloseTo(150 + 100, 6);
    expect(counterWh(empty)).toBeNull();
  });

  it('D3 (review): a counter that dips on the same day (the MQTT bridge restarts and sends 0 once) is ignored', () => {
    let row = takeCounter(empty, 0.4, false);
    row = takeCounter(row, 0.42, false);
    const dipped = takeCounter(row, 0, false);
    expect(dipped).toBe(row);
    row = takeCounter(dipped, 0.45, false);
    // The print took 50 Wh, not 20 + 450.
    expect(counterWh(row)).toBeCloseTo(50, 6);
  });
});

describe('the energy of a print', () => {
  it('is the counter’s rise, with the power’s sum as a cross-check and the price', () => {
    const { db, plug, energy } = setup({ eurPerKwh: 0.32 });
    plug.counter(1.2);
    plug.watts(150);
    openRecord(db);
    energy.recordBegun(1, '2026-12-18T23:00:00Z');
    run(plug, 30, 150, 1.2);

    expect(endRecord(db, energy)).toEqual({
      energy_wh: 75,
      energy_method: 'counter',
      energy_power_wh: 75,
      price_per_kwh: 0.32,
    });
    expect(db.get('SELECT * FROM print_energy')).toBeUndefined();
  });

  it('crosses midnight: the old day’s part is carried over', () => {
    const { db, plug, energy } = setup();
    vi.setSystemTime(new Date('2026-12-18T23:30:00Z'));
    plug.counter(3.1);
    plug.watts(120);
    openRecord(db, 1, '2026-12-18T23:30:00Z');
    energy.recordBegun(1, '2026-12-18T23:30:00Z');
    run(plug, 20, 120, 3.1);
    // The plug's day ends: the next counter is small again.
    vi.advanceTimersByTime(60_000);
    plug.counter(0.002);
    run(plug, 20, 120, 0.002);

    const ended = endRecord(db, energy);
    // 20 min at 120 W before midnight (40 Wh), 2 Wh into the new day, 20 min after (40 Wh); the power's sum does not
    // bridge the minute without a report.
    expect(ended).toMatchObject({ energy_method: 'counter', energy_wh: 82 });
    expect(ended?.energy_power_wh).toBeCloseTo(79.7, 1);
  });

  it('ignores a counter of 0 from a restarting MQTT bridge in the middle of the day, logged once', () => {
    const log = capturingLogger();
    const db = openDatabase(':memory:');
    migrate(db);
    const plug = fakePlug();
    const energy = createPrintEnergy({
      db,
      log: log.log,
      plug,
      eurPerKwh: null,
      monotonicMs: () => Date.now(),
      localDay: utcDay,
    });
    energy.start();
    vi.setSystemTime(new Date('2026-12-18T14:00:00Z'));
    plug.counter(0.4);
    openRecord(db, 1, '2026-12-18T14:00:00Z');
    energy.recordBegun(1, '2026-12-18T14:00:00Z');
    vi.advanceTimersByTime(60_000);
    plug.counter(0.42);
    vi.advanceTimersByTime(60_000);
    plug.counter(0);
    vi.advanceTimersByTime(60_000);
    plug.counter(0);
    vi.advanceTimersByTime(60_000);
    plug.counter(0.45);

    expect(endRecord(db, energy)).toMatchObject({ energy_wh: 50, energy_method: 'counter' });
    expect(
      log.lines.filter(
        (line) => line.msg === "The plug's energy counter fell without a new day; the reading was ignored",
      ),
    ).toHaveLength(1);
  });

  it('survives a restart of the bridge: the counter from where it was noted', () => {
    const first = setup();
    first.plug.counter(0.5);
    openRecord(first.db);
    first.energy.recordBegun(1, '2026-12-18T23:00:00Z');
    run(first.plug, 10, 100, 0.5);
    first.energy.stop();

    // Down for a minute; the plug counted on (100 W: 1.7 Wh).
    vi.advanceTimersByTime(60_000);
    const second = setup({ db: first.db });
    second.plug.counter(0.518);
    run(second.plug, 10, 100, 0.5183);
    const ended = endRecord(first.db, second.energy);
    // 21 minutes at 100 W: 35 Wh by the counter; the power's sum misses the minute down and a report after it.
    expect(ended).toMatchObject({ energy_method: 'counter', energy_wh: 35 });
    expect(ended?.energy_power_wh).toBeCloseTo(32.8, 1);
  });

  it('falls back to the power’s sum when the counter never came, if the reports cover the print', () => {
    const { db, plug, energy } = setup();
    plug.watts(100);
    openRecord(db);
    energy.recordBegun(1, '2026-12-18T23:00:00Z');
    for (let i = 0; i < 360; i += 1) {
      vi.advanceTimersByTime(10_000);
      plug.watts(100);
    }
    expect(endRecord(db, energy)).toMatchObject({
      energy_wh: 100,
      energy_method: 'power',
      energy_power_wh: 100,
    });
  });

  it('notes no energy when neither the counter nor enough power reports came; a long gap is not bridged', () => {
    const { db, plug, energy } = setup({ eurPerKwh: 0.3 });
    plug.watts(100);
    openRecord(db);
    energy.recordBegun(1, '2026-12-18T23:00:00Z');
    vi.advanceTimersByTime(10_000);
    plug.watts(100);
    vi.advanceTimersByTime(30 * 60_000);
    plug.watts(100);
    expect(endRecord(db, energy)).toEqual({
      energy_wh: null,
      energy_method: null,
      energy_power_wh: 0.3,
      price_per_kwh: null,
    });
  });

  it('does not use a counter that went stale by the end', () => {
    const { db, plug, energy } = setup();
    plug.counter(1);
    openRecord(db);
    energy.recordBegun(1, '2026-12-18T23:00:00Z');
    vi.advanceTimersByTime(60_000);
    plug.counter(1.01);
    plug.counter(null);
    expect(endRecord(db, energy)).toMatchObject({ energy_wh: null, energy_method: null });
  });

  it('never stands in the way of a record: a failure is logged', () => {
    const log = capturingLogger();
    const db = openDatabase(':memory:');
    migrate(db);
    const energy = createPrintEnergy({ db, log: log.log, plug: fakePlug(), eurPerKwh: null });
    db.exec('DROP TABLE print_energy');
    expect(() => energy.recordBegun(1, '2026-12-18T23:00:00Z')).not.toThrow();
    expect(log.lines.some((line) => line.msg === 'The energy of a print could not be noted')).toBe(true);
  });
});

describe('the energy through the print records and the job events', () => {
  it('goes on the record of a job and into its end event, with its cost', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const plug = fakePlug();
    const energy = createPrintEnergy({
      db,
      log: silentLogger,
      plug,
      eurPerKwh: 0.3,
      monotonicMs: () => Date.now(),
    });
    energy.start();
    const history = createPrintHistory({
      db,
      log: silentLogger,
      onRecordBegun: (id, at) => energy.recordBegun(id, at),
      onRecordEnded: (record) => energy.recordEnded(record),
    });
    const entries: OutboxEntryInput[] = [];
    const events = createJobEvents({
      db,
      log: silentLogger,
      outbox: { enqueue: (entry) => (entries.push(entry), entry.id ?? 'x'), lost: () => undefined },
      recordOf: (jobId) => energy.withEnergy(history.byJob(jobId)),
    });
    plug.counter(2);
    plug.watts(140);
    const job = {
      id: 7,
      requestId: 3,
      filename: 'part.gcode.3mf',
      plate: 1,
      printRef: '42',
      status: 'UPLOADING',
      estimatedTimeSeconds: 3600,
      weightGrams: 20,
      filaments: [],
      printMapping: null,
      startedAt: null,
      finishedAt: null,
      failureReason: null,
      outcome: null,
    } as unknown as Parameters<typeof history.jobSaved>[0];
    const step = (before: typeof job, change: Record<string, unknown>) => {
      const after = { ...before, ...change } as typeof job;
      db.transaction(() => {
        events.jobSaved(before, after);
        history.jobSaved(before, after);
      });
      return after;
    };
    let current = step(job, { status: 'STARTING' });
    current = step(current, { status: 'PRINTING', startedAt: '2026-12-18T23:00:00Z' });
    run(plug, 60, 140, 2);
    step(current, { status: 'COMPLETED', finishedAt: '2026-12-19T00:00:00Z' });

    const completed = entries
      .map((entry) => (entry.payload as EventsBody).events[0] as JobEvent)
      .find((event) => event.type === 'job_completed');
    expect(completed?.data).toMatchObject({ energy: { wh: 140, cost_eur: 0.04, eur_per_kwh: 0.3 } });
    expect(history.byJob(7)).toMatchObject({
      energy_wh: 140,
      energy_method: 'counter',
      energy_power_wh: 140,
      price_per_kwh: 0.3,
    });
  });
});
