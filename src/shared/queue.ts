// Machine queue and plate API schemas (AP-22). Pure zod, no Hono; single source for validation, types and
// the OpenAPI document. JSON is snake_case; internal filesystem paths (`file_path`, `thumbnail_path`) never leave
// the bridge.
import { z } from 'zod';
import {
  FAILURE_REASONS,
  HOLD_REASONS,
  JOB_STATUSES,
  PLATE_STATES,
  PREFLIGHT_STATES,
  WAIT_REASONS,
} from '../services/queue/machine.ts';
import { MOVES } from '../services/queue/service.ts';
import { PRINT_OUTCOMES } from '../services/queue/store.ts';
import { JobPrintOptionsSchema } from './control.ts';
import { PlateTypeSchema } from './plate.ts';
import { HmsCodeSchema } from './printer.ts';
import { FilamentTargetSchema, JobPreflightResultSchema, ManualFilamentMappingSchema } from './preflight.ts';
import { ErrorResponseSchema } from './schemas.ts';
import { ParsedFilamentSchema, ParsedObjectSchema } from './threemf.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-17T14:03:00Z' });

export const PlateStatusSchema = z
  .object({
    state: z.enum(PLATE_STATES).meta({
      description:
        '`clear` only after a person confirmed the plate empty; `occupied` from the start of a print on; ' +
        '`unknown` after a start of the bridge and whenever the bridge lost track. See docs/QUEUE.md',
    }),
    since: timestamp().meta({ description: 'Since when the plate has had this state, ISO 8601 in UTC' }),
    type: PlateTypeSchema.nullable().meta({
      description:
        'Which build plate lies on the bed, as set by a person (B16); `null` until set. Survives restarts; ' +
        'changing it never touches `state`.',
    }),
    last_job_id: z
      .number()
      .int()
      .min(1)
      .nullable()
      .meta({
        description:
          'Job whose print is or was last on the plate (asked about `outcome` when confirming); `null` when ' +
          'no queue job was on the plate',
      }),
  })
  .meta({ id: 'PlateStatus' });
export type PlateStatus = z.infer<typeof PlateStatusSchema>;

export const ConfirmPlateRequestSchema = z
  .object({
    outcome: z.enum(PRINT_OUTCOMES).optional().meta({
      description: 'Optional outcome of the print that was on the plate: `good` or `bad` (addition 4)',
    }),
  })
  .meta({ id: 'ConfirmPlateRequest' });
export type ConfirmPlateRequest = z.infer<typeof ConfirmPlateRequestSchema>;

export const SetPlateTypeRequestSchema = z
  .object({
    type: PlateTypeSchema.nullable().meta({
      description: 'Canonical build plate type on the bed, or `null` to clear it',
    }),
  })
  .meta({ id: 'SetPlateTypeRequest' });
export type SetPlateTypeRequest = z.infer<typeof SetPlateTypeRequestSchema>;

/** The printer's reason a print failed, kept with the job (to-do `job-print-error-code`). */
export const JobPrintErrorSchema = z
  .object({
    code: z.number().int().min(1).meta({
      description:
        "The printer's `print_error` as a number (e.g. `50348044`), the same as `GET /api/printer`'s",
      example: 50348044,
    }),
    hex: z
      .string()
      .regex(/^[0-9A-F]{8}$/)
      .meta({
        description:
          "The same code as the printer's lists show it, 8 hex digits (`code` 50348044 is `0300400C`)",
        example: '0300400C',
      }),
    message: z
      .string()
      .nullable()
      .meta({
        description:
          'What the code means, in the language of the request (`Accept-Language`), English when the catalogue has ' +
          'no German text. `null` when the bridge has no text for the code (no HMS catalogue installed): show ' +
          '`hex` alone then, never nothing',
      }),
    hms: z.array(HmsCodeSchema.pick({ code: true }).extend({ message: z.string().nullable() })).meta({
      description:
        'The active HMS entries of the printer at the moment the code was last seen, each with its text (`null` ' +
        'without one); empty when the printer showed none. Texts as in `message`',
    }),
  })
  .meta({ id: 'JobPrintError' });
export type JobPrintError = z.infer<typeof JobPrintErrorSchema>;

export const JobSchema = z
  .object({
    id: z.number().int().min(1),
    request_id: z
      .number()
      .int()
      .min(1)
      .nullable()
      .meta({ description: 'Linked print request id in `bruno-workshop`, if any' }),
    filename: z.string().meta({ description: 'Original file name', example: 'bracket.gcode.3mf' }),
    plate: z.number().int().min(1).meta({ description: '1-based plate number inside the file', example: 1 }),
    status: z.enum(JOB_STATUSES),
    queue_position: z
      .number()
      .int()
      .min(1)
      .nullable()
      .meta({ description: '1-based position among queued jobs without gaps; `null` when not `QUEUED`' }),
    on_hold: z.boolean().meta({ description: 'Every new job starts on hold until a person releases it' }),
    preflight: z.enum(PREFLIGHT_STATES),
    preflight_result: JobPreflightResultSchema.nullable().meta({
      description:
        'The last pre-flight of the job in full: blockers and warnings with their texts in the language ' +
        'of the request, the filament mapping and when it ran. `null` until a pre-flight ran (and for jobs ' +
        'stored before the bridge kept it). The release pre-flight (`phase: release`) runs at the slicer upload, ' +
        '`POST /api/jobs/{id}/preflight` and `POST /api/jobs/{id}/release`; the one right before the start ' +
        '(`phase: start`) is kept here when it put the job back on hold (`hold_reason`)',
    }),
    preflight_fingerprint: z.string().meta({
      description:
        'A short value that stands for what a release would start: the filament mapping of `preflight_result`, ' +
        'what each mapped slot held (material, colour, the tag’s spool id) and its warnings. Send it with ' +
        '`POST /api/jobs/{id}/release` as the one the person was shown: the release is refused (409) when the ' +
        'fresh pre-flight maps the filaments differently, finds another spool in a mapped slot or has a warning ' +
        'that is not in it. A fingerprint of the content, not a time: a re-check that changes nothing keeps it, ' +
        'and a warning that went away does not count. Opaque: copy it, never build it',
      example: '3fa29c1b07.5d1e08a4c2.9b0c2d4e11',
    }),
    hold_reason: z
      .enum(HOLD_REASONS)
      .nullable()
      .meta({
        description:
          'Why the bridge put the job back on hold: its start failed before the start command was sent, or a ' +
          'release pre-flight (the automatic re-check or `POST /api/jobs/{id}/preflight`) took its release ' +
          'back; nothing was started and the plate stays clear. `upload_failed`: the file did not reach the USB ' +
          'stick; `preflight_blocked`: the pre-flight right before the start, or the re-check of a released ' +
          'job, is blocked (see `preflight_result`); `mapping_changed`: it maps the filaments differently from ' +
          'the released mapping; `start_refused`: the bridge refused the start for another reason. A job that ' +
          'was on hold already keeps its reason, or none. Nothing is tried again by itself; a release clears ' +
          'it. `null` otherwise',
      }),
    cancel_requested: z.boolean().meta({
      description:
        'True after a person asked to cancel an active print that is still stopping on the printer',
    }),
    failure_reason: z.enum(FAILURE_REASONS).nullable(),
    print_error: JobPrintErrorSchema.nullable().meta({
      description:
        "The printer's own reason the print failed: the last non-zero `print_error` of the job's print (the one " +
        'nearest to the failure) with the HMS entries active then. The printer clears its code a few seconds ' +
        'after a failure, so this is the one place that still names it later. Only a `FAILED` job has one, and ' +
        'only when the printer reported a code during its print (a job that failed for a bridge-side reason, ' +
        'such as `start_timeout`, has `null`); `null` for every other job and for jobs before this field ' +
        'existed. Added after the first release of the job answer: readers that do not know it ignore it',
    }),
    outcome: z.enum(PRINT_OUTCOMES).nullable(),
    requeued_from: z.number().int().min(1).nullable(),
    has_thumbnail: z.boolean().meta({
      description: 'True when `GET /api/jobs/{id}/thumbnail` serves a PNG preview for this job',
    }),
    filament_overrides: z.array(ManualFilamentMappingSchema).meta({
      description:
        'The slots a person chose by hand, per filament of the file; every pre-flight of the job (release, start, ' +
        'the automatic re-check) maps those filaments there and the others automatically. Empty: all automatic. ' +
        'Set with `PATCH /api/jobs/{id}` while the job is on hold',
    }),
    print_options: JobPrintOptionsSchema.meta({
      description:
        'How the printer prepares the print (`project_file`); set with `PATCH /api/jobs/{id}` on hold',
    }),
    power_off_after: z.boolean().meta({
      description:
        "Power off after the print: when the job ends `COMPLETED`, the bridge switches the printer's smart plug " +
        'off once the nozzle is below 50 °C (at most 15 min after the end) – not after `FAILED` or `CANCELLED`, and ' +
        'not while another job is active or a released one waits. Set at the release (`power_off_after` in its ' +
        'body) or with `PUT /api/jobs/{id}/power-off-after` until the job ends. Without a plug it does nothing: ' +
        'clients show the switch only when `GET /api/plug` says `configured`',
    }),
    has_file: z.boolean().meta({
      description:
        "True while the job's `.gcode.3mf` is stored on the bridge. The bridge keeps the files of queued and " +
        'active jobs, and of the newest ended jobs within a size cap (`ENDED_JOB_FILES_KEEP`, default 100; ' +
        '`ENDED_JOB_FILES_MAX_GIB`, default 20); an older ended job keeps its row and thumbnail but loses its ' +
        'file, and then cannot be queued again (`POST /api/jobs/{id}/requeue` answers 409). Upload the file again ' +
        'to print it',
    }),
    estimated_time_s: z.number().int().min(0).nullable(),
    weight_grams: z.number().min(0).nullable(),
    plate_type: z.string().nullable().meta({
      description: 'Required build plate type parsed from the file; `null` when unknown',
    }),
    nozzle_diameter: z.number().positive().nullable(),
    printer_model_id: z.string().nullable(),
    printer_model: z.string().nullable(),
    md5: z.string().nullable(),
    filaments: z.array(ParsedFilamentSchema),
    objects: z.array(ParsedObjectSchema),
    created_at: timestamp(),
    updated_at: timestamp(),
    started_at: timestamp().nullable(),
    finished_at: timestamp().nullable(),
  })
  .meta({ id: 'Job' });
export type Job = z.infer<typeof JobSchema>;

/** How many ended jobs a list shows unless the request asks for another number (`ended`). */
export const DEFAULT_ENDED_JOBS = 50;
/** The most ended jobs a list shows on request. */
export const MAX_ENDED_JOBS = 1000;

const endedTotal = () =>
  z
    .number()
    .int()
    .min(0)
    .meta({
      description:
        'How many ended jobs there are in all; `jobs` holds only the newest of them (`ended`, default ' +
        `${DEFAULT_ENDED_JOBS})`,
    });

/** The query of the job lists: how many of the ended jobs, the newest. */
export const JobListQuerySchema = z.object({
  ended: z.coerce
    .number()
    .int()
    .min(0)
    .max(MAX_ENDED_JOBS)
    .optional()
    .meta({
      description:
        `How many of the ended jobs (newest first) the list holds, 0 to ${MAX_ENDED_JOBS}; default ` +
        `${DEFAULT_ENDED_JOBS} (also when empty). The active and the queued jobs are always all there, and so is ` +
        'the job whose print is on the plate (`plate.last_job_id`). The whole history of prints is ' +
        '`GET /api/history`',
    }),
});

export const JobListSchema = z
  .object({
    jobs: z.array(JobSchema),
    ended_total: endedTotal(),
  })
  .meta({ id: 'JobList' });
export type JobList = z.infer<typeof JobListSchema>;

// Strict: a misspelt key is refused (400), never read as "no value" and so as the old rule.
export const ReleaseJobRequestSchema = z
  .strictObject({
    preflight_fingerprint: z
      .string()
      .min(1)
      .max(400)
      .optional()
      .meta({
        description:
          'The job’s `preflight_fingerprint` as the person was shown it. Given, the job is released only while ' +
          'the fresh pre-flight still stands for it; left out, the release behaves as before (only a mapping that ' +
          'changed with this very check is refused)',
      }),
    power_off_after: z
      .boolean()
      .optional()
      .meta({
        description:
          "Power off after the print (the job's `power_off_after`), set with the release; left out: unchanged. " +
          'Kept only when the job is released',
      }),
    acknowledge_runout: z
      .boolean()
      .optional()
      .meta({
        description:
          'The run-out prompt (to-do `release-runout-prompt`). `false`: the client shows the prompt – a release ' +
          'whose job is expected to empty a spool (`runout`) is refused with 409 and the forecast, nothing ' +
          'released. `true`: the person saw the prompt and releases anyway. Left out (a client before the ' +
          'prompt): released as before, never refused for a forecast. A forecast never blocks a job',
      }),
  })
  .meta({ id: 'ReleaseJobRequest' });
export type ReleaseJobRequest = z.infer<typeof ReleaseJobRequestSchema>;

/**
 * A spool a job is expected to empty (to-do `release-runout-prompt`): what is known to be left on it against the
 * grams the queue takes from its slot up to and with this job. Never a blocker.
 */
export const RunoutForecastSchema = z
  .object({
    target: FilamentTargetSchema,
    remaining_grams: z.number().min(0).meta({
      description:
        "What is left on the slot's spool: the copy of the app's spools, else a Bambu spool's own estimate",
    }),
    needed_grams: z.number().min(0).meta({
      description: 'What this job takes from the slot, all its filaments mapped there together',
    }),
    ahead_grams: z
      .number()
      .min(0)
      .meta({
        description:
          'What the jobs before it take from the same slot: the active job (its whole grams against the copy, ' +
          'which books a print only when it ends; its unprinted part against the Bambu estimate) and every queued ' +
          'job ahead of it in the queue, released or on hold',
      }),
    estimated: z.boolean().meta({
      description: "`true` when `remaining_grams` is a Bambu spool's own estimate, not the copy's weight",
    }),
  })
  .meta({ id: 'RunoutForecast' });
export type RunoutForecast = z.infer<typeof RunoutForecastSchema>;

/** The 409 of a release whose pre-flight no longer stands for what was shown: the error and the job as it is now. */
export const ReleaseConflictSchema = ErrorResponseSchema.extend({
  job: JobSchema.optional().meta({
    description:
      'With a release refused because the fresh pre-flight maps the filaments differently, or has a new ' +
      'warning: the job with that result and its new `preflight_fingerprint`, so that the client shows it at once',
  }),
  runout: z
    .array(RunoutForecastSchema)
    .optional()
    .meta({
      description:
        'With a release refused for the run-out prompt (`acknowledge_runout: false`, `details` path ' +
        '`queue.runout_unacknowledged`): each spool the job is expected to empty. Release again with ' +
        '`acknowledge_runout: true` once the person confirmed',
    }),
}).meta({ id: 'ReleaseConflict' });
export type ReleaseConflict = z.infer<typeof ReleaseConflictSchema>;

// Strict: a misspelt key is refused, never read as "leave it as it is".
export const EditJobRequestSchema = z
  .strictObject({
    filament_overrides: z
      .array(ManualFilamentMappingSchema)
      .max(32)
      .nullable()
      .optional()
      .meta({
        description:
          'The slots chosen by hand, replacing the ones there were: each a used filament of the file at most once. ' +
          '`null` or `[]`: every filament automatic again. Left out: unchanged',
      }),
    print_options: JobPrintOptionsSchema.partial().optional().meta({
      description: 'Print options to change; a key left out keeps its value',
    }),
  })
  .meta({ id: 'EditJobRequest' });
export type EditJobRequest = z.infer<typeof EditJobRequestSchema>;

/** `PUT /api/jobs/{id}/power-off-after`: the job's switch "power off after the print". */
export const JobPowerOffAfterRequestSchema = z
  .strictObject({
    value: z.boolean().meta({ description: 'Power off after the print: on or off' }),
  })
  .meta({ id: 'JobPowerOffAfterRequest' });
export type JobPowerOffAfterRequest = z.infer<typeof JobPowerOffAfterRequestSchema>;

export const LinkJobRequestRequestSchema = z
  .strictObject({
    request_id: z.number().int().min(1).max(2_147_483_647).nullable().meta({
      description: 'The print request in `bruno-workshop` this job belongs to; `null` removes the link',
    }),
  })
  .meta({ id: 'LinkJobRequestRequest' });
export type LinkJobRequestRequest = z.infer<typeof LinkJobRequestRequestSchema>;

export const MoveJobRequestSchema = z
  .object({
    to: z.enum(MOVES).meta({ description: 'Where to move the queued job: `top`, `up`, `down`, or `bottom`' }),
  })
  .meta({ id: 'MoveJobRequest' });
export type MoveJobRequest = z.infer<typeof MoveJobRequestSchema>;

export const QueueDecisionSchema = z
  .discriminatedUnion('action', [
    z.object({
      action: z.literal('start'),
      job_id: z.number().int().min(1).meta({ description: 'Next released job that is ready to start' }),
    }),
    z.object({
      action: z.literal('wait'),
      reason: z
        .enum(WAIT_REASONS)
        .meta({ description: 'Why the queue is waiting instead of starting a job' }),
    }),
  ])
  .meta({ id: 'QueueDecision' });
export type QueueDecision = z.infer<typeof QueueDecisionSchema>;

export const QueueOverviewSchema = z
  .object({
    plate: PlateStatusSchema,
    decision: QueueDecisionSchema,
    jobs: z.array(JobSchema),
    ended_total: endedTotal(),
  })
  .meta({ id: 'QueueOverview' });
export type QueueOverview = z.infer<typeof QueueOverviewSchema>;
