// The outbox in the database: the SQL for `outbox` (migrations 0009, 0010). No rules here – service.ts decides when an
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
  /** The `code` of the app's error body of the last failed try; `null` without one. */
  app_error_code: string | null;
  /** Its `message`, at most 500 characters. */
  app_error_message: string | null;
};

/** The app's own error of a failed try, as far as the outbox keeps it. */
export type OutboxAppError = { code: string; message: string };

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

    /** The next entry in line: the oldest that waits, past those of a kind `held` back. */
    head(held: readonly string[] = []): OutboxRow | null {
      if (held.length === 0)
        return db.get<OutboxRow>("SELECT * FROM outbox WHERE state = 'pending' ORDER BY seq LIMIT 1") ?? null;
      return (
        db.get<OutboxRow>(
          `SELECT * FROM outbox WHERE state = 'pending' AND kind NOT IN (${held.map(() => '?').join(', ')})
           ORDER BY seq LIMIT 1`,
          ...held,
        ) ?? null
      );
    },

    /** How many waiting entries are of a kind `held` back. */
    heldCount(held: readonly string[]): number {
      if (held.length === 0) return 0;
      return (
        db.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM outbox WHERE state = 'pending' AND kind IN (${held.map(() => '?').join(', ')})`,
          ...held,
        )?.n ?? 0
      );
    },

    /** The earliest time to live among the waiting entries. */
    nextExpiry(): string | null {
      return (
        db.get<{ at: string | null }>(
          "SELECT MIN(expires_at) AS at FROM outbox WHERE state = 'pending' AND expires_at IS NOT NULL",
        )?.at ?? null
      );
    },

    /**
     * Marks the waiting and the parked entries whose time to live has run out; returns how many. A parked one could
     * not be sent again any more, so `parked` stays the entries an admin can still send again.
     */
    expire(now: string): number {
      return db.run(
        `UPDATE outbox SET state = 'expired'
         WHERE state IN ('pending', 'parked') AND expires_at IS NOT NULL AND expires_at <= ?`,
        now,
      ).changes;
    },

    /**
     * Marks only the parked entries whose time to live has run out – never a waiting one, which may be under
     * delivery; the worker's `expire` takes those. So a look at the outbox counts a parked entry as expired at once.
     */
    expireParked(now: string): number {
      return db.run(
        `UPDATE outbox SET state = 'expired'
         WHERE state = 'parked' AND expires_at IS NOT NULL AND expires_at <= ?`,
        now,
      ).changes;
    },

    /** Marks the one parked entry `id` expired if its time to live has run out; `false` when it did not apply. */
    expireEntry(id: string, now: string): boolean {
      return (
        db.run(
          `UPDATE outbox SET state = 'expired'
           WHERE id = ? AND state = 'parked' AND expires_at IS NOT NULL AND expires_at <= ?`,
          id,
          now,
        ).changes === 1
      );
    },

    /** A delivery ends the story of its refusals: the error of an earlier try is cleared with it. */
    delivered(id: string, at: string): void {
      db.run(
        `UPDATE outbox
         SET state = 'delivered', delivered_at = ?, last_attempt_at = ?, attempts = attempts + 1,
             last_error = NULL, last_status = NULL, app_error_code = NULL, app_error_message = NULL
         WHERE id = ?`,
        at,
        at,
        id,
      );
    },

    /**
     * A try that failed: the entry waits until `next`, or is parked when `next` is `null`. `appError`: the app's own
     * error of this try, `null` without one (it replaces the one of an earlier try).
     */
    failed(
      id: string,
      at: string,
      error: AppFailure,
      status: number | null,
      next: string | null,
      appError: OutboxAppError | null = null,
    ): void {
      db.run(
        `UPDATE outbox
         SET attempts = attempts + 1, last_attempt_at = ?, last_error = ?, last_status = ?,
             app_error_code = ?, app_error_message = ?,
             next_attempt_at = COALESCE(?, next_attempt_at),
             state = CASE WHEN ? IS NULL THEN 'parked' ELSE state END
         WHERE id = ?`,
        at,
        error,
        status,
        appError?.code ?? null,
        appError?.message ?? null,
        next,
        next,
        id,
      );
    },

    /**
     * A parked entry waits again, due `now`, at its old place in the order (its `seq` stays); its attempts and the
     * error of its refusal stay until the next try. `false` when no entry under the id is parked, or its time to
     * live has run out.
     */
    retry(id: string, now: string): boolean {
      return (
        db.run(
          `UPDATE outbox SET state = 'pending', next_attempt_at = ?
           WHERE id = ? AND state = 'parked' AND (expires_at IS NULL OR expires_at > ?)`,
          now,
          id,
          now,
        ).changes === 1
      );
    },

    /** Deletes the entry `id` if it is parked; `false` when none is (unknown, or in another state). */
    dropParked(id: string): boolean {
      return db.run("DELETE FROM outbox WHERE id = ? AND state = 'parked'", id).changes === 1;
    },

    byId(id: string): OutboxRow | null {
      return db.get<OutboxRow>('SELECT * FROM outbox WHERE id = ?', id) ?? null;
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

    /**
     * Forgets delivered entries delivered before `deliveredBefore` and dropped ones whose last try (or, never tried,
     * whose making) lies before `droppedBefore` – so an entry parked again after a retry gets its full time. A
     * parked entry of a kind in `keepParked` is never pruned by age: it waits for an admin to send it again or drop it.
     */
    prune(deliveredBefore: string, droppedBefore: string, keepParked: readonly string[] = []): number {
      const kept =
        keepParked.length === 0 ? '' : ` AND kind NOT IN (${keepParked.map(() => '?').join(', ')})`;
      return db.run(
        `DELETE FROM outbox
         WHERE (state = 'delivered' AND delivered_at < ?)
            OR (state = 'expired' AND COALESCE(last_attempt_at, created_at) < ?)
            OR (state = 'parked' AND COALESCE(last_attempt_at, created_at) < ?${kept})`,
        deliveredBefore,
        droppedBefore,
        droppedBefore,
        ...keepParked,
      ).changes;
    },
  };
}
