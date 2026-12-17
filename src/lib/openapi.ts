// Helpers for @hono/zod-openapi: a router with a uniform validation-error response, and response building blocks.

import { OpenAPIHono, type z } from '@hono/zod-openapi';
import type { AppEnv } from '../env.ts';
import type { ApiMessages, Msg } from '../shared/i18n/api/index.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';
import { validationError } from './errors.ts';

/**
 * A schema's own message is a key of the catalog section `validation` and is translated per request. zod's
 * built-in messages stay as they are: they come in the default language of the instance (`z.config` at the start).
 */
function issueText(message: string): Msg {
  return (m: ApiMessages) => {
    const own: Record<string, string> = m.validation;
    return own[message] ?? message;
  };
}

/** Turns a zod error into a `validation_error` with a message and a field list in the language of the request. */
export function zodToAppError(error: z.ZodError) {
  const details = error.issues.map((issue) => ({
    path: issue.path.map(String).join('.') || '(body)',
    message: issueText(issue.message),
  }));
  return validationError(
    (m) => m.errors.invalidInput(details.map((d) => `${d.path}: ${d.message(m)}`).join('; ')),
    details,
  );
}

export function createRouter() {
  return new OpenAPIHono<AppEnv>({
    defaultHook: (result) => {
      if (!result.success) throw zodToAppError(result.error);
    },
  });
}

export function jsonContent<T extends z.ZodType>(schema: T, description: string) {
  return { description, content: { 'application/json': { schema } } };
}

export function jsonBody<T extends z.ZodType>(schema: T) {
  return { required: true, content: { 'application/json': { schema } } } as const;
}

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

export const errorResponses = {
  400: { description: 'Invalid input (`validation_error`)', content: errorContent },
  404: { description: 'Not found (`not_found`)', content: errorContent },
  409: { description: 'Conflict (`conflict`)', content: errorContent },
  503: { description: 'Unavailable (`unavailable`)', content: errorContent },
  504: { description: 'Printer did not confirm in time (`timeout`)', content: errorContent },
} as const;
