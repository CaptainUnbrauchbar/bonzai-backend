// Machine queue and job routes (AP-22):
//   GET    /api/queue                overview: plate, decision, jobs (admin, panel)
//   GET    /api/jobs                 list jobs (admin, panel)
//   POST   /api/jobs                 upload .gcode.3mf and queue a job (admin only – panel never uploads)
//   GET    /api/jobs/{id}            get one job (admin, panel)
//   GET    /api/jobs/{id}/thumbnail  plate thumbnail PNG (admin, panel)
//   POST   /api/jobs/{id}/preflight  run the release pre-flight of a queued job again (admin, panel)
//   POST   /api/jobs/{id}/release    run the release pre-flight again; release the job if it passed (admin, panel)
//   POST   /api/jobs/{id}/hold       put a queued job on hold (admin, panel)
//   PATCH  /api/jobs/{id}            change the slots chosen by hand or the print options of a job on hold (admin, panel)
//   PUT    /api/jobs/{id}/request    link a job on hold to a print request of the app, or remove the link (admin)
//   PUT    /api/jobs/{id}/power-off-after  power off after the print, until the job ends (admin, panel)
//   POST   /api/jobs/{id}/move       move a queued job in the queue (admin, panel)
//   POST   /api/jobs/{id}/cancel     cancel the active job (admin, panel)
//   POST   /api/jobs/{id}/requeue    queue an ended job again as a new job on hold (admin, panel)
//   DELETE /api/jobs/{id}            delete a queued or ended job (admin, panel)
//
// The touch panel runs the queue at the printer (owner, 2026-12-18): it may release, hold, move, queue again and
// delete jobs, but never upload a file. Releasing never touches the plate: a released job starts only once the
// plate is confirmed clear (docs/QUEUE.md).

import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { allow } from '../lib/auth.ts';
import { drainingBodyLimit, UPLOAD_DRAIN_BYTES, UPLOAD_DRAIN_MS } from '../lib/body-limit.ts';
import { AppError, notFound, payloadTooLarge, validationError } from '../lib/errors.ts';
import { requestLanguage, requestMessages } from '../lib/language.ts';
import { createRouter, errorResponses, jsonBody, jsonContent, zodToAppError } from '../lib/openapi.ts';
import type { HmsCatalogue } from '../services/hms/catalogue.ts';
import type { PrinterService } from '../services/printer/snapshot.ts';
import type { JobFileStore } from '../services/queue/files.ts';
import {
  deleteJobWithFiles,
  queueUploadedThreeMf,
  releasePreflightCheck,
  releaseRunoutForecast,
} from '../services/queue/intake.ts';
import { serializeDecision, serializeJob, serializePlate } from '../services/queue/serialize.ts';
import type { JobEdit, QueueService } from '../services/queue/service.ts';
import type { JobRecord } from '../services/queue/store.ts';
import { hasStoredFile } from '../services/retention/service.ts';
import type { Language } from '../shared/i18n/core.ts';
import {
  DEFAULT_ENDED_JOBS,
  EditJobRequestSchema,
  JobListQuerySchema,
  JobPowerOffAfterRequestSchema,
  LinkJobRequestRequestSchema,
  JobListSchema,
  JobSchema,
  MoveJobRequestSchema,
  QueueOverviewSchema,
  ReleaseConflictSchema,
  ReleaseJobRequestSchema,
} from '../shared/queue.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';

export type JobRouteDeps = {
  queue: QueueService;
  files: JobFileStore;
  /** The live printer snapshot, against which the release pre-flight runs. */
  printer: PrinterService;
  /** The language of texts in a job when the request names none. */
  defaultLanguage: Language;
  /** The HMS texts of a failed job's printer codes; without it their messages are `null`. */
  hms?: Pick<HmsCatalogue, 'hms' | 'printError'>;
  /** The cancel as the queue runner does it (it stops the printer); `queue.cancel` unless given. */
  cancel?: (id: number) => Promise<JobRecord>;
};

/** Who may read the queue (`GET /api/queue`); the live feed's `queue` messages go to the same kinds. */
export const QUEUE_ROLES = ['admin', 'panel'] as const;

const JobIdParams = z.object({
  id: z.coerce.number().int().min(1).meta({ description: 'Job id' }),
});

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

/** Room in an upload's body for the multipart boundaries, part headers and the small fields beside the file. */
const MULTIPART_ALLOWANCE_BYTES = 64 * 1024;

/**
 * How many ended jobs a list holds: the validated `?ended=`, or the default when it is missing or empty (zod reads
 * an empty value as 0).
 */
function endedOrDefault(raw: string | undefined, valid: number | undefined): number {
  if (raw === undefined || raw.trim() === '' || valid === undefined) return DEFAULT_ENDED_JOBS;
  return valid;
}

function parseOptionalPositiveInt(value: string | File | null, field: string): number | undefined {
  if (value === null) return undefined;
  if (typeof value !== 'string') throw validationError((m) => m.queue.invalidFormField(field));
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed)) throw validationError((m) => m.queue.invalidFormField(field));
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) throw validationError((m) => m.queue.invalidFormField(field));
  return n;
}

export function jobRoutes({
  queue,
  files,
  printer,
  defaultLanguage,
  hms,
  cancel = async (id) => queue.cancel(id),
}: JobRouteDeps) {
  const app = createRouter();
  /** A job for the response, its texts in the language of the request; whether its file is still stored. */
  const jobOf = (c: Context) => {
    const m = requestMessages(c, defaultLanguage);
    const texts = hms && { catalogue: hms, language: requestLanguage(c, defaultLanguage) };
    return (job: JobRecord) => serializeJob(job, m, hasStoredFile(files, job.filePath), texts);
  };
  const check = releasePreflightCheck(printer);
  const forecast = releaseRunoutForecast(printer);

  // The body of an upload is read in memory before the form is parsed: refuse it at the limit, also when it comes
  // chunked without a Content-Length. The file itself is held to the exact limit again while it is saved. A body
  // over the limit is read to its end and thrown away before the 413, so that a browser still sending hears it
  // (within the bound of UPLOAD_DRAIN_BYTES and UPLOAD_DRAIN_MS; past it the connection is closed).
  const maxMb = Math.max(1, Math.round((files.maxUploadBytes / (1024 * 1024)) * 10) / 10);
  const uploadLimit = drainingBodyLimit({
    maxSize: files.maxUploadBytes + MULTIPART_ALLOWANCE_BYTES,
    drainBytes: UPLOAD_DRAIN_BYTES,
    drainMs: UPLOAD_DRAIN_MS,
    onError: () => {
      throw payloadTooLarge((m) => m.queue.fileTooLarge(maxMb));
    },
  });
  const uploader = allow('admin');

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/queue',
      ...allow(...QUEUE_ROLES),
      tags: ['Queue'],
      summary: 'Queue overview',
      description:
        'Returns the plate status, whether a job may start now (or why the queue is waiting) and the jobs: ' +
        'active first, then all queued in order, then the newest ended ones (`ended`, default ' +
        `${DEFAULT_ENDED_JOBS}; \`ended_total\` counts them all).`,
      request: { query: JobListQuerySchema },
      responses: { 200: jsonContent(QueueOverviewSchema, 'Queue overview'), 400: errorResponses[400] },
    }),
    (c) => {
      const ended = endedOrDefault(c.req.query('ended'), c.req.valid('query').ended);
      return c.json(
        {
          plate: serializePlate(queue.plate()),
          decision: serializeDecision(queue.decision()),
          jobs: queue.jobs({ ended }).map(jobOf(c)),
          ended_total: queue.endedJobCount(),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/jobs',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'List jobs',
      description:
        'Active job first, then all queued jobs in queue order, then the newest ended jobs (`ended`, default ' +
        `${DEFAULT_ENDED_JOBS}; \`ended_total\` counts them all).`,
      request: { query: JobListQuerySchema },
      responses: { 200: jsonContent(JobListSchema, 'Jobs in the queue'), 400: errorResponses[400] },
    }),
    (c) => {
      const ended = endedOrDefault(c.req.query('ended'), c.req.valid('query').ended);
      return c.json({ jobs: queue.jobs({ ended }).map(jobOf(c)), ended_total: queue.endedJobCount() }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/jobs',
      ...uploader,
      // The token kind first: no body is read for a token that may not upload.
      middleware: [uploader.middleware, uploadLimit] as const,
      tags: ['Queue'],
      summary: 'Upload a .gcode.3mf and queue a job',
      description:
        'Accepts a `multipart/form-data` upload with a sliced `.gcode.3mf` in `file`, optional 1-based `plate` ' +
        '(required when the file holds multiple plates) and optional `request_id`. Parses the file (AP-20), ' +
        'extracts the plate thumbnail and adds the job on hold with pre-flight `pending`. Never starts by itself.',
      request: {
        body: {
          required: false,
          content: {
            'multipart/form-data': {
              schema: z.object({
                file: z
                  .any()
                  .meta({ type: 'string', format: 'binary', description: 'Sliced `.gcode.3mf` file' }),
                plate: z.string().optional().meta({
                  description:
                    '1-based plate number; required if the file contains more than one sliced plate',
                }),
                request_id: z.string().optional().meta({
                  description: 'Linked print request id in `bruno-workshop`',
                }),
              }),
            },
          },
        },
      },
      responses: {
        201: jsonContent(JobSchema, 'The queued job'),
        400: errorResponses[400],
        413: {
          description:
            'File exceeds the upload limit (`payload_too_large`). The bridge reads the rest of the body first ' +
            '(up to 1 GiB beyond the limit, for up to 60 s), so that a client still sending receives the answer; ' +
            'past that, or when `Content-Length` announces more, it answers at once and closes the connection',
          content: errorContent,
        },
        415: { description: 'Not `multipart/form-data` (`validation_error`)', content: errorContent },
      },
    }),
    async (c) => {
      const contentType = c.req.header('content-type')?.toLowerCase() ?? '';
      if (!contentType.startsWith('multipart/form-data')) {
        throw new AppError('validation_error', 415, (m) => m.queue.multipartRequired);
      }

      let form: FormData;
      try {
        form = await c.req.formData();
      } catch {
        throw validationError((m) => m.queue.fileRequired);
      }

      const filePart = form.get('file');
      if (!filePart || typeof filePart === 'string') {
        throw validationError((m) => m.queue.fileRequired);
      }

      const plate = parseOptionalPositiveInt(form.get('plate'), 'plate');
      const requestId = parseOptionalPositiveInt(form.get('request_id'), 'request_id');

      const job = await queueUploadedThreeMf({
        queue,
        files,
        stream: filePart.stream(),
        filename: filePart.name || 'upload.gcode.3mf',
        plate,
        requestId: requestId ?? null,
      });

      return c.json(jobOf(c)(job), 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/jobs/{id}',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Get a job',
      request: { params: JobIdParams },
      responses: {
        200: jsonContent(JobSchema, 'The job'),
        400: errorResponses[400],
        404: errorResponses[404],
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      return c.json(jobOf(c)(queue.job(id)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/jobs/{id}/thumbnail',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Job thumbnail image',
      description: 'Returns the extracted plate thumbnail PNG for the job, or 404 when the job has none.',
      request: { params: JobIdParams },
      responses: {
        200: {
          description: 'PNG thumbnail image',
          content: { 'image/png': { schema: z.any().meta({ type: 'string', format: 'binary' }) } },
        },
        400: errorResponses[400],
        404: errorResponses[404],
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      const job = queue.job(id);
      if (!job.thumbnailPath) throw notFound((m) => m.queue.thumbnailNotFound(id));
      const bytes = files.readThumbnail(job.thumbnailPath);
      if (!bytes) throw notFound((m) => m.queue.thumbnailNotFound(id));
      return c.body(new Uint8Array(bytes), 200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=3600',
      });
    },
  );

  // The body names at most what the person was shown: a few bytes. Read only up to a limit, and only for a token
  // that may release (the token kind first, as for the upload).
  const releaser = allow('admin', 'panel');
  const releaseLimit = bodyLimit({
    maxSize: RELEASE_MAX_BODY_BYTES,
    onError: () => {
      throw payloadTooLarge((m) => m.errors.bodyTooLarge);
    },
  });
  // The body is documented as a component but read by the handler, not by the framework: its media-type gate and JSON
  // validator would refuse an empty body with a Content-Type (415, 400), where a release without a body is as before.
  app.openAPIRegistry.registerComponent(
    'schemas',
    'ReleaseJobRequest',
    jsonSchemaOf(ReleaseJobRequestSchema),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/jobs/{id}/release',
      ...releaser,
      middleware: [releaser.middleware, releaseLimit] as const,
      tags: ['Queue'],
      summary: 'Release a queued job',
      description:
        'Runs the release pre-flight (phase `release`) again against the live printer and the plate type set ' +
        'on the bed, keeps its result (`preflight`, `preflight_result`) and releases the job only if it ' +
        'passed; the queue then starts it once the plate is clear. A blocked result is refused with 409 ' +
        '`conflict`, its blockers in `details` (`path`: `preflight.<code>`). With `preflight_fingerprint` in the ' +
        'body (the job’s value as the person was shown it), a passed result is refused with 409 too when it maps ' +
        'the filaments differently, finds another spool in a mapped slot, has a warning that was not shown, or ' +
        'when the job had no result to show; without it, when its filament mapping ' +
        'differs from the one kept before. Such a job stays on hold and the answer carries it as `job`, with ' +
        'the new result and value, so that a person sees it first. Either way the job keeps the new result. ' +
        'Check and release are one step: no re-check comes between them. 409 also for a job that is not ' +
        '`QUEUED`. The run-out prompt comes last: with `acknowledge_runout: false` a job expected to empty a ' +
        'spool – its grams and those of the jobs before it on the same slot against what is left – is refused ' +
        'with 409 (`details` path `queue.runout_unacknowledged`, the forecast in `runout`) and stays on hold; ' +
        'with `true`, or without the field, it is released. The forecast never blocks.',
      request: {
        params: JobIdParams,
        body: {
          required: false,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ReleaseJobRequest' } } },
        },
      },
      responses: {
        200: jsonContent(JobSchema, 'Released job'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: {
          description:
            'The job is not `QUEUED`, its fresh pre-flight is blocked (blockers in `details`), or it no longer ' +
            'stands for what was shown: another filament mapping, another spool in a mapped slot, a new warning ' +
            'or no result shown at all (`conflict`, the job in `job`); or, with `acknowledge_runout: false`, ' +
            'the job is expected to empty a spool (`conflict`, the forecast in `runout`)',
          content: { 'application/json': { schema: ReleaseConflictSchema } },
        },
        413: { description: 'The body is larger than 1 KiB (`payload_too_large`)', content: errorContent },
        415: {
          description: 'A body that is not `application/json` (`validation_error`)',
          content: errorContent,
        },
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      // No body, as before, or `{ preflight_fingerprint }`. An empty or blank body is no body, whatever its
      // Content-Type says (a script's `curl -X POST -H 'Content-Type: application/json'`).
      let seen: string | undefined;
      let powerOffAfter: boolean | undefined;
      let acknowledged: boolean | undefined;
      const raw = (await c.req.text()).trim();
      if (raw !== '') {
        const contentType = c.req.header('content-type')?.toLowerCase() ?? '';
        if (!contentType.includes('application/json')) {
          throw new AppError('validation_error', 415, (m) => m.errors.unsupportedContentType);
        }
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          throw validationError((m) => m.errors.invalidJson);
        }
        const parsed = ReleaseJobRequestSchema.safeParse(body);
        if (!parsed.success) throw zodToAppError(parsed.error);
        seen = parsed.data.preflight_fingerprint;
        powerOffAfter = parsed.data.power_off_after;
        acknowledged = parsed.data.acknowledge_runout;
      }
      const runout = { acknowledged, forecast };
      return c.json(jobOf(c)(queue.release(id, check, seen, { powerOffAfter, runout })), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/jobs/{id}/preflight',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Run the pre-flight of a queued job again',
      description:
        'Runs the release pre-flight (phase `release`: printer model, nozzle, plate type on the bed, filament ' +
        'mapping) again against the live printer and keeps its result: `preflight`, `preflight_result` and the ' +
        'filament mapping. A blocked result, and a released job whose mapping changed, go back on hold; a pass ' +
        'never releases a job. For a job blocked earlier, for example before the plate type was set.',
      request: { params: JobIdParams },
      responses: {
        200: jsonContent(JobSchema, 'The job with its new pre-flight result'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: {
          description: 'The job is not `QUEUED` (it is being started, printed or has ended) (`conflict`)',
          content: errorContent,
        },
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      return c.json(jobOf(c)(queue.checkPreflight(id, check)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/jobs/{id}/hold',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Put a queued job on hold',
      description: 'A job on hold stays in the queue and is passed over by the scheduler.',
      request: { params: JobIdParams },
      responses: {
        200: jsonContent(JobSchema, 'Job on hold'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      return c.json(jobOf(c)(queue.hold(id)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'patch',
      path: '/api/jobs/{id}',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Change the slots chosen by hand or the print options of a job on hold',
      description:
        'For a job that is `QUEUED` and on hold (hold a released job first). `filament_overrides` replaces the ' +
        'slots chosen by hand (`null` or `[]`: every filament automatic again); every pre-flight of the job – the ' +
        'release, the start and the automatic re-check – then maps those filaments there: a slot with another ' +
        'material blocks (`filament_material_mismatch`), an empty one too (`filament_target_empty`), a strongly ' +
        'different colour only warns. `print_options` changes bed levelling, flow calibration or timelapse for ' +
        'the start. The release pre-flight runs right after the change and its result is kept, so the answer ' +
        'shows the new `preflight_result` and `preflight_fingerprint`. Never releases or starts the job. 409 for ' +
        'a job that is not on hold; 400 for a slot given to a filament the print does not use (0 g counts as ' +
        'unused), or twice.',
      request: { params: JobIdParams, body: jsonBody(EditJobRequestSchema) },
      responses: {
        200: jsonContent(JobSchema, 'The changed job with its new pre-flight result'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const change: JobEdit = {
        ...(body.filament_overrides !== undefined
          ? { filamentOverrides: body.filament_overrides ?? [] }
          : {}),
        ...(body.print_options !== undefined ? { printOptions: body.print_options } : {}),
      };
      return c.json(jobOf(c)(queue.edit(id, change, check)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/jobs/{id}/request',
      ...allow('admin'),
      tags: ['Queue'],
      summary: 'Link a job on hold to a print request, or remove the link',
      description:
        'Sets `request_id` – the print request in `bruno-workshop` this job belongs to – or removes it (`null`). ' +
        'For a job that is `QUEUED` and on hold; 409 otherwise. Admin only: the link is the app’s bookkeeping.',
      request: { params: JobIdParams, body: jsonBody(LinkJobRequestRequestSchema) },
      responses: {
        200: jsonContent(JobSchema, 'The job with its link'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      const { request_id: requestId } = c.req.valid('json');
      return c.json(jobOf(c)(queue.linkRequest(id, requestId)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/jobs/{id}/power-off-after',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Power off after the print: switch it on or off for a job',
      description:
        "Sets the job's `power_off_after`: when the job ends `COMPLETED`, the bridge switches the printer's smart " +
        'plug off once the nozzle is below 50 °C, at most 15 min after the end (a normal off, never the emergency ' +
        'stop: should a new print be under way by then, nothing is switched); not after `FAILED` or `CANCELLED`, and ' +
        'not while another job is active or a released one waits to start. For any job that has not ended, also ' +
        'while it prints; 409 for an ended job. Without a configured plug the value is kept but does nothing: ' +
        'clients show the switch only when `GET /api/plug` says `configured`. The release sets it too ' +
        '(`power_off_after` in its body).',
      request: { params: JobIdParams, body: jsonBody(JobPowerOffAfterRequestSchema) },
      responses: {
        200: jsonContent(JobSchema, 'The job with its new value'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      const { value } = c.req.valid('json');
      return c.json(jobOf(c)(queue.setPowerOffAfter(id, value)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/jobs/{id}/move',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Move a queued job in the queue',
      request: { params: JobIdParams, body: jsonBody(MoveJobRequestSchema) },
      responses: {
        200: jsonContent(JobSchema, 'Moved job'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      const { to } = c.req.valid('json');
      return c.json(jobOf(c)(queue.move(id, to)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/jobs/{id}/cancel',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Cancel the active job',
      description:
        'Cancels an `UPLOADING` job immediately, or marks a `STARTING`/`PRINTING`/`PAUSED` job as cancel ' +
        'requested so it ends as `CANCELLED` once the printer stops. The bridge sends the printer `stop` and ' +
        'waits for a report to confirm it (a job that is starting: once the printer shows its print). When the ' +
        'stop fails (503, 504), the cancel stays noted and cancelling again sends the stop again.',
      request: { params: JobIdParams },
      responses: {
        200: jsonContent(JobSchema, 'Cancelled or cancelling job'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
        503: errorResponses[503],
        504: errorResponses[504],
      },
    }),
    async (c) => {
      const { id } = c.req.valid('param');
      return c.json(jobOf(c)(await cancel(id)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/jobs/{id}/requeue',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Queue an ended job again',
      description:
        'Creates a new `QUEUED` job on hold with a fresh `pending` pre-flight from an ended job. ' +
        'The ended job itself stays unchanged. Refused when the job has not ended, or when its file is no ' +
        'longer stored on the bridge (`has_file: false`: the files of old ended jobs are removed).',
      request: { params: JobIdParams },
      responses: {
        201: jsonContent(JobSchema, 'The new queued job'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: {
          description: 'The job has not ended, or its file is no longer stored (`conflict`)',
          content: errorContent,
        },
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      return c.json(jobOf(c)(queue.requeue(id)), 201);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/jobs/{id}',
      ...allow('admin', 'panel'),
      tags: ['Queue'],
      summary: 'Delete a queued or ended job',
      description:
        'Deletes the job and removes its stored files if no other job references them. Refuses active jobs.',
      request: { params: JobIdParams },
      responses: {
        204: { description: 'Deleted' },
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
      },
    }),
    (c) => {
      const { id } = c.req.valid('param');
      deleteJobWithFiles(queue, files, id);
      return c.body(null, 204);
    },
  );

  return app;
}

/** A zod schema with an `id` as a plain JSON Schema object, for a component the framework does not validate with. */
function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const {
    $schema: _dialect,
    $defs,
    ...root
  } = z.toJSONSchema(schema) as Record<string, unknown> & {
    $defs?: Record<string, Record<string, unknown>>;
  };
  const id = z.globalRegistry.get(schema)?.id;
  return (id !== undefined ? $defs?.[id] : undefined) ?? root;
}

/** The largest body of a release: `{ preflight_fingerprint, power_off_after, acknowledge_runout }` is a few dozen bytes. */
const RELEASE_MAX_BODY_BYTES = 1024;
