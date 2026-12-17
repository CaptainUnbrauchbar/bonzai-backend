// Job intake and deletion with local file cleanup (no Hono imports).
// Shared by the admin upload endpoint (AP-22) and the OrcaSlicer upload endpoint (AP-25).

import { validationError } from '../../lib/errors.ts';
import { extractThreeMfThumbnail, parseThreeMf } from '../threemf/index.ts';
import type { JobFileStore } from './files.ts';
import type { QueueService } from './service.ts';
import type { JobRecord } from './store.ts';

export type QueueUploadInput = {
  queue: QueueService;
  files: JobFileStore;
  stream: ReadableStream<Uint8Array>;
  filename: string;
  /** Optional 1-based plate index; required when the file contains more than one sliced plate. */
  plate?: number;
  /** Optional request id in `printing-queue-app`. */
  requestId?: number | null;
};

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
