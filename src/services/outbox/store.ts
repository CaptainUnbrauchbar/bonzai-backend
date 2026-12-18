// The outbox in the database: the SQL for `outbox` (migration 0009). No rules here – service.ts decides when an
// entry goes out, waits, is parked or expires.

import type { Database } from '../../db/database.ts';
import type { OutboxState } from '../../shared/outbox.ts';
import type { AppFailure } from '../../shared/spools.ts';

export type OutboxRow = {
  seq: number;
  id: string;
  kind: string;
  method: 'POST' | 'PUT';
  path: string;
  payload_json: string;
  state: OutboxState;
  created_at: string;
  expires_at: string | null;
  attempts: number;
  next_attempt_at: string;
  last_attempt_at: string | null;
  last_error: AppFailure | null;
  last_status: number | null;
  delivered_at: string | null;
};

export type NewOutboxRow = Pick<
  OutboxRow,
  'id' | 'kind' | 'method' | 'path' | 'payload_json' | 'created_at' | 'expires_at' | 'next_attempt_at'
>;

export type OutboxStore = ReturnType<typeof createOutboxStore>;

export function createOutboxStore(db: Database) {
  return {
    insert(row: NewOutboxRow): void {
      db.run(
        `INSERT INTO outbox (id, kind, method, path, payload_json, created_at, expires_at, next_attempt_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.kind,
        row.method,
        row.path,
        row.payload_json,
        row.created_at,
        row.expires_at,
        row.next_attempt_at,
      );
    },

    /** The next entry in line: the oldest that waits. */
    head(): OutboxRow | null {
      return db.get<OutboxRow>("SELECT * FROM outbox WHERE state = 'pending' ORDER BY seq LIMIT 1") ?? null;
    },

    /** The earliest time to live among the waiting entries. */
    nextExpiry(): string | null {
      return (
        db.get<{ at: string | null }>(
          "SELECT MIN(expires_at) AS at FROM outbox WHERE state = 'pending' AND expires_at IS NOT NULL",
        )?.at ?? null
      );
    },

    /** Marks the waiting entries whose time to live has run out; returns how many. */
    expire(now: string): number {
      return db.run(
        "UPDATE outbox SET state = 'expired' WHERE state = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?",
        now,
      ).changes;
    },

    delivered(id: string, at: string): void {
      db.run(
        `UPDATE outbox SET state = 'delivered', delivered_at = ?, last_attempt_at = ?, attempts = attempts + 1
         WHERE id = ?`,
        at,
        at,
        id,
      );
    },

    /** A try that failed: the entry waits until `next`, or is parked when `next` is `null`. */
    failed(id: string, at: string, error: AppFailure, status: number | null, next: string | null): void {
      db.run(
        `UPDATE outbox
         SET attempts = attempts + 1, last_attempt_at = ?, last_error = ?, last_status = ?,
             next_attempt_at = COALESCE(?, next_attempt_at),
             state = CASE WHEN ? IS NULL THEN 'parked' ELSE state END
         WHERE id = ?`,
        at,
        error,
        status,
        next,
        next,
        id,
      );
    },

    /** Every waiting entry is due now (the app is reachable again). */
    dueNow(now: string): number {
      return db.run(
        "UPDATE outbox SET next_attempt_at = ? WHERE state = 'pending' AND next_attempt_at > ?",
        now,
        now,
      ).changes;
    },

    counts(): Record<OutboxState, number> {
      const counts: Record<OutboxState, number> = { pending: 0, delivered: 0, parked: 0, expired: 0 };
      for (const row of db.all<{ state: OutboxState; n: number }>(
        'SELECT state, COUNT(*) AS n FROM outbox GROUP BY state',
      ))
        counts[row.state] = row.n;
      return counts;
    },

    oldestPendingAt(): string | null {
      return (
        db.get<{ at: string | null }>("SELECT MIN(created_at) AS at FROM outbox WHERE state = 'pending'")
          ?.at ?? null
      );
    },

    lastDeliveredAt(): string | null {
      return (
        db.get<{ at: string | null }>("SELECT MAX(delivered_at) AS at FROM outbox WHERE state = 'delivered'")
          ?.at ?? null
      );
    },

    /** Newest first. */
    list(limit: number, state?: OutboxState): OutboxRow[] {
      return state === undefined
        ? db.all<OutboxRow>('SELECT * FROM outbox ORDER BY seq DESC LIMIT ?', limit)
        : db.all<OutboxRow>('SELECT * FROM outbox WHERE state = ? ORDER BY seq DESC LIMIT ?', state, limit);
    },

    /** Forgets delivered entries delivered before `deliveredBefore` and dropped ones made before `droppedBefore`. */
    prune(deliveredBefore: string, droppedBefore: string): number {
      return db.run(
        `DELETE FROM outbox
         WHERE (state = 'delivered' AND delivered_at < ?) OR (state IN ('parked', 'expired') AND created_at < ?)`,
        deliveredBefore,
        droppedBefore,
      ).changes;
    },
  };
}
