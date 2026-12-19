// The bridge â†’ app channel (contract 1, `docs/BRIDGE_APP_CHANNEL.md` of the main repository): the bodies the
// bridge sends to `/api/bridge/*` for job events, usage bookings and progress snapshots. Pure zod, no Hono. The bridge builds its
// bodies by these types, the fake app checks what it takes against them (`createFakeApp({ checkChannel: true })`),
// and the tests check the contract's examples in `test/fixtures/channel/` with them.
//
// Written from the contract, in the stricter reading wherever the app's own schemas are looser (they take any UUID
// version, fractions of a second, unknown fields, and leave `cost_eur`, `eur_per_kwh`, `print_seconds` and `energy`
// optional): the bridge sends nothing that only one of the two would take, and always sends the optional fields of
// an end event, of a notice and of a booking, `null` when unknown.

import { z } from 'zod';
import { PRINT_OUTCOMES } from '../services/queue/store.ts';

export const EVENTS_PATH = '/api/bridge/events';
export const BOOKINGS_PATH = '/api/bridge/bookings';
/** The path of a request's progress snapshot. */
export const progressPath = (requestId: number) => `/api/bridge/requests/${requestId}/progress`;

/** The limits of contract 1 (section 2): what the bridge assumes until the app's `hello` names its own. */
export const CHANNEL_LIMITS = {
  eventsPerCall: 5,
  bookingsPerCall: 10,
  /** The largest body of a call, in bytes. */
  bodyBytes: 65_536,
  /** One snapshot per request every this many seconds at most; one more at once when `state` changes. */
  progressIntervalSeconds: 30,
  /** A snapshot that is not an end state goes stale in the app this long after it arrived. */
  progressStaleSeconds: 120,
} as const;

/** The limits in force for a connection: the app's (from its `hello`) where valid, else the contract's. */
export type ChannelLimits = { -readonly [K in keyof typeof CHANNEL_LIMITS]: number };

/**
 * The field of `hello.limits` for each limit and the range the bridge accepts for it; anything outside is not
 * believed (a broken or hostile app must not make the bridge flood it or go silent) and the contract's constant
 * stays. The bridge itself sends one entry per call and small bodies, so it keeps within the first three whatever
 * they say; the progress pace follows the last two.
 */
export const HELLO_LIMIT_FIELDS = {
  eventsPerCall: { field: 'events_per_call', min: 1, max: 50 },
  bookingsPerCall: { field: 'bookings_per_call', min: 1, max: 50 },
  bodyBytes: { field: 'body_bytes', min: 1024, max: 1_048_576 },
  progressIntervalSeconds: { field: 'progress_interval_seconds', min: 5, max: 300 },
  progressStaleSeconds: { field: 'progress_stale_seconds', min: 30, max: 3600 },
} as const satisfies Record<keyof ChannelLimits, { field: string; min: number; max: number }>;

const helloLimitSchemas = Object.fromEntries(
  Object.entries(HELLO_LIMIT_FIELDS).map(([key, { min, max }]) => [key, z.number().int().min(min).max(max)]),
) as Record<keyof ChannelLimits, z.ZodNumber>;

/**
 * The limits for a connection from the `limits` of a `hello` (any value: an older app sends none). Each limit is
 * taken on its own when it is an integer in its range, else the contract's constant is used; `invalid` names the
 * fields (never their values) of a `limits` object that were missing or out of range, and is empty when the app
 * sent no `limits` at all.
 */
export function resolveChannelLimits(raw: unknown): { limits: ChannelLimits; invalid: string[] } {
  const limits: ChannelLimits = { ...CHANNEL_LIMITS };
  if (raw === undefined || raw === null) return { limits, invalid: [] };
  const source = typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const invalid: string[] = [];
  for (const key of Object.keys(HELLO_LIMIT_FIELDS) as (keyof ChannelLimits)[]) {
    const { field } = HELLO_LIMIT_FIELDS[key];
    const parsed = helloLimitSchemas[key].safeParse(source[field]);
    if (parsed.success) limits[key] = parsed.data;
    else invalid.push(field);
  }
  return { limits, invalid };
}

/** ISO 8601 in UTC with `Z`, to the second: what the bridge sends (the app also takes fractions). */
const timestamp = () =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    .meta({ description: 'ISO 8601 in UTC, to the second', example: '2026-12-18T14:03:00Z' });

/** A UUID in lower case, as the outbox makes it: the id of the entry and its `Idempotency-Key`. */
const channelId = () =>
  z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    .meta({ example: '0193e3a2-7c1e-7b3a-9d5e-2f1d3b4c5a6e' });

const positive = () => z.number().int().positive();
const count = () => z.number().int().min(0);
const share = () => z.number().min(0).max(1);

export const JOB_EVENT_TYPES = [
  'job_started',
  'job_completed',
  'job_failed',
  'job_cancelled',
  'job_outcome',
  'job_removed',
] as const;
export type JobEventType = (typeof JOB_EVENT_TYPES)[number];

/** The job of a job event: it points to a request (a job without one sends no job event). */
export const ChannelJobSchema = z.strictObject({
  id: positive(),
  request_id: positive(),
  filename: z.string().min(1).max(255),
  plate: z.number().int().min(1),
});
export type ChannelJob = z.infer<typeof ChannelJobSchema>;

/** AP-44: the energy of a print, its cost and the price it was computed with; `null` until the smart plug is built. */
export const ChannelEnergySchema = z.strictObject({
  wh: z.number().min(0),
  cost_eur: z.number().min(0).nullable(),
  eur_per_kwh: z.number().min(0).nullable(),
});
export type ChannelEnergy = z.infer<typeof ChannelEnergySchema>;

const endData = {
  /** How many other jobs of the request are queued or active when the event is written. */
  open_jobs: count(),
  print_seconds: count().nullable(),
  energy: ChannelEnergySchema.nullable(),
};

/** A job event never expires: it carries no `expires_at`. */
const jobEvent = {
  id: channelId(),
  occurred_at: timestamp(),
  job: ChannelJobSchema,
};

export const JobEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...jobEvent,
    type: z.literal('job_started'),
    /** Left out without an estimate (checklist of the contract). */
    data: z.strictObject({ estimated_seconds: count() }).optional(),
  }),
  z.strictObject({ ...jobEvent, type: z.literal('job_completed'), data: z.strictObject(endData) }),
  z.strictObject({
    ...jobEvent,
    type: z.literal('job_failed'),
    data: z.strictObject({
      ...endData,
      reason: z.string().min(1).max(64),
      printed_share: share().nullable(),
    }),
  }),
  z.strictObject({
    ...jobEvent,
    type: z.literal('job_cancelled'),
    data: z.strictObject({ ...endData, printed_share: share().nullable() }),
  }),
  z.strictObject({
    ...jobEvent,
    type: z.literal('job_outcome'),
    data: z.strictObject({ outcome: z.enum(PRINT_OUTCOMES) }),
  }),
  z.strictObject({
    ...jobEvent,
    type: z.literal('job_removed'),
    data: z.strictObject({ open_jobs: count() }),
  }),
]);
export type JobEvent = z.infer<typeof JobEventSchema>;

export const NOTICE_TYPES = ['print_finished', 'print_failed', 'print_paused', 'hms_error'] as const;
export type NoticeType = (typeof NOTICE_TYPES)[number];

/** Why the printer paused, as far as the bridge can tell (section 4.3). */
export const PAUSE_CAUSES = ['filament_runout', 'filament_change', 'error', 'user', 'unknown'] as const;
export type PauseCause = (typeof PAUSE_CAUSES)[number];

/** Why a print failed, as far as the printer named it (the bridge's addition to section 4.3). */
export const FAILURE_CAUSES = ['filament_runout', 'error', 'unknown'] as const;
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/** How long a notice is worth anything after it happened (`expires_at` = `occurred_at` + this; section 4.3). */
export const NOTICE_TTL_MS: Record<NoticeType, number> = {
  print_finished: 6 * 60 * 60 * 1000,
  print_failed: 6 * 60 * 60 * 1000,
  print_paused: 60 * 60 * 1000,
  hms_error: 60 * 60 * 1000,
};

/** The job of a notice: a queue job, which may have no request. A print without a job sends `null`. */
export const NoticeJobSchema = z.strictObject({
  id: positive(),
  request_id: positive().nullable(),
  filename: z.string().min(1).max(255),
  plate: z.number().int().min(1),
});
export type NoticeJob = z.infer<typeof NoticeJobSchema>;

/** A notice expires; the bridge always names its job, `null` for a print without one. */
const notice = {
  id: channelId(),
  occurred_at: timestamp(),
  expires_at: timestamp(),
  job: NoticeJobSchema.nullable(),
};

/** The catalogue's text of a code in both languages; `null` when it has none. */
const noticeMessage = () =>
  z.strictObject({ en: z.string().min(1).max(500), de: z.string().min(1).max(500) }).nullable();

export const NoticeSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...notice,
    type: z.literal('print_finished'),
    /** What was printed when there is no job (the printer's name of the print); `null` with a job. */
    data: z.strictObject({ name: z.string().min(1).max(255).nullable() }),
  }),
  z.strictObject({
    ...notice,
    type: z.literal('print_failed'),
    data: z.strictObject({
      reason: z.enum(FAILURE_CAUSES),
      /** The printer's `print_error` at the failure; `null` when it reports none. */
      print_error: positive().nullable(),
      /** The text of `print_error`, else of the HMS error that stopped the print. */
      message: noticeMessage(),
      /** What was printed when there is no job; `null` with a job. */
      name: z.string().min(1).max(255).nullable(),
    }),
  }),
  z.strictObject({
    ...notice,
    type: z.literal('print_paused'),
    data: z.strictObject({
      /** Never `user`: the bridge sends no pause a person made. */
      cause: z.enum(PAUSE_CAUSES),
      /** The printer's `print_error` at the pause; `null` when it reports none. */
      print_error: positive().nullable(),
      /**
       * The text of `print_error`, else of the HMS error that explains the pause: the bridge's addition, which it
       * always sends; optional, so that the contract's example without it fits.
       */
      message: noticeMessage().optional(),
    }),
  }),
  z.strictObject({
    ...notice,
    type: z.literal('hms_error'),
    data: z.strictObject({
      code: z
        .string()
        .regex(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/)
        .max(40),
      /** The text of the bridge's HMS catalogue in both languages; `null` when it has none. */
      message: noticeMessage(),
    }),
  }),
]);
export type Notice = z.infer<typeof NoticeSchema>;

/** Every event the bridge sends: a job event or a notice. */
export const ChannelEventSchema = z.union([JobEventSchema, NoticeSchema]);
export type ChannelEvent = z.infer<typeof ChannelEventSchema>;

/** The body of `POST /api/bridge/events`: the outbox sends one event per call. */
export const EventsBodySchema = z.strictObject({
  events: z.array(ChannelEventSchema).min(1).max(CHANNEL_LIMITS.eventsPerCall),
});
export type EventsBody = z.infer<typeof EventsBodySchema>;

export const PROGRESS_STATES = [
  'preparing',
  'printing',
  'paused',
  'finished',
  'failed',
  'cancelled',
] as const;
export type ProgressState = (typeof PROGRESS_STATES)[number];
/** The end of a job: such a snapshot never goes stale in the app. */
export const PROGRESS_END_STATES: readonly ProgressState[] = ['finished', 'failed', 'cancelled'];

/**
 * The body of `PUT /api/bridge/requests/{request_id}/progress`: every field is required, an unknown value is
 * `null`, never 0. Nothing else about the printer: no name, no address, no camera, no temperatures.
 */
export const ProgressBodySchema = z.strictObject({
  job_id: positive(),
  state: z.enum(PROGRESS_STATES),
  percent: z.number().int().min(0).max(100).nullable(),
  layer: count().nullable(),
  total_layers: count().nullable(),
  remaining_minutes: count().nullable(),
  expected_end_at: timestamp().nullable(),
  captured_at: timestamp(),
});
export type ProgressBody = z.infer<typeof ProgressBodySchema>;

/** The app's answer to a snapshot; other fields are kept but not looked at. */
export const ProgressAnswerSchema = z.looseObject({
  stored: z.boolean(),
  reason: z.string().optional(),
});
export type ProgressAnswer = z.infer<typeof ProgressAnswerSchema>;

export const BOOKING_CAUSES = ['completed', 'failed', 'cancelled'] as const;
export type BookingCause = (typeof BOOKING_CAUSES)[number];

/** The most a booking may take (contract, section 5). */
export const MAX_BOOKING_GRAMS = 10_000;

/** Which filament of the file a booking is for; shown in the app where there is no spool. */
export const BookingFilamentSchema = z.strictObject({
  index: z.number().int().min(1),
  material: z.string().min(1).max(50).nullable(),
  color_hex: z
    .string()
    .regex(/^#[0-9A-F]{6}$/)
    .nullable(),
});

/** The slot the filament came from (the external spool is 255 / 254). */
export const BookingSlotSchema = z.strictObject({
  ams_id: z.number().int().min(0).max(255),
  tray_id: z.number().int().min(0).max(254),
});

/**
 * One booking: what a print took of one filament, for the spool assigned to its slot at the start (`null`: none
 * was). The bridge always sends the optional fields, `null` when unknown.
 */
export const BookingSchema = z.strictObject({
  id: channelId(),
  job_id: positive(),
  request_id: positive().nullable(),
  spool_id: positive().nullable(),
  grams: z.number().positive().max(MAX_BOOKING_GRAMS),
  occurred_at: timestamp(),
  cause: z.enum(BOOKING_CAUSES),
  share: share().nullable(),
  filament: BookingFilamentSchema.nullable(),
  slot: BookingSlotSchema.nullable(),
});
export type Booking = z.infer<typeof BookingSchema>;

/** The body of `POST /api/bridge/bookings`: the outbox sends one booking per call. */
export const BookingsBodySchema = z.strictObject({
  bookings: z.array(BookingSchema).min(1).max(CHANNEL_LIMITS.bookingsPerCall),
});
export type BookingsBody = z.infer<typeof BookingsBodySchema>;

export const BOOKING_RESULTS = ['booked', 'unassigned', 'spool_missing'] as const;
export type BookingResult = (typeof BOOKING_RESULTS)[number];

/**
 * The app's answer to a call of bookings, as far as the bridge reads it: per booking its result and, for `booked`,
 * what is left on the spool. Other fields are kept but not looked at; a result the bridge does not know is skipped.
 */
export const BookingsAnswerSchema = z.looseObject({
  results: z.array(
    z.looseObject({
      id: z.string(),
      result: z.string(),
      duplicate: z.boolean().optional(),
      spool: z
        .looseObject({ id: z.number().int().positive(), remaining_g: z.number().min(0) })
        .nullable()
        .optional(),
    }),
  ),
});
export type BookingsAnswer = z.infer<typeof BookingsAnswerSchema>;
