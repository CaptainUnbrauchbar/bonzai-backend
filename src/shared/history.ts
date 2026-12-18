// The print records (AP-27): one per print, of a queue job or of a print started at the printer's screen. Pure zod,
// no Hono; the single source for the types and the OpenAPI document. JSON in snake_case.
import { z } from 'zod';
import { FAILURE_REASONS } from '../services/queue/machine.ts';
import { PRINT_OUTCOMES } from '../services/queue/store.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-18T14:03:00Z' });

export const PRINT_RESULTS = ['completed', 'failed', 'cancelled'] as const;
/** How a print ended. */
export type PrintResult = (typeof PRINT_RESULTS)[number];

export const PRINT_SOURCES = ['queue', 'printer'] as const;
/** `queue`: a job of the queue. `printer`: a print started at the printer's screen, without a job. */
export type PrintSource = (typeof PRINT_SOURCES)[number];

export const RecordFilamentSchema = z
  .object({
    filament_id: z
      .number()
      .int()
      .min(1)
      .meta({ description: '1-based filament of the file (`slice_info.config`)' }),
    type: z.string().meta({ example: 'PLA' }),
    color_hex: z.string().nullable().meta({ example: '#FFFFFF' }),
    grams: z.number().min(0).nullable().meta({
      description: "The slicer's estimate for the whole print, in g; `null` when the file has none",
    }),
    meters: z.number().min(0).nullable().meta({ description: "The slicer's estimate, in m" }),
    slot: z
      .object({
        ams_id: z.number().int().min(0).max(255),
        tray_id: z.number().int().min(0).max(254),
      })
      .nullable()
      .meta({
        description:
          'The slot the start fed this filament from (the external holder is 255/254); `null` when not mapped',
      }),
    spool_id: z.number().int().positive().nullable().meta({
      description: 'The spool of the app assigned to that slot when the print started; `null` when none was',
    }),
    spool_name: z
      .string()
      .nullable()
      .meta({ description: 'Its name in the copy at the start', example: 'PLA Basic White' }),
  })
  .meta({ id: 'RecordFilament' });
export type RecordFilament = z.infer<typeof RecordFilamentSchema>;

export const PrintRecordSchema = z
  .object({
    id: z.number().int().positive(),
    source: z.enum(PRINT_SOURCES).meta({
      description:
        '`queue`: a job of the queue. `printer`: started at the printer’s screen; no job, no file data',
    }),
    job_id: z.number().int().positive().nullable().meta({
      description: 'The job of the queue; it may have been deleted since. `null` for a print from the screen',
    }),
    request_id: z
      .number()
      .int()
      .nullable()
      .meta({ description: 'The request in the app the job belongs to' }),
    file_name: z.string().nullable().meta({ example: 'bracket.gcode.3mf' }),
    plate: z.number().int().min(1).nullable(),
    sent_at: timestamp().nullable().meta({
      description:
        'When the start command went out; `null` for a job that never got that far, and from the screen',
    }),
    started_at: timestamp().nullable().meta({ description: 'When the printer showed the print' }),
    finished_at: timestamp().nullable().meta({ description: 'When it ended; `null` while it runs' }),
    duration_s: z.number().int().min(0).nullable().meta({
      description:
        'From `started_at` to `finished_at`, in seconds; `null` while it runs or when it never began',
    }),
    result: z.enum(PRINT_RESULTS).nullable().meta({ description: '`null` while it runs' }),
    failure_reason: z.enum(FAILURE_REASONS).nullable().meta({ description: 'Why a failed print failed' }),
    start_timed_out_at: timestamp()
      .nullable()
      .meta({
        description:
          'When the queue gave up on the start (the job ended `FAILED`, `start_timeout`). If the printer showed the ' +
          'print afterwards all the same, the record followed it on, and `result` says how the print really ended ' +
          '(the job keeps `start_timeout`); otherwise `result` is `failed` with `start_timeout` too',
      }),
    outcome: z.enum(PRINT_OUTCOMES).nullable().meta({
      description:
        'What a person said with the plate confirmation: `good` or `bad`; `null` until then (addition 4)',
    }),
    outcome_at: timestamp().nullable(),
    progress_percent: z.number().int().min(0).max(100).nullable().meta({
      description: 'How far it got: the last progress reported while it ran (100 for a completed print)',
    }),
    layer_current: z.number().int().min(0).nullable(),
    layer_total: z.number().int().min(0).nullable(),
    estimated_time_s: z.number().int().min(0).nullable().meta({ description: "The slicer's estimate" }),
    weight_grams: z
      .number()
      .min(0)
      .nullable()
      .meta({ description: "The slicer's estimate for all filaments" }),
    filaments: z.array(RecordFilamentSchema).meta({
      description:
        'Per filament of the file its estimate and the slot and spool at the start; empty from the screen',
    }),
    energy_wh: z
      .number()
      .min(0)
      .nullable()
      .meta({ description: 'Energy of the print (AP-44); `null` until measured' }),
    price_per_kwh: z
      .number()
      .min(0)
      .nullable()
      .meta({ description: 'The price per kWh the record was costed with (AP-44)' }),
  })
  .meta({ id: 'PrintRecord' });
export type PrintRecord = z.infer<typeof PrintRecordSchema>;

export const HistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50).meta({ description: 'At most this many' }),
  before: z.coerce.number().int().positive().optional().meta({
    description: 'Only records older than this one (its `id`): the `next_before` of the page before',
  }),
});

export const HistoryPageSchema = z
  .object({
    records: z.array(PrintRecordSchema).meta({ description: 'Newest first' }),
    next_before: z.number().int().positive().nullable().meta({
      description: 'Pass as `before` for the next, older page; `null` when there is none',
    }),
  })
  .meta({ id: 'HistoryPage' });
export type HistoryPage = z.infer<typeof HistoryPageSchema>;
