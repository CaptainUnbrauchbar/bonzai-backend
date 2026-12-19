// Job intake and deletion with local file cleanup (no Hono imports).
// Shared by the admin upload endpoint (AP-22) and the OrcaSlicer upload endpoint (AP-25).

import { validationError } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import type { PreflightResult } from '../../shared/preflight.ts';
import type { PrinterSnapshot } from '../../shared/printer.ts';
import { preflightPrinterFromSnapshot, runPreflight } from '../preflight/index.ts';
import type { SpoolIds, SpoolRemainingInfo } from '../preflight/mapping.ts';
import type { PrinterService } from '../printer/snapshot.ts';
import { extractThreeMfThumbnail, parseThreeMf } from '../threemf/index.ts';
import type { JobFileStore, SavedUpload } from './files.ts';
import { forecastRunout } from './runout.ts';
import type { PreflightCheck, QueueService, RunoutForecaster } from './service.ts';
import type { JobRecord } from './store.ts';

export type QueueSavedInput = {
  queue: QueueService;
  files: JobFileStore;
  saved: SavedUpload;
  /** Optional 1-based plate index; required when the file contains more than one sliced plate. */
  plate?: number;
  /** Optional request id in `bruno-workshop`. */
  requestId?: number | null;
};

export type QueueUploadInput = Omit<QueueSavedInput, 'saved'> & {
  stream: ReadableStream<Uint8Array>;
  filename: string;
};

/**
 * Parses an already-saved `.gcode.3mf` file (AP-20), extracts the chosen plate's thumbnail and adds a new job
 * to the queue (always `QUEUED`, on hold, pre-flight `pending`). Cleans up written files on any error.
 */
export async function queueSavedThreeMf({
  queue,
  files,
  saved,
  plate,
  requestId = null,
}: QueueSavedInput): Promise<JobRecord> {
  let thumbnailPath: string | null = null;
  try {
    const parsed = await parseThreeMf(saved.fullPath);
    const available = parsed.plates.map((p) => p.index);
    const chosen =
      plate !== undefined
        ? parsed.plates.find((p) => p.index === plate)
        : parsed.plates.length === 1
          ? parsed.plates[0]
          : undefined;

    if (!chosen) {
      if (plate === undefined) {
        throw validationError((m) => m.queue.plateRequired(available.join(', ')));
      }
      throw validationError((m) => m.queue.plateNotInFile(plate, available.join(', ')));
    }

    if (chosen.has_thumbnail) {
      const png = await extractThreeMfThumbnail(saved.fullPath, chosen.index);
      if (png) thumbnailPath = files.saveThumbnail(png);
    }

    return queue.add({
      filename: saved.filename,
      filePath: saved.filePath,
      plate: chosen.index,
      requestId,
      metadata: {
        thumbnailPath,
        estimatedTimeSeconds: chosen.prediction_seconds,
        weightGrams: chosen.weight_grams,
        plateType: chosen.plate_type,
        nozzleDiameter: chosen.nozzle_diameter ?? parsed.nozzle_diameter,
        printerModelId: chosen.printer_model_id ?? parsed.printer_model_id,
        printerModel: parsed.printer_model,
        md5: chosen.md5,
        filaments: chosen.filaments,
        objects: chosen.objects,
      },
    });
  } catch (err) {
    files.removeFile(saved.filePath);
    if (thumbnailPath) files.removeFile(thumbnailPath);
    throw err;
  }
}

/**
 * Streams a `.gcode.3mf` upload to disk, parses it (AP-20), extracts the chosen plate's thumbnail and adds a new
 * job to the queue (always `QUEUED`, on hold, pre-flight `pending`). Cleans up written files on any error.
 */
export async function queueUploadedThreeMf({
  queue,
  files,
  stream,
  filename,
  plate,
  requestId = null,
}: QueueUploadInput): Promise<JobRecord> {
  const saved = await files.saveUpload(stream, filename);
  return queueSavedThreeMf({ queue, files, saved, plate, requestId });
}

/**
 * Evaluates job-scope pre-flight (`phase: 'release'`) for a queued job against a live printer snapshot, the tag
 * ids of the spools in the slots (part of what a release applies to, `preflight_fingerprint`) and what is left on
 * them (the low-filament warning; none without).
 */
export function evaluateJobReleasePreflight(
  job: JobRecord,
  snapshot: PrinterSnapshot,
  spoolIds: SpoolIds,
  spools: readonly SpoolRemainingInfo[] = [],
): PreflightResult {
  return runPreflight(
    {
      file: {
        printer_model_id: job.printerModelId,
        printer_model: job.printerModel,
        nozzle_diameter: job.nozzleDiameter,
        plate_type: job.plateType,
        filaments: job.filaments,
      },
      printer: { ...preflightPrinterFromSnapshot(snapshot), spool_ids: spoolIds },
      // The slots a person chose by hand: every pre-flight of the job maps those filaments there.
      overrides: job.filamentOverrides,
      spools,
    },
    { phase: 'release' },
  );
}

/** What the release pre-flight reads of the printer: the snapshot, the spools' tag ids and what is left on them. */
export type ReleasePrinter = Pick<PrinterService, 'snapshot' | 'spoolIds' | 'spools'>;

/**
 * The release pre-flight against the printer as it is at the moment of the check (the snapshot is asked inside the
 * queue's transaction, so the plate type it reads is the one stored then). Every release pre-flight goes through
 * here – a person's release and re-check, the slicer upload, the automatic re-check – so each reads the spools' tag
 * ids and weights the same way and a job's value does not change by who checked it.
 */
export function releasePreflightCheck(printer: ReleasePrinter): PreflightCheck {
  return (job) => evaluateJobReleasePreflight(job, printer.snapshot(), printer.spoolIds(), printer.spools());
}

/**
 * The run-out forecast of a release (`forecastRunout`) against the printer as it is at the moment of the release:
 * the AMS (a Bambu spool's own estimate), the active print's progress and what the copy says is left in the slots –
 * the same weights as the release pre-flight's `low_filament`.
 */
export function releaseRunoutForecast(printer: ReleasePrinter): RunoutForecaster {
  return (job, open) => {
    const snapshot = printer.snapshot();
    return forecastRunout({
      job,
      open,
      ams: snapshot.ams,
      spools: printer.spools(),
      progressPercent: snapshot.job?.progress_percent ?? null,
    });
  };
}

export type SlicerUploadInput = {
  queue: QueueService;
  files: JobFileStore;
  /** The live printer, asked when the pre-flight runs. */
  printer: ReleasePrinter;
  saved: SavedUpload;
  plate?: number;
  printRequested: boolean;
  selectRequested: boolean;
  log: Logger;
};

/**
 * Intake for OrcaSlicer uploads (AP-25): parses the file, adds the job on hold, runs `phase: 'release'`
 * pre-flight against the live printer snapshot and stores the result (`passed` or `blocked`).
 *
 * Invariant #5: a slicer upload NEVER releases or starts a job by itself, even when `print=true` and
 * pre-flight passes and the plate is clear.
 */
export async function queueSlicerUpload({
  queue,
  files,
  printer,
  saved,
  plate,
  printRequested,
  selectRequested,
  log,
}: SlicerUploadInput): Promise<{ job: JobRecord }> {
  const added = await queueSavedThreeMf({ queue, files, saved, plate, requestId: null });
  // `checkPreflight` records `passed` or `blocked` while keeping `onHold: true` (machine.ts invariant), the
  // mapping of this release pre-flight, which the start compares with its own (AP-24), and the whole result.
  // The job exists once it was added: when its pre-flight fails, the answer is the job with its pre-flight
  // `pending` (the re-check runs it later, or a person does), not an error that makes the slicer send it again.
  let job: JobRecord;
  try {
    job = queue.checkPreflight(added.id, releasePreflightCheck(printer));
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    log.warn('The pre-flight of a slicer upload failed; the job stays on hold with its pre-flight pending', {
      job_id: added.id,
      err_code: typeof code === 'string' ? code : 'UNKNOWN',
    });
    job = added;
  }

  log.info(
    printRequested
      ? 'Queued slicer upload on hold; print=true ignored until a person releases it'
      : 'Queued slicer upload on hold',
    {
      job_id: job.id,
      plate: job.plate,
      preflight: job.preflight,
      print_requested: printRequested,
      select_requested: selectRequested,
    },
  );

  return { job };
}

/**
 * Deletes a queued or ended job and removes its stored `.gcode.3mf` and thumbnail if no remaining job
 * (for example a requeued copy) still references them.
 */
export function deleteJobWithFiles(queue: QueueService, files: JobFileStore, id: number): void {
  const job = queue.job(id);
  queue.remove(id);
  const remaining = queue.jobs();
  if (!remaining.some((other) => other.filePath === job.filePath)) {
    files.removeFile(job.filePath);
  }
  if (job.thumbnailPath && !remaining.some((other) => other.thumbnailPath === job.thumbnailPath)) {
    files.removeFile(job.thumbnailPath);
  }
}
