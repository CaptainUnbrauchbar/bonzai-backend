// OctoPrint-compatible upload endpoint for OrcaSlicer (AP-25; scope module 4):
//   GET  /api/version       connection check for OrcaSlicer's print-host test button (slicer, admin)
//   POST /api/files/local   streaming multipart `.gcode.3mf` upload into the queue on hold (slicer, admin)
//
// Invariant #5: a slicer upload becomes a queued job on hold and NEVER starts by itself, even when OrcaSlicer
// sends `print=true` ("Upload and Print") and pre-flight passes and the plate is clear.

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { UPLOAD_DRAIN_BYTES, UPLOAD_DRAIN_MS } from '../lib/body-limit.ts';
import { validationError } from '../lib/errors.ts';
import { requestMessages } from '../lib/language.ts';
import type { Logger } from '../lib/log.ts';
import { parseStreamingMultipartUpload } from '../lib/multipart.ts';
import { createRouter, errorResponses, jsonContent } from '../lib/openapi.ts';
import type { PrinterService } from '../services/printer/snapshot.ts';
import type { JobFileStore } from '../services/queue/files.ts';
import { queueSlicerUpload } from '../services/queue/intake.ts';
import { serializeJob } from '../services/queue/serialize.ts';
import type { QueueService } from '../services/queue/service.ts';
import { hasStoredFile } from '../services/retention/service.ts';
import type { Language } from '../shared/i18n/core.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';
import {
  OCTOPRINT_API_VERSION,
  OCTOPRINT_SERVER_TEXT,
  OCTOPRINT_SERVER_VERSION,
  OctoPrintUploadResponseSchema,
  OctoPrintVersionSchema,
} from '../shared/slicer.ts';

export type SlicerRouteDeps = {
  queue: QueueService;
  files: JobFileStore;
  printer: PrinterService;
  log: Logger;
  /** The language of texts in the job when the request names none. */
  defaultLanguage: Language;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

function parseOptionalPositiveInt(value: string | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed)) throw validationError((m) => m.queue.invalidFormField(field));
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) throw validationError((m) => m.queue.invalidFormField(field));
  return n;
}

function parseBoolFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const norm = value.trim().toLowerCase();
  return norm === 'true' || norm === '1';
}

/** Sanitises the optional OctoPrint `path` field for the JSON response only (never used on the filesystem). */
function displayLogicalPath(rawPath: string | undefined, filename: string): string {
  if (!rawPath) return filename;
  const segments = rawPath
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.replace(/[^A-Za-z0-9._ -]+/g, '_').trim())
    .filter((s) => s !== '' && s !== '.' && s !== '..');
  return segments.length > 0 ? `${segments.join('/')}/${filename}` : filename;
}

export function slicerRoutes({ queue, files, printer, log, defaultLanguage }: SlicerRouteDeps) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/version',
      ...allow('slicer', 'admin'),
      tags: ['Slicer'],
      summary: 'OctoPrint version check for OrcaSlicer',
      description:
        'Minimal OctoPrint 1.x version endpoint answered for OrcaSlicer\'s print-host "Test" button. ' +
        'Accepts the slicer (or admin) token in `X-API-Key` or `Authorization: Bearer`.',
      responses: {
        200: jsonContent(OctoPrintVersionSchema, 'OctoPrint-compatible version info'),
      },
    }),
    (c) =>
      c.json(
        {
          api: OCTOPRINT_API_VERSION,
          server: OCTOPRINT_SERVER_VERSION,
          text: OCTOPRINT_SERVER_TEXT,
        },
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/files/local',
      ...allow('slicer', 'admin'),
      tags: ['Slicer'],
      summary: 'Upload a .gcode.3mf from OrcaSlicer (OctoPrint subset)',
      description:
        'Accepts a `multipart/form-data` upload from OrcaSlicer (`file`, optional 1-based `plateindex`, `print`, ' +
        '`select`, `path`). Streams the archive straight to disk up to the upload limit (256 MiB by default), ' +
        'parses it (AP-20), queues the job **on hold** and evaluates the initial release-phase pre-flight check ' +
        '(AP-23). Never starts a print by itself, even when `print=true` (`effectivePrint` is always `false`). ' +
        'The touch panel token cannot upload here.',
      request: {
        body: {
          required: false,
          content: {
            'multipart/form-data': {
              // Plain OpenAPI SchemaObject (not a Zod schema) on purpose: `@hono/zod-openapi` attaches a
              // buffering `zValidator('form', ...)` for Zod schemas, which would lock `c.req.raw.body` and
              // buffer the entire archive in memory instead of streaming it straight to disk via `busboy`.
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary', description: 'Sliced `.gcode.3mf` file' },
                  plateindex: {
                    type: 'string',
                    description: '1-based plate number sent by OrcaSlicer (optional for single-plate files)',
                  },
                  print: {
                    type: 'string',
                    description: 'OctoPrint `print` flag (`true`/`false`); logged and never auto-started',
                  },
                  select: {
                    type: 'string',
                    description: 'OctoPrint `select` flag (`true`/`false`); ignored',
                  },
                  path: {
                    type: 'string',
                    description: 'Optional OctoPrint logical subfolder (for display in the response only)',
                  },
                },
              },
            },
          },
        },
      },
      responses: {
        201: jsonContent(OctoPrintUploadResponseSchema, 'Uploaded and queued on hold'),
        400: errorResponses[400],
        413: { description: 'File exceeds the upload limit (`payload_too_large`)', content: errorContent },
        415: { description: 'Not `multipart/form-data` (`validation_error`)', content: errorContent },
      },
    }),
    async (c) => {
      const { saved, fields } = await parseStreamingMultipartUpload({
        body: c.req.raw.body,
        contentType: c.req.header('content-type') ?? '',
        contentLength: c.req.header('content-length'),
        files,
        drain: {
          bytes: UPLOAD_DRAIN_BYTES,
          ms: UPLOAD_DRAIN_MS,
          closeConnection: () => c.header('Connection', 'close'),
        },
      });

      let plate: number | undefined;
      try {
        plate = parseOptionalPositiveInt(fields.get('plateindex'), 'plateindex');
      } catch (err) {
        files.removeFile(saved.filePath);
        throw err;
      }

      const printRequested = parseBoolFlag(fields.get('print'));
      const selectRequested = parseBoolFlag(fields.get('select'));

      const { job } = await queueSlicerUpload({
        queue,
        files,
        printer,
        saved,
        plate,
        printRequested,
        selectRequested,
        log,
      });

      const origin = new URL(c.req.url).origin;
      const encoded = encodeURIComponent(job.filename);
      const resource = `${origin}/api/files/local/${encoded}`;
      const download = `${origin}/downloads/files/local/${encoded}`;
      const logicalPath = displayLogicalPath(fields.get('path'), job.filename);

      c.header('Location', resource);
      return c.json(
        {
          files: {
            local: {
              name: job.filename,
              display: job.filename,
              path: logicalPath,
              origin: 'local' as const,
              refs: { resource, download },
            },
          },
          done: true as const,
          effectiveSelect: false as const,
          effectivePrint: false as const,
          job: serializeJob(job, requestMessages(c, defaultLanguage), hasStoredFile(files, job.filePath)),
        },
        201,
      );
    },
  );

  return app;
}
