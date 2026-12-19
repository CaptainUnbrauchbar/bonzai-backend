// The queue in the database: the SQL for `jobs` and `plate`, and the mapping between rows and records.
// No rules here – they are in machine.ts, and service.ts applies them.

import { z } from 'zod';
import type { Database, SqlValue } from '../../db/database.ts';
import type { JobPrintOptions, TriState } from '../../shared/control.ts';
import type { PlateType } from '../../shared/plate.ts';
import {
  ManualFilamentMappingSchema,
  StoredPreflightResultSchema,
  type ManualFilamentMapping,
  type PrintAmsMapping,
  type StoredPreflightResult,
} from '../../shared/preflight.ts';
import type { ParsedFilament, ParsedObject } from '../../shared/threemf.ts';
import type { FailureReason, HoldReason, JobStatus, PlateState, Preflight, QueueJob } from './machine.ts';

export const PRINT_OUTCOMES = ['good', 'bad'] as const;
/** What a person said about a print when confirming the plate. */
export type PrintOutcome = (typeof PRINT_OUTCOMES)[number];

/** Parsed `.gcode.3mf` metadata stored with a job (AP-20). */
export type JobMetadata = {
  /** Where the extracted thumbnail PNG lies, relative to the data folder. Never leaves the bridge. */
  thumbnailPath: string | null;
  estimatedTimeSeconds: number | null;
  weightGrams: number | null;
  plateType: string | null;
  nozzleDiameter: number | null;
  printerModelId: string | null;
  printerModel: string | null;
  md5: string | null;
  filaments: ParsedFilament[];
  objects: ParsedObject[];
};

export const EMPTY_JOB_METADATA: JobMetadata = {
  thumbnailPath: null,
  estimatedTimeSeconds: null,
  weightGrams: null,
  plateType: null,
  nozzleDiameter: null,
  printerModelId: null,
  printerModel: null,
  md5: null,
  filaments: [],
  objects: [],
};

export type JobRecord = QueueJob &
  JobMetadata & {
    id: number;
    requestId: number | null;
    filename: string;
    /** Where the uploaded file lies, relative to the data folder. Never leaves the bridge. */
    filePath: string;
    plate: number;
    /** Place among the queued jobs, from 1; `null` for a job that is not queued. */
    queuePosition: number | null;
    outcome: PrintOutcome | null;
    requeuedFrom: number | null;
    /**
     * The filament mapping of the job's release pre-flight (phase `release`), as sent in `project_file`; `null`
     * until a pre-flight produced one. The start compares it with the mapping of the phase `start` (AP-24).
     */
    printMapping: PrintAmsMapping | null;
    /**
     * The whole result of the job's last release pre-flight, with the parameters of its blockers and warnings;
     * `null` until one ran (or for a job stored before it was kept).
     */
    preflightResult: StoredPreflightResult | null;
    /**
     * The slots a person chose by hand (to-do `bridge-job-edit-api`): passed as overrides to every pre-flight of the
     * job. Empty: every filament is mapped automatically.
     */
    filamentOverrides: ManualFilamentMapping[];
    /** How the printer prepares the print (`project_file`'s bed levelling, flow calibration, timelapse). */
    printOptions: JobPrintOptions;
    /** Power off after the print: the plug goes off once the job ended `COMPLETED` and the nozzle cooled (AP-44). */
    powerOffAfter: boolean;
    /**
     * The printer's last non-zero `print_error` seen while this job's print ran, paused or failed (to-do
     * `job-print-error-code`); `null` when none. Only a `FAILED` job serves it.
     */
    printError: number | null;
    /** The HMS codes (`XXXX-XXXX-XXXX-XXXX`) that were active when `printError` was last seen; empty without. */
    printErrorHms: string[];
    /** The job's file name on the printer's USB stick, once the file is there; `null` before. Never leaves the bridge. */
    remoteName: string | null;
    createdAt: string;
    updatedAt: string;
    startedAt: string | null;
    finishedAt: string | null;
  };

export type PlateRecord = {
  state: PlateState;
  since: string;
  /** The job whose print is on the plate or was the last one on it; `null` for a print the queue did not start. */
  lastJobId: number | null;
  /** Which plate lies on the bed, as a person set it (B16); `null` until set. Survives restarts. */
  type: PlateType | null;
};

type JobRow = {
  id: number;
  request_id: number | null;
  filename: string;
  file_path: string;
  plate: number;
  status: JobStatus;
  queue_position: number | null;
  on_hold: number;
  preflight: Preflight;
  print_ref: string | null;
  cancel_requested: number;
  failure_reason: FailureReason | null;
  hold_reason: HoldReason | null;
  remote_name: string | null;
  outcome: PrintOutcome | null;
  requeued_from: number | null;
  thumbnail_path: string | null;
  estimated_time_s: number | null;
  weight_grams: number | null;
  plate_type: string | null;
  nozzle_diameter: number | null;
  printer_model_id: string | null;
  printer_model: string | null;
  md5: string | null;
  filaments_json: string | null;
  objects_json: string | null;
  print_mapping_json: string | null;
  preflight_result_json: string | null;
  filament_overrides_json: string | null;
  bed_leveling: TriState;
  flow_cali: TriState;
  timelapse: number;
  power_off_after: number;
  print_error: number | null;
  print_error_hms_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type PlateRow = {
  state: PlateState;
  since: string;
  last_job_id: number | null;
  plate_type: PlateType | null;
};

/** Told when a stored list cannot be read; the record then has an empty list there and stays readable. */
export type CorruptColumn = (
  jobId: number,
  column:
    | 'filaments_json'
    | 'objects_json'
    | 'print_mapping_json'
    | 'preflight_result_json'
    | 'filament_overrides_json'
    | 'print_error_hms_json',
) => void;

function parseJsonArray<T>(raw: string | null, corrupt: () => void): T[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as T[];
  } catch {
    // Reported below.
  }
  corrupt();
  return [];
}

/** A stored mapping that cannot be read counts as none: a start then finds it different and is blocked. */
function parsePrintMapping(raw: string | null, corrupt: () => void): PrintAmsMapping | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as PrintAmsMapping;
  } catch {
    // Reported below.
  }
  corrupt();
  return null;
}

/** A stored pre-flight result that cannot be read (or no longer fits the schema) counts as none. */
function parsePreflightResult(raw: string | null, corrupt: () => void): StoredPreflightResult | null {
  if (raw === null) return null;
  try {
    const parsed = StoredPreflightResultSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Reported below.
  }
  corrupt();
  return null;
}

/**
 * Stored hand-chosen slots that cannot be read count as none (every filament automatic): the pre-flight then maps
 * by itself, and a released job whose mapping changes by that goes back on hold.
 */
function parseOverrides(raw: string | null, corrupt: () => void): ManualFilamentMapping[] {
  if (raw === null) return [];
  try {
    const parsed = ManualFilamentMappingSchema.array().safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Reported below.
  }
  corrupt();
  return [];
}

/** The stored HMS codes of a failure; a list that cannot be read counts as none. */
function parseHmsCodes(raw: string | null, corrupt: () => void): string[] {
  if (raw === null) return [];
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Reported below.
  }
  corrupt();
  return [];
}

function toRecord(row: JobRow, corrupt?: CorruptColumn): JobRecord {
  return {
    id: row.id,
    requestId: row.request_id,
    filename: row.filename,
    filePath: row.file_path,
    plate: row.plate,
    status: row.status,
    queuePosition: row.queue_position,
    onHold: row.on_hold === 1,
    preflight: row.preflight,
    printRef: row.print_ref,
    cancelRequested: row.cancel_requested === 1,
    failureReason: row.failure_reason,
    holdReason: row.hold_reason,
    remoteName: row.remote_name,
    outcome: row.outcome,
    requeuedFrom: row.requeued_from,
    thumbnailPath: row.thumbnail_path,
    estimatedTimeSeconds: row.estimated_time_s,
    weightGrams: row.weight_grams,
    plateType: row.plate_type,
    nozzleDiameter: row.nozzle_diameter,
    printerModelId: row.printer_model_id,
    printerModel: row.printer_model,
    md5: row.md5,
    filaments: parseJsonArray<ParsedFilament>(row.filaments_json, () => corrupt?.(row.id, 'filaments_json')),
    objects: parseJsonArray<ParsedObject>(row.objects_json, () => corrupt?.(row.id, 'objects_json')),
    printMapping: parsePrintMapping(row.print_mapping_json, () => corrupt?.(row.id, 'print_mapping_json')),
    preflightResult: parsePreflightResult(row.preflight_result_json, () =>
      corrupt?.(row.id, 'preflight_result_json'),
    ),
    filamentOverrides: parseOverrides(row.filament_overrides_json, () =>
      corrupt?.(row.id, 'filament_overrides_json'),
    ),
    printOptions: {
      bed_leveling: row.bed_leveling,
      flow_cali: row.flow_cali,
      timelapse: row.timelapse === 1,
    },
    powerOffAfter: row.power_off_after === 1,
    printError: row.print_error,
    printErrorHms: parseHmsCodes(row.print_error_hms_json, () => corrupt?.(row.id, 'print_error_hms_json')),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

const ACTIVE = "('UPLOADING', 'STARTING', 'PRINTING', 'PAUSED')";
const ENDED = "('COMPLETED', 'FAILED', 'CANCELLED')";

export type NewJobFields = Pick<
  JobRecord,
  'filename' | 'filePath' | 'plate' | 'requestId' | 'requeuedFrom'
> & {
  metadata?: Partial<JobMetadata>;
};

/** Adds a job at the end of the queue: queued, on hold, pre-flight pending. */
export function insertJob(db: Database, fields: NewJobFields, now: string): JobRecord {
  const meta: JobMetadata = { ...EMPTY_JOB_METADATA, ...fields.metadata };
  const { lastInsertRowid } = db.run(
    `INSERT INTO jobs (request_id, filename, file_path, plate, status, queue_position, requeued_from,
                       thumbnail_path, estimated_time_s, weight_grams, plate_type, nozzle_diameter,
                       printer_model_id, printer_model, md5, filaments_json, objects_json,
                       created_at, updated_at)
     VALUES (?, ?, ?, ?, 'QUEUED', (SELECT COALESCE(MAX(queue_position), 0) + 1 FROM jobs), ?,
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    fields.requestId,
    fields.filename,
    fields.filePath,
    fields.plate,
    fields.requeuedFrom,
    meta.thumbnailPath,
    meta.estimatedTimeSeconds,
    meta.weightGrams,
    meta.plateType,
    meta.nozzleDiameter,
    meta.printerModelId,
    meta.printerModel,
    meta.md5,
    meta.filaments.length > 0 ? JSON.stringify(meta.filaments) : null,
    meta.objects.length > 0 ? JSON.stringify(meta.objects) : null,
    now,
    now,
  );
  return findJob(db, lastInsertRowid) as JobRecord;
}

export function findJob(db: Database, id: number, corrupt?: CorruptColumn): JobRecord | undefined {
  const row = db.get<JobRow>('SELECT * FROM jobs WHERE id = ?', id);
  return row && toRecord(row, corrupt);
}

/** The job that is being uploaded, started or printed. The schema allows at most one. */
export function findActiveJob(db: Database, corrupt?: CorruptColumn): JobRecord | undefined {
  const row = db.get<JobRow>(`SELECT * FROM jobs WHERE status IN ${ACTIVE}`);
  return row && toRecord(row, corrupt);
}

/** The place after the last one in the queue. */
export function nextQueuePosition(db: Database): number {
  return db.get<{ next: number }>('SELECT COALESCE(MAX(queue_position), 0) + 1 AS next FROM jobs')?.next ?? 1;
}

/** The waiting jobs in the order of the queue. */
export function listQueuedJobs(db: Database, corrupt?: CorruptColumn): JobRecord[] {
  return db
    .all<JobRow>("SELECT * FROM jobs WHERE status = 'QUEUED' ORDER BY queue_position")
    .map((row) => toRecord(row, corrupt));
}

/**
 * The jobs that have not ended: the active one, then the queue in its order. No ended row is read (there are
 * thousands in time): the partial index `jobs_open` holds exactly these. The same order as the front of `listJobs`.
 */
export function listOpenJobs(db: Database, corrupt?: CorruptColumn): JobRecord[] {
  return db
    .all<JobRow>(
      `SELECT * FROM jobs WHERE status NOT IN ${ENDED}
       ORDER BY CASE WHEN status IN ${ACTIVE} THEN 0 ELSE 1 END, queue_position`,
    )
    .map((row) => toRecord(row, corrupt));
}

/**
 * All jobs: the active one, then the queue in its order, then the ended ones, the latest first. With `endedLimit`
 * only that many of the ended ones, the latest – and always the job whose print is on the plate (`last_job_id`),
 * which a clock set back could otherwise rank among the old ones.
 */
export function listJobs(db: Database, corrupt?: CorruptColumn, endedLimit?: number): JobRecord[] {
  if (endedLimit === undefined) {
    return db
      .all<JobRow>(
        `SELECT * FROM jobs
         ORDER BY CASE WHEN status IN ${ACTIVE} THEN 0 WHEN status = 'QUEUED' THEN 1 ELSE 2 END,
                  queue_position, finished_at DESC, id DESC`,
      )
      .map((row) => toRecord(row, corrupt));
  }
  // The partial index `jobs_ended_latest` serves the inner query: the latest ended ones without a sort of them all.
  const ended = db
    .all<JobRow>(
      `SELECT * FROM jobs
       WHERE status IN ${ENDED}
         AND (id IN (SELECT id FROM jobs WHERE status IN ${ENDED} ORDER BY finished_at DESC, id DESC LIMIT ?)
              OR id = (SELECT last_job_id FROM plate WHERE id = 1))
       ORDER BY finished_at DESC, id DESC`,
      endedLimit,
    )
    .map((row) => toRecord(row, corrupt));
  return [...listOpenJobs(db, corrupt), ...ended];
}

/** How many jobs have ended. */
export function countEndedJobs(db: Database): number {
  return db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE status IN ${ENDED}`)?.n ?? 0;
}

/** Writes the fields the queue changes. The row keeps everything else. */
export function saveJob(db: Database, job: JobRecord, now: string): JobRecord {
  db.run(
    `UPDATE jobs
     SET status = ?, queue_position = ?, on_hold = ?, preflight = ?, print_ref = ?, cancel_requested = ?,
         failure_reason = ?, outcome = ?, started_at = ?, finished_at = ?, updated_at = ?, print_mapping_json = ?,
         preflight_result_json = ?, hold_reason = ?, remote_name = ?, request_id = ?, filament_overrides_json = ?,
         bed_leveling = ?, flow_cali = ?, timelapse = ?, power_off_after = ?, print_error = ?,
         print_error_hms_json = ?
     WHERE id = ?`,
    job.status,
    job.queuePosition,
    job.onHold ? 1 : 0,
    job.preflight,
    job.printRef,
    job.cancelRequested ? 1 : 0,
    job.failureReason,
    job.outcome,
    job.startedAt,
    job.finishedAt,
    now,
    job.printMapping === null ? null : JSON.stringify(job.printMapping),
    job.preflightResult === null ? null : JSON.stringify(job.preflightResult),
    job.holdReason,
    job.remoteName,
    job.requestId,
    job.filamentOverrides.length > 0 ? JSON.stringify(job.filamentOverrides) : null,
    job.printOptions.bed_leveling,
    job.printOptions.flow_cali,
    job.printOptions.timelapse ? 1 : 0,
    job.powerOffAfter ? 1 : 0,
    job.printError,
    job.printErrorHms.length > 0 ? JSON.stringify(job.printErrorHms) : null,
    job.id,
  );
  return findJob(db, job.id) as JobRecord;
}

export function deleteJob(db: Database, id: number): void {
  db.run('DELETE FROM jobs WHERE id = ?', id);
}

/**
 * Gives the queued jobs the places 1, 2, 3 … in the order of `ids`. Two steps, because the places are unique:
 * first out of the way, then into place.
 */
export function setQueueOrder(db: Database, ids: readonly number[]): void {
  const params: SqlValue[] = [...ids];
  if (ids.length === 0) return;
  const marks = ids.map(() => '?').join(', ');
  db.run(`UPDATE jobs SET queue_position = queue_position + 1000000 WHERE id IN (${marks})`, ...params);
  ids.forEach((id, index) => db.run('UPDATE jobs SET queue_position = ? WHERE id = ?', index + 1, id));
}

export function readPlate(db: Database): PlateRecord {
  const row = db.get<PlateRow>('SELECT state, since, last_job_id, plate_type FROM plate WHERE id = 1');
  if (!row) throw new Error('The plate row is missing: the database was not migrated');
  return { state: row.state, since: row.since, lastJobId: row.last_job_id, type: row.plate_type };
}

export function savePlate(db: Database, plate: PlateRecord): void {
  db.run(
    'UPDATE plate SET state = ?, since = ?, last_job_id = ?, plate_type = ? WHERE id = 1',
    plate.state,
    plate.since,
    plate.lastJobId,
    plate.type,
  );
}
