// Maps internal queue records to public snake_case API shapes (never exposing internal file paths).

import type { Job, PlateStatus, QueueDecision } from '../../shared/queue.ts';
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

export function serializeJob(job: JobRecord): Job {
  return {
    id: job.id,
    request_id: job.requestId,
    filename: job.filename,
    plate: job.plate,
    status: job.status,
    queue_position: job.queuePosition,
    on_hold: job.onHold,
    preflight: job.preflight,
    cancel_requested: job.cancelRequested,
    failure_reason: job.failureReason,
    outcome: job.outcome,
    requeued_from: job.requeuedFrom,
    has_thumbnail: job.thumbnailPath !== null,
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
