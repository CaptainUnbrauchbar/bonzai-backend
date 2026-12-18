// Tickets for WebSockets (B5): a browser cannot send `Authorization` when it opens a WebSocket, so it fetches a
// ticket over REST with its token first and puts the ticket into the WebSocket's URL. A ticket is random, lives
// for a short time, opens one connection on the path it was issued for, and carries the kind of token that fetched
// it – so `allow(...)` decides on the WebSocket as on any route. The token itself never appears in a URL. Tickets
// live in memory only: a restart of the bridge voids them, and the client fetches a new one.
//
// A ticket also keeps the language of the request that fetched it (its `Accept-Language`): a browser's handshake
// carries the browser's languages, not the one the page shows, so the live feed takes the ticket's (AP-43 texts).

import { randomBytes } from 'node:crypto';
import type { Language } from '../shared/i18n/core.ts';
import type { Role } from '../shared/roles.ts';

/** How long a ticket is valid. Long enough for a slow phone, short enough to be worthless in a log. */
export const TICKET_TTL_MS = 30_000;
/** Tickets waiting at most; fetching more drops the oldest. */
export const TICKET_MAX = 64;

export type IssuedTicket = { ticket: string; expiresAt: number };

/** What a valid ticket stands for. */
export type RedeemedTicket = {
  /** The kind of token that fetched it. */
  role: Role;
  /** The language of the request that fetched it; `null` if none was given. */
  language: Language | null;
};

export interface TicketStore {
  /** A new ticket for `path`, for the kind of token that asked for it, in the language of that request. */
  issue(role: Role, path: string, language?: Language): IssuedTicket;
  /** What the ticket stands for if it is valid for `path`; the ticket is used up either way. */
  redeem(ticket: string, path: string): RedeemedTicket | null;
  /** Tickets issued and not yet used or expired. */
  readonly size: number;
}

export type TicketStoreOptions = { ttlMs?: number; max?: number; now?: () => number };

export function createTicketStore({
  ttlMs = TICKET_TTL_MS,
  max = TICKET_MAX,
  now = Date.now,
}: TicketStoreOptions = {}): TicketStore {
  // In the order of issue, so the first entry is the oldest.
  const tickets = new Map<
    string,
    { role: Role; path: string; expiresAt: number; language: Language | null }
  >();

  const prune = () => {
    const at = now();
    for (const [ticket, entry] of tickets) if (entry.expiresAt <= at) tickets.delete(ticket);
  };

  return {
    issue(role, path, language) {
      prune();
      while (tickets.size >= max) {
        const oldest = tickets.keys().next().value;
        if (oldest === undefined) break;
        tickets.delete(oldest);
      }
      // 256 bits, URL-safe without escaping.
      const ticket = randomBytes(32).toString('base64url');
      const expiresAt = now() + ttlMs;
      tickets.set(ticket, { role, path, expiresAt, language: language ?? null });
      return { ticket, expiresAt };
    },
    redeem(ticket, path) {
      const entry = tickets.get(ticket);
      if (!entry) return null;
      tickets.delete(ticket);
      if (entry.expiresAt <= now() || entry.path !== path) return null;
      return { role: entry.role, language: entry.language };
    },
    get size() {
      prune();
      return tickets.size;
    },
  };
}
