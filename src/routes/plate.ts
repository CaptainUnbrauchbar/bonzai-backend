// Build plate routes (AP-22, addition 4, addition 20 / B16, plate-detection-spike):
//   GET  /api/plate          current plate state, since, type, last_job_id (admin, panel)
//   POST /api/plate/confirm  confirm plate is clear, optionally with print outcome (admin, panel)
//   PUT  /api/plate/type     set which plate lies on the bed without touching plate state (admin, panel)
//   POST /api/plate/detect   run the P2S build-plate scan while idle and plate is clear (admin, panel)

import { createRoute } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { allow } from '../lib/auth.ts';
import { AppError, conflict, payloadTooLarge, validationError } from '../lib/errors.ts';
import { createRouter, errorResponses, jsonBody, jsonContent, zodToAppError } from '../lib/openapi.ts';
import type { PrinterControlService } from '../services/printer/control.ts';
import { serializePlate } from '../services/queue/serialize.ts';
import type { QueueService } from '../services/queue/service.ts';
import { DetectPlateResultSchema } from '../shared/control.ts';
import { ConfirmPlateRequestSchema, PlateStatusSchema, SetPlateTypeRequestSchema } from '../shared/queue.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';

/** The confirmation carries at most `{ "outcome": "good" }`: its body is read whole, so it is kept small. */
const CONFIRM_MAX_BODY_BYTES = 1024;

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

export type PlateRouteDeps = {
  queue: QueueService;
  control: Pick<PrinterControlService, 'detectPlate'>;
};

export function plateRoutes({ queue, control }: PlateRouteDeps) {
  const app = createRouter();
  const confirmer = allow('admin', 'panel');
  const confirmLimit = bodyLimit({
    maxSize: CONFIRM_MAX_BODY_BYTES,
    onError: () => {
      throw payloadTooLarge((m) => m.errors.bodyTooLarge);
    },
  });

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/plate',
      ...allow('admin', 'panel'),
      tags: ['Plate'],
      summary: 'Plate state and build plate type',
      description:
        'Returns whether the plate is `clear`, `occupied` or `unknown`, since when, which plate type is set on ' +
        'the bed (`null` until set), and the id of the job whose print was last on the plate.',
      responses: { 200: jsonContent(PlateStatusSchema, 'Current plate status') },
    }),
    (c) => c.json(serializePlate(queue.plate()), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/plate/confirm',
      ...confirmer,
      middleware: [confirmer.middleware, confirmLimit] as const,
      tags: ['Plate'],
      summary: 'Confirm the plate is clear',
      description:
        'The only way the plate state becomes `clear` (docs/QUEUE.md). Optionally records whether the last print ' +
        'on the plate came out `good` or `bad` (addition 4). Refused with 409 while the printer is printing, ' +
        'a job is active, or the bridge cannot see the printer state.',
      request: {
        body: {
          required: false,
          content: { 'application/json': { schema: ConfirmPlateRequestSchema } },
        },
      },
      responses: {
        200: jsonContent(PlateStatusSchema, 'Plate confirmed clear'),
        400: errorResponses[400],
        409: errorResponses[409],
        413: { description: 'The body is larger than 1 KiB (`payload_too_large`)', content: errorContent },
        415: {
          description: 'A body that is not `application/json` (`validation_error`)',
          content: errorContent,
        },
      },
    }),
    async (c) => {
      let outcome: 'good' | 'bad' | undefined;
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
        const parsed = ConfirmPlateRequestSchema.safeParse(body);
        if (!parsed.success) throw zodToAppError(parsed.error);
        outcome = parsed.data.outcome;
      }
      return c.json(serializePlate(queue.confirmPlate(outcome)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/plate/type',
      ...allow('admin', 'panel'),
      tags: ['Plate'],
      summary: 'Set the build plate on the bed',
      description:
        'Records which build plate lies on the bed (addition 20, B16). Survives restarts of the bridge. ' +
        'Never confirms the plate and never revokes an existing `clear` confirmation.',
      request: { body: jsonBody(SetPlateTypeRequestSchema) },
      responses: {
        200: jsonContent(PlateStatusSchema, 'Updated plate status'),
        400: errorResponses[400],
      },
    }),
    (c) => {
      const { type } = c.req.valid('json');
      return c.json(serializePlate(queue.setPlateType(type)), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/plate/detect',
      ...allow('admin', 'panel'),
      tags: ['Plate'],
      summary: 'Detect the build plate on the bed using the printer camera',
      description:
        'Runs the fixed P2S build-plate detection macro (`G28 A`, `G1 Z50`, `M972 S19 P1 T50000`) while idle. ' +
        'Refused with 409 unless `plate.state` is `clear` and no print is active (the printer homes and moves the ' +
        'bed). Updates `plate.type` automatically when the marker is recognised (e.g. Textured PEI `P0101`, ' +
        'Engineering Plate `P0501`); leaves the stored plate type untouched when unreadable (`00000`, e.g. Cool ' +
        'Plate SuperTack). Never alters `plate.state`.',
      responses: {
        200: jsonContent(DetectPlateResultSchema, 'Build plate detection result'),
        409: errorResponses[409],
        503: errorResponses[503],
        504: errorResponses[504],
      },
    }),
    async (c) => {
      if (queue.activeJob() !== null) {
        throw conflict((m) => m.control.printerBusyForDetect);
      }
      const result = await control.detectPlate();
      if (result.detected_plate_type !== null) {
        queue.setPlateType(result.detected_plate_type);
      }
      return c.json({ ...result, plate_type: queue.plate().type }, 200);
    },
  );

  return app;
}
