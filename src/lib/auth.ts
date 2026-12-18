// Access to /api/*: every request needs a token, and every route names the kinds of token it accepts.
//
// A token comes in `Authorization: Bearer <token>` or, as OctoPrint-style clients send it, in `X-API-Key:
// <token>` – OrcaSlicer does both: the upload of a print host and the requests of the page in its Device tab carry
// the printer preset's API key as `X-API-Key`. A request with both headers must carry the same token in both; two
// different ones are refused with 401, so that no reader of the request can take another kind of token from it
// than the bridge did.
//
// `authenticate` runs for all of /api/* and answers 401 without a valid token. `allow(...)` belongs into the
// `createRoute` of every route: it refuses the other kinds with 403 and writes the kinds into the OpenAPI
// document (`x-roles`). A test walks that document and fails for a route without it (test/access.test.ts).
//
// A WebSocket handshake from a browser cannot carry a header token. It may carry a ticket instead (`?ticket=…`,
// `src/lib/tickets.ts`): fetched over REST with a token, valid once and for its path only, and of the kind of the
// token that fetched it, so `allow(...)` decides as on any other route. Only a handshake is accepted with a
// ticket, and a header token (either header) wins over one. The ticket's language goes to `ticketLanguage`.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { Config } from '../config.ts';
import type { AppEnv } from '../env.ts';
import type { TicketStore } from './tickets.ts';
import { ROLES, type Role } from '../shared/roles.ts';
import { forbidden, unauthorized } from './errors.ts';

/** Name of the security scheme `Authorization: Bearer` in the OpenAPI document. */
export const SECURITY_SCHEME = 'bearer';
/** Name of the security scheme `X-API-Key` in the OpenAPI document. */
export const API_KEY_SCHEME = 'api_key';
/** The header OctoPrint-style clients, OrcaSlicer among them, send their key in. */
export const API_KEY_HEADER = 'X-API-Key';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Whether the request asks to become a WebSocket. */
export function isWebSocketHandshake(c: Context): boolean {
  return c.req.header('Upgrade')?.toLowerCase() === 'websocket';
}

/** The token of `Authorization: Bearer`, `''` for a malformed header, `undefined` without one. */
function bearerToken(c: Context): string | undefined {
  const header = c.req.header('Authorization');
  if (header === undefined) return undefined;
  return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1] ?? '';
}

/** The token of `X-API-Key`, `''` for an empty or malformed header, `undefined` without one. */
function apiKeyToken(c: Context): string | undefined {
  const header = c.req.header(API_KEY_HEADER);
  if (header === undefined) return undefined;
  const token = header.trim();
  return /^\S+$/.test(token) ? token : '';
}

export function authenticate(tokens: Config['tokens'], tickets?: Pick<TicketStore, 'redeem'>) {
  const known = ROLES.map((role) => ({ role, digest: digest(tokens[role]) }));

  return createMiddleware<AppEnv>(async (c, next) => {
    const bearer = bearerToken(c);
    const apiKey = apiKeyToken(c);

    if (bearer === undefined && apiKey === undefined) {
      const ticket = tickets && isWebSocketHandshake(c) ? c.req.query('ticket') : undefined;
      if (ticket === undefined) throw unauthorized((m) => m.errors.tokenRequired);
      const redeemed = tickets?.redeem(ticket, c.req.path);
      if (!redeemed) throw unauthorized((m) => m.errors.invalidTicket);
      c.set('role', redeemed.role);
      if (redeemed.language) c.set('ticketLanguage', redeemed.language);
      return next();
    }

    if (bearer === '' || apiKey === '') throw unauthorized((m) => m.errors.invalidToken);
    const token = (bearer ?? apiKey) as string;
    // Digests of equal length, compared in constant time and against every kind: neither the length of a token
    // nor how much of it was right can be measured.
    const given = digest(token);
    if (bearer !== undefined && apiKey !== undefined && !timingSafeEqual(given, digest(apiKey))) {
      throw unauthorized((m) => m.errors.conflictingTokens);
    }

    const matches = known.filter((entry) => timingSafeEqual(entry.digest, given));
    const match = matches[0];
    if (!match) throw unauthorized((m) => m.errors.invalidToken);

    c.set('role', match.role);
    return next();
  });
}

/**
 * For `createRoute({ ...allow('admin', 'panel'), … })`: only these kinds of token may call the route.
 */
export function allow(...roles: [Role, ...Role[]]) {
  const middleware = createMiddleware<AppEnv>(async (c, next) => {
    if (!roles.includes(c.get('role'))) throw forbidden((m) => m.errors.tokenNotAllowed);
    return next();
  });

  // Either scheme: OpenAPI reads the entries of `security` as alternatives.
  const security: Record<string, string[]>[] = [{ [SECURITY_SCHEME]: [] }, { [API_KEY_SCHEME]: [] }];
  return { middleware, security, 'x-roles': roles };
}
