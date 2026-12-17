// Which web pages may call the bridge from a browser: the app's origins from the configuration, and the bridge's
// own address on loopback, where it serves the touch panel. Requests without an `Origin` header (scripts, the
// slicer's upload, a page's same-origin GET) are not a browser's cross-origin call and pass; they need a token like
// every request. The bridge's own public address (Tailscale Serve), from which OrcaSlicer's Device tab loads
// `/device`, is not derived from the `Host` header – a page under another name could send any `Host` (DNS
// rebinding) – but must be listed in `APP_ORIGINS` like the app.

import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { createMiddleware } from 'hono/factory';
import type { Config } from '../config.ts';
import type { AppEnv } from '../env.ts';
import { forbidden } from './errors.ts';

export function originRules(config: Pick<Config, 'appOrigins' | 'port'>) {
  const allowed = new Set([
    ...config.appOrigins,
    `http://127.0.0.1:${config.port}`,
    `http://localhost:${config.port}`,
  ]);

  return {
    /** Answers preflight requests and names the origin in the answer – for allowed origins only. */
    cors: cors({
      origin: (origin) => (allowed.has(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowHeaders: ['Authorization', 'X-API-Key', 'Content-Type', 'Accept-Language'],
      maxAge: 600,
    }),

    /** Refuses a request that a page of another origin sends, whatever token it carries. */
    guard: createMiddleware<AppEnv>(async (c: Context<AppEnv>, next) => {
      const origin = c.req.header('Origin');
      if (origin !== undefined && !allowed.has(origin)) throw forbidden((m) => m.errors.originNotAllowed);
      return next();
    }),
  };
}
