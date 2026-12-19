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
    hms_texts: z
      .object({
        loaded: z.boolean().meta({
          description:
            "Whether the texts of the printer's HMS and print_error codes were read from the data folder at the " +
            'start; `false`: the codes are shown without text (`npm run hms:fetch`, or the deploy, puts the file there)',
        }),
        ref: z
          .string()
          .nullable()
          .meta({ description: 'The commit of the source the texts were taken from; `null` without texts' }),
        hms: z.number().int().nonnegative().meta({ description: 'HMS codes with a text' }),
        print_error: z.number().int().nonnegative().meta({ description: 'print_error codes with a text' }),
      })
      .meta({
        description:
          'The HMS texts the bridge read at its start (AP-43). Added after 0.6.1, so that a deploy that could not ' +
          'fetch them is seen',
      }),
  })
  .meta({ id: 'Health' });
export type Health = z.infer<typeof HealthSchema>;
