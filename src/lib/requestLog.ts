// One log line per request: method, path, status, duration and the kind of token. Never the query string, a
// header or a body – they can carry secrets.

import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env.ts';
import type { Logger } from './log.ts';

/** Asked every few seconds by whatever watches the bridge; logged at `debug` to keep the journal readable. */
const QUIET_PATHS = new Set(['/api/health']);

export function requestLog(log: Logger) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const started = performance.now();
    await next();
    const fields = {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - started),
      // Not set when the request was refused before a token was accepted.
      role: (c.get('role') as string | undefined) ?? null,
    };
    if (c.res.status >= 500) log.error('request', fields);
    else if (QUIET_PATHS.has(c.req.path) && c.res.status < 400) log.debug('request', fields);
    else log.info('request', fields);
  });
}
