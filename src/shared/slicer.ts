// OctoPrint-compatible API subset for OrcaSlicer upload (AP-25). Pure zod, no Hono.
//
// Field names in `OctoPrintVersionSchema` and `OctoPrintUploadResponseSchema` follow the public OctoPrint 1.x
// REST API contract (`GET /api/version`, `POST /api/files/local`) confirmed with OrcaSlicer 2.5.4 in spike A.

import { z } from 'zod';
import { JobSchema } from './queue.ts';

export const OCTOPRINT_API_VERSION = '0.1';
export const OCTOPRINT_SERVER_VERSION = '1.10.2';
/** OctoPrint docs specify that clients recognise an OctoPrint host by the leading "OctoPrint" prefix. */
export const OCTOPRINT_SERVER_TEXT = `OctoPrint ${OCTOPRINT_SERVER_VERSION}`;

export const OctoPrintVersionSchema = z
  .object({
    api: z.string().meta({ description: 'OctoPrint REST API version', example: OCTOPRINT_API_VERSION }),
    server: z.string().meta({
      description: 'Reported OctoPrint server version',
      example: OCTOPRINT_SERVER_VERSION,
    }),
    text: z.string().meta({
      description: 'Human-readable version string starting with `OctoPrint`',
      example: OCTOPRINT_SERVER_TEXT,
    }),
  })
  .meta({ id: 'OctoPrintVersion' });
export type OctoPrintVersion = z.infer<typeof OctoPrintVersionSchema>;

const OctoPrintFileEntrySchema = z.object({
  name: z.string().meta({ description: 'Sanitised file name' }),
  display: z.string().meta({ description: 'Display name of the uploaded file' }),
  path: z.string().meta({ description: 'Logical file path within `local`' }),
  origin: z.literal('local'),
  refs: z.object({
    resource: z.string().meta({ description: 'Resource URL of the uploaded file' }),
    download: z.string().meta({ description: 'Download URL placeholder in the OctoPrint shape' }),
  }),
});

export const OctoPrintUploadResponseSchema = z
  .object({
    files: z.object({
      local: OctoPrintFileEntrySchema,
    }),
    done: z.literal(true),
    effectiveSelect: z.literal(false).meta({
      description: 'Always `false`: uploaded files are queued on hold and never auto-selected on the printer',
    }),
    effectivePrint: z.literal(false).meta({
      description:
        'Always `false`: the bridge never starts a print from a slicer upload, even when `print=true`',
    }),
    job: JobSchema.meta({
      description: 'The queued bridge job with its initial release-phase pre-flight status',
    }),
  })
  .meta({ id: 'OctoPrintUploadResponse' });
export type OctoPrintUploadResponse = z.infer<typeof OctoPrintUploadResponseSchema>;
