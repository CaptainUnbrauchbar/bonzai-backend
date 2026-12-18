// The single source for validation, types and the OpenAPI document (through `.meta({ id })`). Pure zod, no Hono.
import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'not_found',
  'validation_error',
  'conflict',
  'unauthorized',
  'forbidden',
  'payload_too_large',
  'upgrade_required',
  'unavailable',
  'timeout',
  'internal',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ErrorResponseSchema = z
  .object({
    error: z.object({
      code: ErrorCodeSchema,
      message: z.string().meta({
        description:
          'Human-readable message in the language from `Accept-Language`, otherwise in the default language',
      }),
      details: z
        .array(z.object({ path: z.string(), message: z.string() }))
        .optional()
        .meta({
          description:
            'With `validation_error`: the fields concerned. With a 409 `conflict` of a pre-flight (a release or ' +
            'a start it blocks): one entry per blocker, `path` `preflight.<code>`. With an error of the smart plug ' +
            '(409 `conflict` for a refused off, 503 `unavailable`): one entry, `path` `plug.<code>`, its text as ' +
            "`message` (the same as the error's)",
        }),
    }),
  })
  .meta({ id: 'Error' });
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

export const HealthSchema = z
  .object({
    status: z.literal('ok'),
    version: z.string().meta({ description: 'Version of the bridge', example: '0.1.0' }),
    mock_hardware: z
      .boolean()
      .meta({ description: 'Mocks replace printer, reader and plug (`MOCK_HARDWARE`)' }),
    panel_build: z.string().meta({
      description:
        "The build of the touch panel this bridge serves: an opaque value over the panel's files. It changes when a " +
        'release changes them, not at a restart; the panel reloads itself once it differs from the build it was ' +
        'loaded with. Added after 0.3.3',
      example: '3f9a1c0e5b7d2a64',
    }),
  })
  .meta({ id: 'Health' });
export type Health = z.infer<typeof HealthSchema>;
