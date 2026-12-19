// Maps internal queue records to public snake_case API shapes (never exposing internal file paths). Texts for
// people (the pre-flight's blockers and warnings) are built here, in the language of the request.

import type { Language } from '../../shared/i18n/core.ts';
import type { ApiMessages } from '../../shared/i18n/api/index.ts';
import {
  isStartWarning,
  type JobPreflightResult,
  type StoredPreflightResult,
} from '../../shared/preflight.ts';
import { printErrorHex } from '../../shared/printer.ts';
import type { Job, JobPrintError, PlateStatus, QueueDecision } from '../../shared/queue.ts';
import type { HmsCatalogue } from '../hms/catalogue.ts';
import { formatPreflightBlocker, formatPreflightWarning } from '../preflight/check.ts';
import { preflightFingerprint, type FingerprintSource } from '../preflight/fingerprint.ts';
import { formatStartWarning } from '../printer/kprofile.ts';
import type { Decision } from './machine.ts';
import type { JobRecord, PlateRecord } from './store.ts';

export function serializePlate(plate: PlateRecord): PlateStatus {
  return {
    state: plate.state,
    since: plate.since,
    type: plate.type,
    last_job_id: plate.lastJobId,
  };
}

export function serializeDecision(decision: Decision<number>): QueueDecision {
  return decision.action === 'start'
    ? { action: 'start', job_id: decision.jobId }
    : { action: 'wait', reason: decision.reason };
}

/**
 * What a job's `preflight_fingerprint` stands for: its last pre-flight result and the print options a release would
 * start with. `null` for a job without a result.
 */
export function jobFingerprintSource(job: JobRecord): FingerprintSource | null {
  return job.preflightResult && { ...job.preflightResult, print_options: job.printOptions };
}

export function serializePreflightResult(result: StoredPreflightResult, m: ApiMessages): JobPreflightResult {
  return {
    phase: result.phase,
    status: result.status,
    checked_at: result.checked_at,
    blockers: result.blockers.map((blocker) => ({ ...blocker, message: formatPreflightBlocker(blocker, m) })),
    warnings: result.warnings.map((warning) => ({
      ...warning,
      message: isStartWarning(warning) ? formatStartWarning(warning, m) : formatPreflightWarning(warning, m),
    })),
    print_mapping: result.print_mapping,
    // The spool's tag id stays inside the bridge (`CheckedFilamentEntrySchema`).
    ...(result.filaments
      ? { filaments: result.filaments.map(({ target_tray_uuid: _id, ...entry }) => entry) }
      : {}),
  };
}

/** What the HMS catalogue says of the codes of a failed job, in the reader's language; the texts of the codes only. */
export type PrintErrorTexts = {
  catalogue: Pick<HmsCatalogue, 'hms' | 'printError'>;
  language: Language;
};

/**
 * The printer's reason a job failed, for the API: only a `FAILED` job has one. Without `texts` (a job that cannot
 * have one, such as the queued job of a release conflict) the messages are `null`.
 */
export function serializePrintError(job: JobRecord, texts?: PrintErrorTexts): JobPrintError | null {
  if (job.status !== 'FAILED' || job.printError === null) return null;
  return {
    code: job.printError,
    hex: printErrorHex(job.printError),
    message: texts?.catalogue.printError(job.printError, texts.language) ?? null,
    hms: job.printErrorHms.map((code) => ({
      code,
      message: texts?.catalogue.hms(code, texts.language) ?? null,
    })),
  };
}

/**
 * A job for the API; `m` is the catalog of the request's language, `hasFile` whether the job's file is still stored
 * (the retention of the files of ended jobs removes old ones).
 */
export function serializeJob(
  job: JobRecord,
  m: ApiMessages,
  hasFile: boolean,
  printErrorTexts?: PrintErrorTexts,
): Job {
  return {
    id: job.id,
    request_id: job.requestId,
    filename: job.filename,
    plate: job.plate,
    status: job.status,
    queue_position: job.queuePosition,
    on_hold: job.onHold,
    preflight: job.preflight,
    preflight_result: job.preflightResult && serializePreflightResult(job.preflightResult, m),
    preflight_fingerprint: preflightFingerprint(jobFingerprintSource(job)),
    filament_overrides: job.filamentOverrides,
    print_options: job.printOptions,
    power_off_after: job.powerOffAfter,
    hold_reason: job.holdReason,
    cancel_requested: job.cancelRequested,
    failure_reason: job.failureReason,
    print_error: serializePrintError(job, printErrorTexts),
    outcome: job.outcome,
    requeued_from: job.requeuedFrom,
    has_thumbnail: job.thumbnailPath !== null,
    has_file: hasFile,
    estimated_time_s: job.estimatedTimeSeconds,
    weight_grams: job.weightGrams,
    plate_type: job.plateType,
    nozzle_diameter: job.nozzleDiameter,
    printer_model_id: job.printerModelId,
    printer_model: job.printerModel,
    md5: job.md5,
    filaments: job.filaments,
    objects: job.objects,
    created_at: job.createdAt,
    updated_at: job.updatedAt,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
  };
}
