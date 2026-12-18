// The print records in the database: the SQL for `print_records` (migration 0008) and the mapping between rows and
// records. No rules here – service.ts decides when a record begins, follows and ends.

import type { Database, SqlValue } from '../../db/database.ts';
import {
  RecordUsageSchema,
  type EnergyMethod,
  type PrintRecord,
  type PrintResult,
  type RecordFilament,
  type RecordUsage,
} from '../../shared/history.ts';
import type { FailureReason } from '../queue/machine.ts';
import type { PrintOutcome } from '../queue/store.ts';

export type RecordRow = {
  id: number;
  job_id: number | null;
  request_id: number | null;
  file_name: string | null;
  plate: number | null;
  print_ref: string | null;
  sent_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  result: PrintResult | null;
  failure_reason: FailureReason | null;
  start_timed_out_at: string | null;
  outcome: PrintOutcome | null;
  outcome_at: string | null;
  progress_percent: number | null;
  layer_current: number | null;
  layer_total: number | null;
  estimated_time_s: number | null;
  weight_grams: number | null;
  filaments_json: string | null;
  energy_wh: number | null;
  price_per_kwh: number | null;
  energy_method: EnergyMethod | null;
  energy_power_wh: number | null;
  usage_json: string | null;
  created_at: string;
  updated_at: string;
};

/** The fields a new record is written with; the rest starts empty. */
export type NewRecord = Pick<
  RecordRow,
  | 'job_id'
  | 'request_id'
  | 'file_name'
  | 'plate'
  | 'print_ref'
  | 'sent_at'
  | 'started_at'
  | 'finished_at'
  | 'result'
  | 'failure_reason'
  | 'estimated_time_s'
  | 'weight_grams'
> & { filaments: RecordFilament[] };

/** The fields a change may set; the others stay. */
export type RecordChange = Partial<
  Pick<
    RecordRow,
    | 'print_ref'
    | 'sent_at'
    | 'started_at'
    | 'finished_at'
    | 'result'
    | 'failure_reason'
    | 'start_timed_out_at'
    | 'outcome'
    | 'outcome_at'
    | 'progress_percent'
    | 'layer_current'
    | 'layer_total'
  >
>;

const CHANGEABLE: readonly (keyof RecordChange)[] = [
  'print_ref',
  'sent_at',
  'started_at',
  'finished_at',
  'result',
  'failure_reason',
  'start_timed_out_at',
  'outcome',
  'outcome_at',
  'progress_percent',
  'layer_current',
  'layer_total',
];

function secondsBetween(from: string | null, to: string | null): number | null {
  if (from === null || to === null) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : null;
}

/** Stored usage that cannot be read counts as none: the record stays readable. */
function usageOf(raw: string | null): RecordUsage | null {
  if (raw === null) return null;
  try {
    const parsed = RecordUsageSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A stored list that cannot be read counts as empty: the record stays readable. */
function filamentsOf(raw: string | null): RecordFilament[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RecordFilament[]) : [];
  } catch {
    return [];
  }
}

export function recordOf(row: RecordRow): PrintRecord {
  return {
    id: row.id,
    source: row.job_id === null ? 'printer' : 'queue',
    job_id: row.job_id,
    request_id: row.request_id,
    file_name: row.file_name,
    plate: row.plate,
    sent_at: row.sent_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    duration_s: secondsBetween(row.started_at, row.finished_at),
    result: row.result,
    failure_reason: row.failure_reason,
    start_timed_out_at: row.start_timed_out_at,
    outcome: row.outcome,
    outcome_at: row.outcome_at,
    progress_percent: row.progress_percent,
    layer_current: row.layer_current,
    layer_total: row.layer_total,
    estimated_time_s: row.estimated_time_s,
    weight_grams: row.weight_grams,
    filaments: filamentsOf(row.filaments_json),
    energy_wh: row.energy_wh,
    energy_method: row.energy_method,
    energy_power_wh: row.energy_power_wh,
    price_per_kwh: row.price_per_kwh,
    usage: usageOf(row.usage_json),
  };
}

export type RecordStore = ReturnType<typeof createRecordStore>;

export function createRecordStore(db: Database) {
  return {
    byJob(jobId: number): RecordRow | null {
      return db.get<RecordRow>('SELECT * FROM print_records WHERE job_id = ?', jobId) ?? null;
    },

    byId(id: number): RecordRow | null {
      return db.get<RecordRow>('SELECT * FROM print_records WHERE id = ?', id) ?? null;
    },

    /** Keeps what the print took (AP-34); `usage_json` is written by this alone. */
    setUsage(id: number, usage: RecordUsage, at: string): void {
      db.run(
        'UPDATE print_records SET usage_json = ?, updated_at = ? WHERE id = ?',
        JSON.stringify(usage),
        at,
        id,
      );
    },

    /** The record that holds the booking with this id, if one does. */
    byBooking(bookingId: string): RecordRow | null {
      return (
        db.get<RecordRow>(
          `SELECT print_records.* FROM print_records, json_each(print_records.usage_json, '$.bookings') AS booking
           WHERE print_records.usage_json IS NOT NULL AND json_extract(booking.value, '$.id') = ?
           LIMIT 1`,
          bookingId,
        ) ?? null
      );
    },

    /**
     * The latest record of a job whose start the queue gave up on (`start_timeout`) before the printer showed its
     * print named `printRef`.
     */
    timedOutStart(printRef: string): RecordRow | null {
      return (
        db.get<RecordRow>(
          `SELECT * FROM print_records
           WHERE job_id IS NOT NULL AND print_ref = ? AND failure_reason = 'start_timeout' AND started_at IS NULL
           ORDER BY id DESC LIMIT 1`,
          printRef,
        ) ?? null
      );
    },

    /** The record of the print that runs, if one does (at most one, by the schema). */
    open(): RecordRow | null {
      return db.get<RecordRow>('SELECT * FROM print_records WHERE finished_at IS NULL') ?? null;
    },

    insert(record: NewRecord, now: string): RecordRow {
      const { lastInsertRowid } = db.run(
        `INSERT INTO print_records (job_id, request_id, file_name, plate, print_ref, sent_at, started_at,
                                    finished_at, result, failure_reason, estimated_time_s, weight_grams,
                                    filaments_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.job_id,
        record.request_id,
        record.file_name,
        record.plate,
        record.print_ref,
        record.sent_at,
        record.started_at,
        record.finished_at,
        record.result,
        record.failure_reason,
        record.estimated_time_s,
        record.weight_grams,
        record.filaments.length > 0 ? JSON.stringify(record.filaments) : null,
        now,
        now,
      );
      return db.get<RecordRow>('SELECT * FROM print_records WHERE id = ?', lastInsertRowid) as RecordRow;
    },

    update(id: number, change: RecordChange, now: string): void {
      const columns = CHANGEABLE.filter((column) => change[column] !== undefined);
      if (columns.length === 0) return;
      const params: SqlValue[] = columns.map((column) => change[column] ?? null);
      db.run(
        `UPDATE print_records SET ${columns.map((column) => `${column} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
        ...params,
        now,
        id,
      );
    },

    /** Newest first; `before`: only records with a smaller id. */
    page(limit: number, before?: number): RecordRow[] {
      return before === undefined
        ? db.all<RecordRow>('SELECT * FROM print_records ORDER BY id DESC LIMIT ?', limit)
        : db.all<RecordRow>(
            'SELECT * FROM print_records WHERE id < ? ORDER BY id DESC LIMIT ?',
            before,
            limit,
          );
    },
  };
}
