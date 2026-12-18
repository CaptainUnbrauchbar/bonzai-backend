// The energy of a print from the smart plug (AP-44): noted while a print record is open and written on the record when
// it ends (migration 0015). No Hono. docs/ARCHITECTURE.md, "Smart plug".
//
// Two ways, side by side:
// - The counter: the plug's own energy counter of today (`today_kwh`, every 60 s). The print's energy is what it rose
//   from the start of the print to its end. The counter starts again at the plug's local midnight: a counter lower
//   than the last one seen, on a later local day of the server than that one (the server's time zone), ends a day,
//   whose part up to its last value is carried over, and the new day counts from 0. What the plug counted between its
//   last report of the old day and midnight (at most a minute) is lost. A lower counter on the same day is no new day
//   – the MQTT bridge restarting and sending 0 once, a dip – and is ignored (logged once for a run of them), so a day
//   is never counted twice.
// - The power: the plug's power reports (every 10 s), summed over time between two reports at most `MAX_POWER_GAP_MS`
//   apart (a longer gap is not bridged). A cross-check beside the counter, and the value when the counter cannot be
//   used.
//
// The record gets the counter's value (`energy_method` `counter`) when the counter was read at the start (or later
// in the print) and is fresh at its end; else the power's (`power`) when the reports cover at least
// `MIN_POWER_COVERAGE` of the print; else none. With a price (`PLUG_EUR_PER_KWH`) the record keeps it, and the job's
// end event carries the cost (contract 1, `energy`).
//
// What is measured while a print runs is kept in `print_energy`, written once a minute with the counter, so that a
// restart of the bridge loses nothing of the counter (and at most a minute of the power's sum). The job's end event is
// written in the queue's transaction before the record ends: it asks `withEnergy` for the energy as it would end now.

import type { Database } from '../../db/database.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { EnergyMethod, PrintRecord } from '../../shared/history.ts';
import type { PlugService } from './types.ts';

/** Two power reports further apart than this are not summed across (they come every 10 s). */
export const MAX_POWER_GAP_MS = 30_000;
/** The power's sum stands in for the counter only when its reports cover at least this share of the print. */
export const MIN_POWER_COVERAGE = 0.8;

type MeterRow = {
  record_id: number;
  day_start_kwh: number | null;
  last_kwh: number | null;
  /** When the plug reported `last_kwh`, ISO 8601: its local day decides whether a lower counter is a new day. */
  last_at: string | null;
  carried_wh: number;
  power_wh: number;
  power_s: number;
  started_at: string;
  updated_at: string;
};

export type PrintEnergyResult = {
  wh: number | null;
  method: EnergyMethod | null;
  /** The power's sum, the cross-check; `null` when no two reports could be summed. */
  power_wh: number | null;
};

export type PrintEnergyDeps = {
  db: Database;
  log: Logger;
  plug: Pick<PlugService, 'energy' | 'power' | 'subscribe'>;
  /** The price of a kWh in euros; `null`: no cost. */
  eurPerKwh: number | null;
  now?: () => string;
  /** Monotonic clock in milliseconds, for the power's sum. Default `performance.now()`. */
  monotonicMs?: () => number;
  /** The local day of a time, for the counter's midnight. Default the server's time zone. */
  localDay?: (iso: string) => string;
};

export type PrintEnergy = {
  /** The history's `onRecordBegun`: inside its savepoint. */
  recordBegun(recordId: number, at: string): void;
  /** The history's `onRecordEnded`: writes the energy on the record, inside the savepoint of its end. */
  recordEnded(record: PrintRecord): void;
  /** The record with its energy as it would end now, while it is open and measured; else the record as it is. */
  withEnergy(record: PrintRecord | null): PrintRecord | null;
  /** The energy of an open record as it would end now; `null` when the record is not measured. */
  current(recordId: number): PrintEnergyResult | null;
  /** Follows the plug's reports; the unsubscribe. */
  start(): void;
  stop(): void;
};

const round = (wh: number) => Math.round(wh * 10) / 10;

/** The seconds between two ISO times; 0 when one is missing. */
const secondsBetween = (from: string | null, to: string | null): number =>
  from === null || to === null ? 0 : Math.max(0, (Date.parse(to) - Date.parse(from)) / 1000);

/** The counter's part of a meter: the days carried over and the day so far; `null` when it was never read. */
export function counterWh(row: Pick<MeterRow, 'day_start_kwh' | 'last_kwh' | 'carried_wh'>): number | null {
  if (row.day_start_kwh === null || row.last_kwh === null) return null;
  return row.carried_wh + Math.max(0, row.last_kwh - row.day_start_kwh) * 1000;
}

/** The local day of a time in the server's time zone, as the plug's counter starts again at local midnight. */
export function serverLocalDay(iso: string): string {
  const date = new Date(iso);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/**
 * Takes one reading of the counter: the first, the next of the same day, or – lower than the last one and on a new
 * day (`newDay`) – the first of a new day. A lower one on the same day is no reading: the row comes back as it was.
 */
export function takeCounter<T extends Pick<MeterRow, 'day_start_kwh' | 'last_kwh' | 'carried_wh'>>(
  row: T,
  kwh: number,
  newDay: boolean,
): T {
  if (row.day_start_kwh === null || row.last_kwh === null)
    return { ...row, day_start_kwh: kwh, last_kwh: kwh };
  if (kwh < row.last_kwh) {
    // A dip or a 0 of a restarting MQTT bridge: not a new day, so nothing is counted twice.
    if (!newDay) return row;
    // Midnight: the old day up to its last value is carried over; the new day counts from 0.
    const carried = row.carried_wh + Math.max(0, row.last_kwh - row.day_start_kwh) * 1000;
    return { ...row, carried_wh: carried, day_start_kwh: 0, last_kwh: kwh };
  }
  return { ...row, last_kwh: kwh };
}

export function createPrintEnergy({
  db,
  log,
  plug,
  eurPerKwh,
  now = isoNow,
  monotonicMs = () => performance.now(),
  localDay = serverLocalDay,
}: PrintEnergyDeps): PrintEnergy {
  /** The open record's meter, as in the database plus the power summed since the last write. */
  let meter: MeterRow | null = null;
  let loaded = false;
  /** The counter reading and the power report taken last, by the time the plug got them. */
  let energyAt: string | null = null;
  let powerAt: string | null = null;
  /** The last power report summed from: its watts and when it was taken, on the monotonic clock. */
  let lastPower: { w: number; mono: number } | null = null;
  let unsubscribe: (() => void) | null = null;
  /** The last write failed: the next failure of a run is not logged again. */
  let failing = false;
  /** The last reading was a lower counter on the same day, ignored: the next one of a run is not logged again. */
  let dipping = false;

  function load(): MeterRow | null {
    if (!loaded) {
      meter = db.get<MeterRow>('SELECT * FROM print_energy ORDER BY record_id DESC LIMIT 1') ?? null;
      loaded = true;
    }
    return meter;
  }

  function save(row: MeterRow): void {
    db.run(
      `UPDATE print_energy SET day_start_kwh = ?, last_kwh = ?, last_at = ?, carried_wh = ?, power_wh = ?,
       power_s = ?, updated_at = ? WHERE record_id = ?`,
      row.day_start_kwh,
      row.last_kwh,
      row.last_at,
      row.carried_wh,
      row.power_wh,
      row.power_s,
      row.updated_at,
      row.record_id,
    );
  }

  /** Sums the newest power report into the meter, if it is new. */
  function takePower(row: MeterRow): MeterRow {
    const power = plug.power();
    if (!power || power.at === powerAt) return row;
    powerAt = power.at;
    const mono = monotonicMs();
    const previous = lastPower;
    lastPower = { w: power.power_w, mono };
    if (!previous || mono - previous.mono > MAX_POWER_GAP_MS || mono <= previous.mono) return row;
    const seconds = (mono - previous.mono) / 1000;
    return {
      ...row,
      power_wh: row.power_wh + (((previous.w + power.power_w) / 2) * seconds) / 3600,
      power_s: row.power_s + seconds,
    };
  }

  /** Takes the newest reports into the open meter; writes it when the counter moved on. */
  function follow(): void {
    const row = load();
    if (!row) return;
    let next = takePower(row);
    const energy = plug.energy();
    let counterMoved = false;
    if (energy && energy.at !== energyAt) {
      energyAt = energy.at;
      const newDay = next.last_at !== null && localDay(energy.at) !== localDay(next.last_at);
      const taken = takeCounter(next, energy.today_kwh, newDay);
      if (taken === next) {
        if (!dipping)
          log.warn("The plug's energy counter fell without a new day; the reading was ignored", {
            record: row.record_id,
          });
        dipping = true;
      } else {
        dipping = false;
        next = { ...taken, last_at: energy.at };
        counterMoved = true;
      }
    }
    meter = next;
    if (!counterMoved) return;
    try {
      save({ ...next, updated_at: now() });
      failing = false;
    } catch (err) {
      if (!failing) log.error('The energy of a print could not be noted', { record: row.record_id, err });
      failing = true;
    }
  }

  function resultOf(row: MeterRow, record: Pick<PrintRecord, 'started_at' | 'sent_at' | 'finished_at'>) {
    const counter = counterWh(row);
    const powerWh = row.power_s > 0 ? round(row.power_wh) : null;
    const duration = secondsBetween(record.started_at ?? record.sent_at, record.finished_at ?? now());
    const covered = duration > 0 && row.power_s >= duration * MIN_POWER_COVERAGE;
    if (counter !== null && plug.energy() !== null)
      return { wh: round(counter), method: 'counter' as const, power_wh: powerWh };
    if (powerWh !== null && covered) return { wh: powerWh, method: 'power' as const, power_wh: powerWh };
    return { wh: null, method: null, power_wh: powerWh };
  }

  function current(recordId: number): PrintEnergyResult | null {
    follow();
    const row = load();
    if (!row || row.record_id !== recordId) return null;
    const record = db.get<Pick<PrintRecord, 'started_at' | 'sent_at' | 'finished_at'>>(
      'SELECT started_at, sent_at, finished_at FROM print_records WHERE id = ?',
      recordId,
    );
    return record ? resultOf(row, record) : null;
  }

  function begin(recordId: number, at: string): void {
    // One print at a time: a meter left from another record is gone with it.
    db.run('DELETE FROM print_energy WHERE record_id <> ?', recordId);
    const energy = plug.energy();
    db.run(
      `INSERT INTO print_energy (record_id, day_start_kwh, last_kwh, last_at, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (record_id) DO NOTHING`,
      recordId,
      energy?.today_kwh ?? null,
      energy?.today_kwh ?? null,
      energy?.at ?? null,
      at,
      at,
    );
    meter = db.get<MeterRow>('SELECT * FROM print_energy WHERE record_id = ?', recordId) ?? null;
    loaded = true;
    energyAt = energy?.at ?? null;
    const power = plug.power();
    powerAt = power?.at ?? null;
    lastPower = power ? { w: power.power_w, mono: monotonicMs() } : null;
  }

  function end(record: PrintRecord): void {
    follow();
    const row = load();
    if (!row || row.record_id !== record.id) return;
    const result = resultOf(row, record);
    db.run(
      `UPDATE print_records SET energy_wh = ?, energy_method = ?, energy_power_wh = ?, price_per_kwh = ?
       WHERE id = ?`,
      result.wh,
      result.method,
      result.power_wh,
      result.wh === null ? null : eurPerKwh,
      record.id,
    );
    db.run('DELETE FROM print_energy WHERE record_id = ?', record.id);
    meter = null;
    lastPower = null;
    log.info('The energy of a print was noted', {
      record: record.id,
      wh: result.wh,
      method: result.method,
      power_wh: result.power_wh,
    });
  }

  return {
    recordBegun(recordId, at) {
      try {
        begin(recordId, at);
      } catch (err) {
        // The print goes on without its energy: never in the way of its record.
        log.error('The energy of a print could not be noted', { record: recordId, err });
      }
    },

    recordEnded(record) {
      try {
        end(record);
      } catch (err) {
        log.error('The energy of a print could not be noted', { record: record.id, err });
      }
    },

    withEnergy(record) {
      if (!record || record.energy_wh !== null || record.finished_at !== null) return record;
      const result = current(record.id);
      if (!result || result.wh === null) return record;
      return {
        ...record,
        energy_wh: result.wh,
        energy_method: result.method,
        energy_power_wh: result.power_wh,
        price_per_kwh: eurPerKwh,
      };
    },

    current,

    start() {
      if (unsubscribe) return;
      unsubscribe = plug.subscribe(() => {
        try {
          follow();
        } catch (err) {
          if (!failing) log.error('The energy of a print could not be noted', { err });
          failing = true;
        }
      });
    },

    stop() {
      unsubscribe?.();
      unsubscribe = null;
    },
  };
}
