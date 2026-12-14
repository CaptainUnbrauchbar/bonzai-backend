import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Config } from './config.ts';
import { AppError } from './lib/errors.ts';
import { requestMessages } from './lib/language.ts';
import type { ErrorCode, ErrorResponse } from './shared/schemas.ts';

function errorJson(code: ErrorCode, message: string): ErrorResponse {
  return { error: { code, message } };
}

const HTTP_ERROR_CODES: Partial<Record<number, ErrorCode>> = {
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
};

/** Builds the HTTP app without starting a server, so tests can call it directly. */
export function createApp(config: Config): Hono {
  const app = new Hono();
  const messages = (c: Parameters<typeof requestMessages>[0]) => requestMessages(c, config.defaultLanguage);

  app.get('/api/health', (c) => c.json({ status: 'ok' }));

  app.notFound((c) =>
    c.json(errorJson('not_found', messages(c).errors.unknownPath(c.req.method, c.req.path)), 404),
  );

  // Every error leaves in the same shape and in the language of the request.
  app.onError((err, c) => {
    const m = messages(c);
    if (err instanceof AppError) {
      return c.json(err.toBody(m), err.status);
    }
    if (err instanceof HTTPException) {
      // Errors from Hono itself, for example from a validator.
      const status = err.status as ContentfulStatusCode;
      if (status === 400) return c.json(errorJson('validation_error', m.errors.invalidJson), 400);
      if (status === 415) return c.json(errorJson('validation_error', m.errors.unsupportedContentType), 415);
      const code = HTTP_ERROR_CODES[status] ?? 'internal';
      return c.json(errorJson(code, err.message || m.errors.requestFailed), status);
    }
    // The cause goes to the log, never to the caller.
    console.error('Unexpected error', err);
    return c.json(errorJson('internal', m.errors.internal), 500);
  });

  return app;
}
