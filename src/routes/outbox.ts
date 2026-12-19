// The outbox to the app (AP-27): what waits for the app and why, for the admin, and sending a parked entry again.
// Its summary is also part of `GET /api/app-access` (admin, panel). An entry's payload never leaves the bridge here.

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { unavailable } from '../lib/errors.ts';
import { requestMessages } from '../lib/language.ts';
import { createRouter, errorResponses, jsonContent } from '../lib/openapi.ts';
import type { Outbox, OutboxEntryView, OutboxStatus } from '../services/outbox/service.ts';
import type { ApiMessages } from '../shared/i18n/api/index.ts';
import type { Language } from '../shared/i18n/core.ts';
import {
  OutboxEntrySchema,
  OutboxIdParamSchema,
  OutboxListSchema,
  OutboxQuerySchema,
  type OutboxEntry,
  type OutboxSummary,
} from '../shared/outbox.ts';

export type OutboxRouteDeps = {
  /** `null`: no outbox (tests of other areas). */
  outbox: Outbox | null;
  defaultLanguage: Language;
};

/** The outbox's state with its texts in a language. */
export function outboxSummary(status: OutboxStatus, m: ApiMessages): OutboxSummary {
  return {
    worker: status.worker,
    pending: status.pending,
    held: status.held,
    parked: status.parked,
    expired: status.expired,
    oldest_pending_at: status.oldestPendingAt,
    next_attempt_at: status.nextAttemptAt,
    last_delivered_at: status.lastDeliveredAt,
    gate: {
      state: status.gate.state,
      reason: status.gate.reason,
      message: status.gate.reason === null ? null : m.outbox.gate[status.gate.reason],
      status: status.gate.status,
      since: status.gate.since,
      checked_at: status.gate.checkedAt,
      next_check_at: status.gate.nextCheckAt,
      app_version: status.gate.appVersion,
      contracts: status.gate.contracts,
    },
    last_error: status.lastError
      ? { ...status.lastError, message: m.spools.failures[status.lastError.code] }
      : null,
    lost: { count: status.lost.count, last_at: status.lost.lastAt, last_kind: status.lost.lastKind },
  };
}

/** An entry with the text of its last failure in a language. */
function entryOf(entry: OutboxEntryView, m: ApiMessages): OutboxEntry {
  return {
    id: entry.id,
    kind: entry.kind,
    method: entry.method,
    path: entry.path,
    state: entry.state,
    created_at: entry.created_at,
    expires_at: entry.expires_at,
    attempts: entry.attempts,
    next_attempt_at: entry.next_attempt_at,
    last_attempt_at: entry.last_attempt_at,
    delivered_at: entry.delivered_at,
    last_error: entry.last_error
      ? { code: entry.last_error, status: entry.last_status, message: m.spools.failures[entry.last_error] }
      : null,
    app_error: entry.app_error,
  };
}

export function outboxRoutes({ outbox, defaultLanguage }: OutboxRouteDeps) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/outbox',
      ...allow('admin'),
      tags: ['Outbox'],
      summary: 'What waits for the app',
      description:
        'The summary of the outbox (as in `GET /api/app-access`) and its entries, newest first: kind, target, ' +
        'state (`pending`, `delivered`, `parked`, `expired`), attempts, the next try, how the last one failed and ' +
        "the app's own error code and message of it. Never the payload. Entries are delivered one at a time in " +
        'their order, each with its id as `Idempotency-Key`; delivered ones are kept 7 days, parked (but not a parked ' +
        'usage booking) and expired ones 30 after their last try.',
      request: { query: OutboxQuerySchema },
      responses: {
        200: jsonContent(OutboxListSchema, 'The outbox'),
        400: errorResponses[400],
        503: errorResponses[503],
      },
    }),
    (c) => {
      if (!outbox) throw unavailable((m) => m.outbox.off);
      const m = requestMessages(c, defaultLanguage);
      const { state, limit } = c.req.valid('query');
      const entries = outbox.list({ state, limit }).map((entry) => entryOf(entry, m));
      return c.json({ summary: outboxSummary(outbox.status(), m), entries }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/outbox/{id}/retry',
      ...allow('admin'),
      tags: ['Outbox'],
      summary: 'Send a parked entry again',
      description:
        'For an entry the app refused for good (`parked`), once the cause is fixed: it waits again at its old ' +
        'place in the order – before the entries made after it – and goes at once, with its same id as ' +
        '`Idempotency-Key`, so the app still takes it only once. Its attempts and the error of the refusal stay ' +
        'until the next try. Only a parked entry: a waiting, delivered or expired one is 409 (a parked one whose ' +
        'time to live has run out becomes `expired`).',
      request: { params: OutboxIdParamSchema },
      responses: {
        200: jsonContent(OutboxEntrySchema, 'The entry, waiting again'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
        503: errorResponses[503],
      },
    }),
    (c) => {
      if (!outbox) throw unavailable((m) => m.outbox.off);
      const m = requestMessages(c, defaultLanguage);
      return c.json(entryOf(outbox.retry(c.req.valid('param').id), m), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/outbox/{id}',
      ...allow('admin'),
      tags: ['Outbox'],
      summary: 'Drop a parked entry',
      description:
        'Deletes an entry the app refused for good (`parked`), when nobody will send it again – a ' +
        'usage booking dropped this way is filament that is never deducted. A parked booking is otherwise kept ' +
        'until it is sent again or dropped (the other parked and the expired entries are deleted 30 days after ' +
        'their last try). Only a parked entry: a waiting, delivered or expired one is 409. Logged with its id and ' +
        'kind, never the payload.',
      request: { params: OutboxIdParamSchema },
      responses: {
        204: { description: 'The entry is deleted' },
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
        503: errorResponses[503],
      },
    }),
    (c) => {
      if (!outbox) throw unavailable((m) => m.outbox.off);
      outbox.drop(c.req.valid('param').id);
      return c.body(null, 204);
    },
  );

  return app;
}
