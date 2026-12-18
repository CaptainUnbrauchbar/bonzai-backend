// The outbox to the app (AP-27): what waits for the app and why. Pure zod, no Hono; the single source for the types
// and the OpenAPI document. An entry's payload never leaves the bridge through this API.
import { z } from 'zod';
import { APP_FAILURES } from './app-failures.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-18T14:03:00Z' });

export const OUTBOX_STATES = ['pending', 'delivered', 'parked', 'expired'] as const;
/**
 * - `pending`: waits for its delivery.
 * - `delivered`: the app took it.
 * - `parked`: the app refused it for good (a 4xx other than 401, 403, 408 and 429); kept, never sent again by itself.
 * - `expired`: its time to live ran out before it went out.
 */
export type OutboxState = (typeof OUTBOX_STATES)[number];

export const OUTBOX_WORKER_STATES = ['off', 'idle', 'waiting', 'delivering', 'paused', 'stopped'] as const;
/**
 * - `off`: the app access is off; entries wait.
 * - `idle`: nothing waits.
 * - `waiting`: entries wait for their next try.
 * - `delivering`: one is on its way.
 * - `paused`: the app refused the token (401, 403); nothing goes out until it is reached again.
 * - `stopped`: the bridge is stopping.
 */
export type OutboxWorkerState = (typeof OUTBOX_WORKER_STATES)[number];

const appError = () =>
  z.object({
    code: z.enum(APP_FAILURES),
    status: z.number().int().nullable().meta({ description: "The app's HTTP status, if it answered" }),
    message: z.string().meta({ description: 'In the language of the request' }),
    at: timestamp(),
  });

export const OutboxSummarySchema = z
  .object({
    worker: z.enum(OUTBOX_WORKER_STATES).meta({
      description:
        '`off` (no app access; entries wait), `idle`, `waiting` (for the next try), `delivering`, `paused` (the ' +
        'app refused the token), `stopped`',
    }),
    pending: z.number().int().min(0).meta({ description: 'Entries waiting for their delivery' }),
    parked: z.number().int().min(0).meta({ description: 'Entries the app refused for good' }),
    expired: z.number().int().min(0).meta({ description: 'Entries dropped when their time to live ran out' }),
    oldest_pending_at: timestamp().nullable().meta({ description: 'When the oldest waiting entry was made' }),
    next_attempt_at: timestamp().nullable().meta({ description: 'When the next one is tried' }),
    last_delivered_at: timestamp().nullable(),
    paused: appError().nullable().meta({
      description:
        'Why nothing goes out: the app refused the token (`unauthorized`) or its person (`forbidden`)',
    }),
    last_error: appError().nullable().meta({
      description:
        'Why the next entry in line waits: how its last try failed; `null` when it was not tried yet',
    }),
  })
  .meta({ id: 'OutboxSummary' });
export type OutboxSummary = z.infer<typeof OutboxSummarySchema>;

export const OutboxEntrySchema = z
  .object({
    id: z.string().meta({ description: 'A UUID made by the bridge: the idempotency key the app sees' }),
    kind: z.string().meta({ description: 'What the entry is, as the bridge names it', example: 'job_event' }),
    method: z.enum(['POST', 'PUT']),
    path: z.string().meta({ description: 'The target in the app', example: '/api/bridge/events' }),
    state: z.enum(OUTBOX_STATES),
    created_at: timestamp(),
    expires_at: timestamp().nullable().meta({ description: 'Dropped when not delivered by then' }),
    attempts: z.number().int().min(0),
    next_attempt_at: timestamp().nullable().meta({ description: 'For a waiting entry' }),
    last_attempt_at: timestamp().nullable(),
    delivered_at: timestamp().nullable(),
    last_error: appError().omit({ at: true }).nullable(),
  })
  .meta({ id: 'OutboxEntry' });
export type OutboxEntry = z.infer<typeof OutboxEntrySchema>;

export const OutboxQuerySchema = z.object({
  state: z
    .enum(OUTBOX_STATES)
    .optional()
    .meta({ description: 'Only entries in this state; without one: all' }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .meta({ description: 'At most this many, newest first' }),
});

export const OutboxListSchema = z
  .object({
    summary: OutboxSummarySchema,
    entries: z.array(OutboxEntrySchema).meta({ description: 'Newest first' }),
  })
  .meta({ id: 'OutboxList' });
export type OutboxList = z.infer<typeof OutboxListSchema>;
