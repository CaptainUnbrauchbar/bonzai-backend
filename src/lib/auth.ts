// Access to /api/*: every request needs a bearer token, and every route names the kinds of token it accepts.
//
// `authenticate` runs for all of /api/* and answers 401 without a valid token. `allow(...)` belongs into the
// `createRoute` of every route: it refuses the other kinds with 403 and writes the kinds into the OpenAPI
// document (`x-roles`). A test walks that document and fails for a route without it (test/access.test.ts).
//
// A WebSocket handshake from a browser cannot carry `Authorization`. It may carry a ticket instead
// (`?ticket=…`, `src/lib/tickets.ts`): fetched over REST with a token, valid once and for its path only, and of
// the kind of the token that fetched it, so `allow(...)` decides as on any other route. Only a handshake is
// accepted with a ticket, and a header token wins over one.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { Config } from '../config.ts';
import type { AppEnv } from '../env.ts';
import type { TicketStore } from './tickets.ts';
import { ROLES, type Role } from '../shared/roles.ts';
import { forbidden, unauthorized } from './errors.ts';

/** Name of the security scheme in the OpenAPI document. */
export const SECURITY_SCHEME = 'bearer';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Whether the request asks to become a WebSocket. */
export function isWebSocketHandshake(c: Context): boolean {
  return c.req.header('Upgrade')?.toLowerCase() === 'websocket';
}

export function authenticate(tokens: Config['tokens'], tickets?: Pick<TicketStore, 'redeem'>) {
  const known = ROLES.map((role) => ({ role, digest: digest(tokens[role]) }));

  return createMiddleware<AppEnv>(async (c, next) => {
    const header = c.req.header('Authorization');
    if (header === undefined) {
      const ticket = tickets && isWebSocketHandshake(c) ? c.req.query('ticket') : undefined;
      if (ticket === undefined) throw unauthorized((m) => m.errors.tokenRequired);
      const role = tickets?.redeem(ticket, c.req.path);
      if (!role) throw unauthorized((m) => m.errors.invalidTicket);
      c.set('role', role);
      return next();
    }

    const token = /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
    if (!token) throw unauthorized((m) => m.errors.invalidToken);

    // Digests of equal length, compared in constant time and against every kind: neither the length of a token
    // nor how much of it was right can be measured.
    const given = digest(token);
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

  return { middleware, security: [{ [SECURITY_SCHEME]: [] }], 'x-roles': roles };
}
