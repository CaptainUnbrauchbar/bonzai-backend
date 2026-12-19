// The spools in the AMS slots and the external holder (AP-33): which spool of the app sits where, what the printer
// reports for each position, and the K profile the bridge selected. Pure zod, no Hono; the single source for the
// types and the OpenAPI document.
//
// A position is addressed by `ams_id` + `tray_id`: an AMS slot (`ams_id` 0–3, `tray_id` 0–3; an AMS HT 128–135 with
// `tray_id` 0) or the external holder (`ams_id` 255, `tray_id` 254). Never one AMS assumed.
import { z } from 'zod';
import { SpoolSchema } from './spools.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-18T14:03:00Z' });

/** How an assignment came about: by hand through the API, an original Bambu spool by its spool ID, or after a scan. */
export const SLOT_ASSIGNMENT_SOURCES = ['manual', 'bambu', 'scan'] as const;
export type SlotAssignmentSource = (typeof SLOT_ASSIGNMENT_SOURCES)[number];

/** Why an assignment ended. */
export const SLOT_RELEASE_REASONS = [
  'released',
  'removed',
  'bambu_spool',
  'tray_changed',
  'moved',
  'replaced',
] as const;
export type SlotReleaseReason = (typeof SLOT_RELEASE_REASONS)[number];

export const K_PROFILE_STATUSES = ['set', 'unchanged', 'default', 'failed'] as const;
export type KProfileStatus = (typeof K_PROFILE_STATUSES)[number];

export const SlotParamSchema = z.object({
  ams_id: z.coerce
    .number()
    .int()
    .min(0)
    .max(255)
    .meta({ description: 'The AMS unit; 255 for the external holder', example: 0 }),
  tray_id: z.coerce
    .number()
    .int()
    .min(0)
    .max(254)
    .meta({ description: 'The slot within the unit; 254 for the external holder', example: 2 }),
});
export type SlotParam = z.infer<typeof SlotParamSchema>;

export const SlotAssignBodySchema = z
  .object({
    spool_id: z.number().int().positive().meta({ description: 'ID of the spool in the app', example: 7 }),
  })
  .meta({ id: 'SlotAssignRequest' });
export type SlotAssignBody = z.infer<typeof SlotAssignBodySchema>;

export const KProfileResultSchema = z
  .object({
    status: z.enum(K_PROFILE_STATUSES).meta({
      description:
        '`set`: the one K profile for the filament ID and the nozzle was selected and the printer reported it; ' +
        '`unchanged`: it was selected already, or the slot shows one of several fitting profiles, which stays ' +
        '(a person selected it at the printer); `default`: no single profile fits, the slot uses the printer ' +
        'default (`cali_idx` -1); `failed`: the K profile could not be read or selected – the filament values ' +
        'are written all the same',
    }),
    cali_idx: z
      .number()
      .int()
      .nullable()
      .meta({ description: 'The K profile of the slot now; -1 the printer default; `null` when it failed' }),
    name: z.string().nullable().meta({ description: 'The name of the profile', example: 'Bambu PETG Basic' }),
    reason: z.enum(['matched', 'none', 'ambiguous']).nullable().meta({
      description:
        'How the profile was chosen: exactly one, none or several profiles with the filament ID and the nozzle',
    }),
  })
  .meta({ id: 'KProfileResult' });
export type KProfileResult = z.infer<typeof KProfileResultSchema>;

export const SlotReportedSchema = z
  .object({
    tray_type: z.string().nullable().meta({ example: 'PLA' }),
    tray_info_idx: z
      .string()
      .nullable()
      .meta({ description: 'The filament ID of the slot', example: 'GFL99' }),
    color_hex: z
      .string()
      .nullable()
      .meta({ description: 'As `#RRGGBBAA` (or `#RRGGBB`)', example: '#FFAA00FF' }),
    nozzle_temp_min: z.number().int().nullable(),
    nozzle_temp_max: z.number().int().nullable(),
    cali_idx: z.number().int().nullable().meta({ description: 'The K profile; -1 the printer default' }),
    bambu: z.boolean().nullable().meta({ description: 'An original Bambu spool (RFID); never written' }),
    tray_uuid: z
      .string()
      .nullable()
      .meta({ description: 'The spool ID of an original Bambu spool; `null` for any other' }),
    remain_percent: z
      .number()
      .int()
      .min(0)
      .max(100)
      .nullable()
      .meta({
        description:
          'What is left on an original Bambu spool as the AMS estimates it (0–100); `null` for any other spool and ' +
          'while the AMS still estimates it',
        example: 73,
      }),
  })
  .meta({ id: 'SlotReported' });

export const SlotAssignmentSchema = z
  .object({
    spool_id: z.number().int().positive(),
    source: z.enum(SLOT_ASSIGNMENT_SOURCES).meta({
      description:
        '`manual`: assigned through the API; `bambu`: an original Bambu spool known by its spool ID; `scan`: ' +
        'scanned at the NFC reader and pushed in or chosen within the load window (`GET /api/spool-load`) – ' +
        'written by the bridge like a `manual` one',
    }),
    assigned_at: timestamp(),
    cali_idx: z.number().int().nullable().meta({
      description: 'The K profile the bridge selected last; `null`: none (Bambu spool, or it failed)',
    }),
  })
  .meta({ id: 'SlotAssignment' });
export type SlotAssignment = z.infer<typeof SlotAssignmentSchema>;

export const SlotSchema = z
  .object({
    ams_id: z.number().int(),
    tray_id: z.number().int(),
    external: z.boolean().meta({ description: 'The external holder, which has no sensor' }),
    present: z
      .boolean()
      .nullable()
      .meta({ description: 'A spool is in this position; `null` when not known (the external holder)' }),
    state: z
      .number()
      .int()
      .nullable()
      .meta({
        description:
          'The raw tray state of the AMS: 10 empty, 11 ready, others while it reads a spool; `null` for the ' +
          'external holder',
      }),
    in_use: z.boolean().meta({ description: 'The printer feeds from this position right now' }),
    reported: SlotReportedSchema.nullable().meta({
      description: 'What the printer reports for the position; `null` when it reports nothing for it now',
    }),
    assignment: SlotAssignmentSchema.nullable(),
    spool: SpoolSchema.nullable().meta({
      description: 'The assigned spool from the copy; `null` without an assignment or when the copy lacks it',
    }),
    unverified: z.boolean().meta({
      description:
        'The AMS has not read the spool since it was pushed in (the slot was seen empty and has shown no read state ' +
        'since): during a print or with another slot loaded the AMS reads no tag, so the values may be those of ' +
        'the spool before. A slot not seen empty since the bridge started counts as read. The way out: re-read ' +
        'the tag (`POST /api/slots/{ams_id}/{tray_id}/reread`)',
    }),
    unknown_bambu_spool: z.boolean().meta({
      description:
        'An original Bambu spool whose spool ID no spool of the copy has: offer to create or link it ' +
        '(`POST /api/spools`, `POST /api/spools/{id}/link` with `bambu_tray_uuid`)',
    }),
  })
  .meta({ id: 'Slot' });
export type Slot = z.infer<typeof SlotSchema>;

/**
 * Why the slot list is not the printer's right now: `no_report` (nothing heard of the printer since the bridge
 * started), `printer_unreachable` (no connection), `printer_silent` (connected, but no status report since the
 * connection was made or for more than 10 s), `awaiting_slots` (connected and reporting, but the reports since the
 * connection was made have not yet carried what is in the slots – the list is the one of before).
 */
export const SLOT_STALE_REASONS = [
  'no_report',
  'printer_unreachable',
  'printer_silent',
  'awaiting_slots',
] as const;
export type SlotStaleReason = (typeof SLOT_STALE_REASONS)[number];

/** Whether the slot list is the printer's now; shared by `GET /api/slots` and the live `slots` message. */
export const SlotFreshnessSchema = z.object({
  fresh: z.boolean().meta({
    description:
      'The reported values of `slots` are the printer’s right now, and the bridge acts on them. `false`: they ' +
      'are the last ones known – show them as such, not as fact – and putting a spool into a slot, a feed check ' +
      'and a re-read answer 503 until it is `true` again. Assignments are the bridge’s own and stay valid',
  }),
  stale_since: timestamp()
    .nullable()
    .meta({
      description:
        'With `fresh` `false`: the time of the last report that showed the slots as the printer’s – the list is ' +
        'as of then. `null` with `fresh` `true`, and when there has been no such report since the bridge started',
    }),
  stale_reason: z
    .enum(SLOT_STALE_REASONS)
    .nullable()
    .meta({
      description:
        'With `fresh` `false`, why: `no_report` (nothing heard of the printer since the bridge started), ' +
        '`printer_unreachable` (no connection to the printer), `printer_silent` (connected, but no status ' +
        'report since the connection was made or for more than 10 s), `awaiting_slots` (the printer is ' +
        'connected and reports, but since the connection was made it has not yet said what is in the AMS and ' +
        'on the external holder: the bridge asks it again by itself; next to a printer that is otherwise live, ' +
        'say "waiting for the AMS’s state", not "printer unreachable"). `null` with `fresh` `true`',
    }),
});
export type SlotFreshness = z.infer<typeof SlotFreshnessSchema>;

export const SlotListSchema = z
  .object({
    slots: z.array(SlotSchema).meta({
      description: 'Every slot the printer reports, by `ams_id` and `tray_id`, then the external holder',
    }),
    ...SlotFreshnessSchema.shape,
  })
  .meta({ id: 'SlotList' });
export type SlotList = z.infer<typeof SlotListSchema>;

export const SlotAssignResultSchema = z
  .object({
    slot: SlotSchema,
    k_profile: KProfileResultSchema.nullable().meta({
      description: 'The K profile step; `null` for an original Bambu spool, whose slot is never written',
    }),
  })
  .meta({ id: 'SlotAssignResult' });
export type SlotAssignResult = z.infer<typeof SlotAssignResultSchema>;

export const SlotEventSchema = z
  .object({
    kind: z.enum(['assigned', 'released']),
    ams_id: z.number().int(),
    tray_id: z.number().int(),
    spool_id: z.number().int().positive(),
    source: z.enum(SLOT_ASSIGNMENT_SOURCES).nullable().meta({ description: 'With `assigned`' }),
    reason: z
      .enum(SLOT_RELEASE_REASONS)
      .nullable()
      .meta({
        description:
          'With `released`: `released` through the API, `removed` (the AMS reports the slot empty), ' +
          '`bambu_spool` (an original Bambu spool is in a slot assigned another spool), `tray_changed` (another ' +
          'Bambu spool ID), `moved` (the spool was assigned another slot), `replaced` (another spool was ' +
          'assigned this slot)',
      }),
  })
  .meta({ id: 'SlotEvent' });
export type SlotEvent = z.infer<typeof SlotEventSchema>;

export const SlotFeedCheckResultSchema = z
  .object({
    moved_at: timestamp().meta({ description: 'When a report showed the feeder move the filament' }),
    finished_at: timestamp().meta({ description: 'When a report showed the slot ready again' }),
    slot: SlotSchema,
  })
  .meta({ id: 'SlotFeedCheckResult' });
export type SlotFeedCheckResult = z.infer<typeof SlotFeedCheckResultSchema>;

export const SlotRereadResultSchema = z
  .object({
    started_at: timestamp().meta({ description: 'When a report showed the AMS reading the slot' }),
    finished_at: timestamp().meta({ description: 'When a report showed the slot read and ready again' }),
    slot: SlotSchema.meta({
      description:
        'The slot afterwards: `reported` with what the AMS read (`bambu`, `tray_uuid`, `tray_type`, ' +
        '`remain_percent`), `unverified` false, and the assignment – an original Bambu spool the copy knows is ' +
        'assigned by its spool ID, any other slot keeps its assignment',
    }),
  })
  .meta({ id: 'SlotRereadResult' });
export type SlotRereadResult = z.infer<typeof SlotRereadResultSchema>;

/** A spool pushed into a slot of the simulated AMS (`MOCK_HARDWARE=true`), for tests and development without hardware. */
export const SlotMockInsertSchema = z
  .object({
    bambu: z.boolean().optional().meta({
      description:
        'An original Bambu spool, which the AMS reads; default: a third-party spool, which it cannot read',
    }),
    tray_uuid: z
      .string()
      .regex(/^(?!0{32}$)[0-9A-Fa-f]{32}$/, { error: 'trayUuid' })
      .optional()
      .meta({ description: 'Bambu only: its spool ID. Default: one no spool of the fake app has' }),
    tag_uid: z
      .string()
      .regex(/^[0-9A-Fa-f]{8}$/, { error: 'nfcUid' })
      .optional()
      .meta({
        description:
          'Bambu only: the UID of the tag facing the AMS’s reader, 4 bytes in hex; reported as `tag_uid` with ' +
          '`00000100` appended',
        example: 'A1B2C3D4',
      }),
    material: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9 +-]{0,19}$/, { error: 'openSpoolType' })
      .optional()
      .meta({ description: 'Bambu only; default `PLA`' }),
    color_hex: z
      .string()
      .regex(/^#?[0-9A-Fa-f]{6}$/, { error: 'spoolColor' })
      .optional()
      .meta({ description: 'Bambu only: `RRGGBB` or `#RRGGBB`' }),
    filament_id: z
      .string()
      .regex(/^[A-Za-z0-9]{2,16}$/, { error: 'trayInfoIdx' })
      .optional()
      .meta({ description: 'Bambu only; default `GFA00`' }),
    remain_percent: z.number().int().min(0).max(100).optional().meta({ description: 'Bambu only' }),
  })
  .meta({ id: 'SlotMockInsertRequest' });
export type SlotMockInsert = z.infer<typeof SlotMockInsertSchema>;

export const AmsMockParamSchema = z.object({
  ams_id: z.coerce.number().int().min(0).max(3).meta({ description: 'The simulated AMS unit', example: 0 }),
});

export const AmsMockDryingSchema = z
  .object({
    filament: z.string().min(1).max(32).meta({ description: 'The filament the run is for', example: 'PETG' }),
    temperature_c: z
      .number()
      .min(30)
      .max(100)
      .meta({ description: 'Drying temperature in degrees', example: 65 }),
    duration_hours: z
      .number()
      .min(0.5)
      .max(24)
      .meta({ description: 'Length of the run in hours', example: 12 }),
  })
  .meta({ id: 'AmsMockDrying' });
export type AmsMockDrying = z.infer<typeof AmsMockDryingSchema>;

export const AmsMockDryingResultSchema = z
  .object({
    ams_id: z.number().int().min(0),
    drying: z.boolean().meta({ description: 'Whether the simulated unit has a fake drying run now' }),
  })
  .meta({ id: 'AmsMockDryingResult' });
