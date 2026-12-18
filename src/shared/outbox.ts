// The outbox to the app (AP-27): what waits for the app and why. Pure zod, no Hono; the single source for the types
// and the OpenAPI document. An entry's payload never leaves the bridge through this API.
import { z } from 'zod';
import { APP_FAILURES } from './app-failures.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-18T14:03:00Z' });

export const OUTBOX_STATES = ['pending', 'delivered', 'parked', 'expired'] as const;
/**
 * - `pending`: waits for its delivery.
 * - `delivered`: the app took it.
 * - `parked`: the app refused it for good (a 4xx other than 401, 403, 404, 408 and 429); kept, never sent again by
 *   itself – an admin can send it again (`POST /api/outbox/{id}/retry`).
 * - `expired`: its time to live ran out before it went out (a parked one's too: it cannot be sent again).
 */
export type OutboxState = (typeof OUTBOX_STATES)[number];

export const OUTBOX_WORKER_STATES = [
  'off',
  'checking',
  'idle',
  'waiting',
  'delivering',
  'paused',
  'stopped',
] as const;
/**
 * - `off`: the app access is off; entries wait.
 * - `checking`: the app's `hello` is asked (for the first waiting entry after the start, after 401, 403 or 404).
 * - `idle`: nothing waits.
 * - `waiting`: entries wait for their next try.
 * - `delivering`: one is on its way.
 * - `paused`: the gate is closed (`gate.reason`); nothing goes out, nothing is parked.
 * - `stopped`: the bridge is stopping.
 */
export type OutboxWorkerState = (typeof OUTBOX_WORKER_STATES)[number];

export const OUTBOX_GATE_STATES = ['unchecked', 'open', 'closed'] as const;
/** Whether the app speaks the bridge's contract of the channel, as its `GET /api/bridge/hello` said. */
export type OutboxGateState = (typeof OUTBOX_GATE_STATES)[number];

export const OUTBOX_GATE_REASONS = [
  'no_endpoints',
  'contract',
  'invalid_answer',
  'unauthorized',
  'forbidden',
  'unreachable',
] as const;
/**
 * Why the gate is closed (it is asked again only while entries wait):
 * - `no_endpoints`: 404 – an app from before the contract (or another `APP_URL`); `hello` again in an hour.
 * - `contract`: the app does not list the bridge's contract; again in an hour.
 * - `invalid_answer`: a `hello` the bridge cannot read; again in an hour.
 * - `unauthorized`, `forbidden`: 401, 403 – the token; again in 15 min or once the app is reached.
 * - `unreachable`: no answer, a time-out, 5xx, 408, 429; again after the growing delay or once the app is reached.
 */
export type OutboxGateReason = (typeof OUTBOX_GATE_REASONS)[number];

export const OutboxGateSchema = z
  .object({
    state: z.enum(OUTBOX_GATE_STATES).meta({
      description:
        "`open`: the app's `hello` lists the bridge's contract, entries are delivered. `closed`: nothing is " +
        'delivered and nothing parked (`reason`). `unchecked`: not asked yet since the start (it is asked once an ' +
        'entry waits)',
    }),
    reason: z
      .enum(OUTBOX_GATE_REASONS)
      .nullable()
      .meta({
        description:
          '`no_endpoints` (404: an app from before the contract), `contract` (another contract), `invalid_answer`, ' +
          '`unauthorized`, `forbidden`, `unreachable`; `null` unless closed',
      }),
    message: z
      .string()
      .nullable()
      .meta({ description: 'Why, in the language of the request; `null` unless closed' }),
    status: z.number().int().nullable().meta({ description: "The app's HTTP status that closed it" }),
    since: timestamp().meta({ description: 'Since when it has its state' }),
    checked_at: timestamp().nullable().meta({ description: 'When `hello` last answered' }),
    next_check_at: timestamp()
      .nullable()
      .meta({ description: 'When `hello` is asked next; `null` while open and while nothing waits' }),
    app_version: z.string().nullable().meta({ description: 'As the last `hello` named it' }),
    contracts: z.array(z.number().int()).nullable().meta({ description: 'The contracts the app speaks' }),
  })
  .meta({ id: 'OutboxGate' });
export type OutboxGate = z.infer<typeof OutboxGateSchema>;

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
        '`off` (no app access; entries wait), `checking` (asking the app’s `hello`), `idle`, `waiting` (for the ' +
        'next try), `delivering`, `paused` (the gate is closed, see `gate`), `stopped`',
    }),
    pending: z.number().int().min(0).meta({ description: 'Entries waiting for their delivery' }),
    held: z
      .number()
      .int()
      .min(0)
      .meta({
        description:
          'Of the waiting entries, those held back and not sent: the usage bookings while `APP_SEND_BOOKINGS` is off. ' +
          'They go once the switch is on again',
      }),
    parked: z
      .number()
      .int()
      .min(0)
      .meta({
        description:
          'Entries the app refused for good that an admin can send again (`POST /api/outbox/{id}/retry`): the ' +
          'count for a hint',
      }),
    expired: z.number().int().min(0).meta({ description: 'Entries dropped when their time to live ran out' }),
    oldest_pending_at: timestamp().nullable().meta({ description: 'When the oldest waiting entry was made' }),
    next_attempt_at: timestamp().nullable().meta({ description: 'When the next one is tried' }),
    last_delivered_at: timestamp().nullable(),
    gate: OutboxGateSchema,
    last_error: appError().nullable().meta({
      description:
        'Why the next entry in line waits: how its last try failed; `null` when it was not tried yet',
    }),
    lost: z
      .object({
        count: z.number().int().min(0),
        last_at: timestamp().nullable(),
        last_kind: z.string().nullable().meta({ example: 'job_completed' }),
      })
      .meta({
        description:
          'Entries that could not be written since the bridge started – a job event whose change was kept ' +
          'without it, so the app never hears of it: how many, when the last one was and its kind. Counted in ' +
          'memory, from 0 after every start; each run of them is also a line in the log',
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
    app_error: z
      .object({
        code: z.string().meta({ example: 'validation_error' }),
        message: z
          .string()
          .meta({ description: 'As the app sent it, in its language; at most 500 characters' }),
      })
      .nullable()
      .meta({
        description:
          "The app's own error of the last failed try (its error body's `code` and `message`), such as why it " +
          'refused a parked entry; `null` without one',
      }),
  })
  .meta({ id: 'OutboxEntry' });

/** An entry's id: a UUID in lower case, as the bridge makes it. */
export const OutboxIdParamSchema = z.object({
  id: z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    .meta({
      description: "The entry's id (`GET /api/outbox`)",
      example: '0f8fad5b-d9cb-469f-a165-70867728950e',
    }),
});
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
