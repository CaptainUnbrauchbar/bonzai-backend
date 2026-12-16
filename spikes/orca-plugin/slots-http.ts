// The HTTP side of the slots server: `GET /api/printer` and `GET /api/health` as the bridge answers them, with the
// bridge's token scheme (`Authorization: Bearer <token>`, src/lib/auth.ts). Everything else is 404.

import { timingSafeEqual, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export interface SlotsServerOptions {
  /** The current snapshot; throwing answers 503 with the message. */
  snapshot: () => unknown;
  /** Bearer token the requests must carry; without one every request is accepted. */
  key?: string;
  /** One line per request (method, path, status) – never headers or the token. */
  log?: (line: string) => void;
  version?: string;
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** Constant-time check of the bearer token, as the bridge does it. */
export function tokenMatches(header: string | undefined, key: string): boolean {
  const token = /^Bearer\s+(\S+)$/i.exec((header ?? '').trim())?.[1];
  if (!token) return false;
  return timingSafeEqual(digest(token), digest(key));
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

export function createSlotsServer(options: SlotsServerOptions): Server {
  const log = options.log ?? (() => undefined);
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const done = (status: number, body: unknown): void => {
      send(res, status, body);
      log(`${req.method ?? '?'} ${path} -> ${status}`);
    };
    if (req.method !== 'GET' || (path !== '/api/printer' && path !== '/api/health')) {
      return done(404, { error: { code: 'not_found', message: 'Not found' } });
    }
    if (options.key !== undefined) {
      const header = req.headers.authorization;
      if (header === undefined)
        return done(401, { error: { code: 'token_required', message: 'Token required' } });
      if (!tokenMatches(header, options.key)) {
        return done(401, { error: { code: 'invalid_token', message: 'Invalid token' } });
      }
    }
    if (path === '/api/health') {
      return done(200, { status: 'ok', version: options.version ?? '0.0.0-spike', mock_hardware: false });
    }
    try {
      return done(200, options.snapshot());
    } catch (err) {
      return done(503, { error: { code: 'unavailable', message: (err as Error).message } });
    }
  });
}
