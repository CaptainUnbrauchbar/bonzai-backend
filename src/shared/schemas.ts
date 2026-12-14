// The single source for validation, types and the OpenAPI document (through `.meta({ id })`). Pure zod, no Hono.
import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'not_found',
  'validation_error',
  'conflict',
  'unauthorized',
  'forbidden',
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
        .meta({ description: 'Only with `validation_error`: the fields concerned' }),
    }),
  })
  .meta({ id: 'Error' });
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
