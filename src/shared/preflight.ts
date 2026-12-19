// Pre-flight check and AMS filament mapping schemas (AP-23). Pure zod, no Hono.
// Single source for validation, TypeScript types and OpenAPI schemas reused by the queue API and start command.
import { z } from 'zod';

export const FilamentTargetSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('ams'),
      unit: z
        .number()
        .int()
        .min(0)
        .meta({ description: 'AMS unit id (0..3 for AMS / AMS 2 Pro, >=128 for AMS HT)' }),
      slot: z.number().int().min(0).max(3).meta({ description: 'Slot within the unit, counted from 0' }),
    }),
    z.object({
      kind: z.literal('external'),
    }),
  ])
  .meta({ id: 'FilamentTarget' });
export type FilamentTarget = z.infer<typeof FilamentTargetSchema>;

export const ManualFilamentMappingSchema = z
  .object({
    filament_id: z
      .number()
      .int()
      .min(1)
      .meta({ description: '1-based filament id from `slice_info.config`' }),
    target: FilamentTargetSchema,
  })
  .meta({ id: 'ManualFilamentMapping' });
export type ManualFilamentMapping = z.infer<typeof ManualFilamentMappingSchema>;

export const AmsMapping2EntrySchema = z.object({
  ams_id: z.number().int().min(0).max(255),
  slot_id: z.number().int().min(0).max(255),
});
export type AmsMapping2Entry = z.infer<typeof AmsMapping2EntrySchema>;

/** Ready-to-send AMS payload fields for MQTT `project_file` (AP-24). */
export const PrintAmsMappingSchema = z
  .object({
    use_ams: z.boolean(),
    ams_mapping: z.array(z.number().int().min(-1).max(255)).min(1),
    ams_mapping2: z.array(AmsMapping2EntrySchema).min(1),
  })
  .meta({ id: 'PrintAmsMapping' });
export type PrintAmsMapping = z.infer<typeof PrintAmsMappingSchema>;

/**
 * How a filament found its slot: `manual` (chosen by a person), `auto_exact` (the one slot of the material with an
 * equal RGB), `auto_color` (the slot of the material whose colour a person calls the same: the only one near the
 * colour, or clearly the nearest), `auto_similar` (the only slot of the material in a similar colour – a darker
 * green for a green – while every other slot of it is a different colour), `auto_material` (the only loaded slot of
 * the material, whatever its colour), `unmapped`.
 */
export const FILAMENT_MATCH_KINDS = [
  'manual',
  'auto_exact',
  'auto_color',
  'auto_similar',
  'auto_material',
  'unmapped',
] as const;
export type FilamentMatchKind = (typeof FILAMENT_MATCH_KINDS)[number];

export const FILAMENT_MAPPING_STATUSES = ['mapped', 'unmapped', 'ambiguous', 'mismatch'] as const;
export type FilamentMappingStatus = (typeof FILAMENT_MAPPING_STATUSES)[number];

export const FilamentMappingEntrySchema = z
  .object({
    filament_id: z.number().int().min(1),
    type: z.string(),
    color_hex: z.string().nullable(),
    used_grams: z.number().min(0).nullable(),
    status: z.enum(FILAMENT_MAPPING_STATUSES),
    match_kind: z.enum(FILAMENT_MATCH_KINDS),
    target: FilamentTargetSchema.nullable(),
    /** Loaded candidates matching this filament's material (shown so a person can resolve ambiguity). */
    candidates: z.array(FilamentTargetSchema),
    // What the pre-flight read in the mapped slot (only with a `target`): drawn beside the file's colour, and part of
    // the job's `preflight_fingerprint`, so that another spool in a mapped slot is a change a person sees first.
    target_material: z.string().nullable().optional().meta({
      description: 'The material the mapped slot reported, as the printer names it. Only with a `target`.',
    }),
    target_color_hex: z.string().nullable().optional().meta({
      description:
        'The colour the mapped slot reported, `#RRGGBB` or `#RRGGBBAA` as given. Only with a `target`.',
    }),
    decided_by_weight: z.literal(true).optional().meta({
      description:
        "Present when two slots were about equally near in colour and the spools' remaining weight settled the choice: only this slot has enough for the filament.",
    }),
  })
  .meta({ id: 'FilamentMappingEntry' });

/**
 * A mapping entry as the bridge keeps it inside: also the spool's tag id in the mapped slot (`target_tray_uuid`,
 * `null` without a tag), part of the job's `preflight_fingerprint`. Never in an answer – the slicer's key reads a
 * job answer at its upload, and the id is for admin and panel only (the slots routes) – so the API's
 * `FilamentMappingEntry` has no such field and the answer leaves it out (`serializePreflightResult`).
 */
export const CheckedFilamentEntrySchema = FilamentMappingEntrySchema.extend({
  target_tray_uuid: z.string().nullable().optional(),
});
export type FilamentMappingEntry = z.infer<typeof CheckedFilamentEntrySchema>;

export const PREFLIGHT_BLOCKER_CODES = [
  'printer_unreachable',
  'printer_busy',
  'printer_state_unknown',
  'plate_not_confirmed',
  'plate_occupied',
  'usb_stick_missing',
  'usb_stick_unknown',
  'printer_model_unknown_in_file',
  'printer_model_unknown_on_printer',
  'printer_model_mismatch',
  'nozzle_unknown_in_file',
  'nozzle_unknown_on_printer',
  'nozzle_mismatch',
  'bed_plate_type_unset',
  'file_plate_type_unknown',
  'plate_type_mismatch',
  'no_filaments_in_file',
  'filament_no_matching_material',
  'filament_ambiguous',
  'filament_material_mismatch',
  'filament_target_empty',
  'external_spool_multi_filament',
  'ams_reading',
] as const;
export type PreflightBlockerCode = (typeof PREFLIGHT_BLOCKER_CODES)[number];

/**
 * What a blocker or warning is about. `job`: whether the job fits this printer at all (model, nozzle, plate type,
 * filament mapping); it decides the release. `moment`: whether it can start right now (printer ready, plate clear,
 * USB stick); it only matters at the start.
 */
export const PREFLIGHT_SCOPES = ['job', 'moment'] as const;
export type PreflightScope = (typeof PREFLIGHT_SCOPES)[number];

/** `release` evaluates only the job scope; `start` evaluates everything, right before the start. */
export const PREFLIGHT_PHASES = ['release', 'start'] as const;
export type PreflightPhase = (typeof PREFLIGHT_PHASES)[number];

/** The scope of every blocker code: one fixed table, so a code never changes its scope. */
export const PREFLIGHT_BLOCKER_SCOPES = {
  printer_unreachable: 'moment',
  printer_busy: 'moment',
  printer_state_unknown: 'moment',
  plate_not_confirmed: 'moment',
  plate_occupied: 'moment',
  usb_stick_missing: 'moment',
  usb_stick_unknown: 'moment',
  printer_model_unknown_in_file: 'job',
  printer_model_unknown_on_printer: 'job',
  printer_model_mismatch: 'job',
  nozzle_unknown_in_file: 'job',
  nozzle_unknown_on_printer: 'job',
  nozzle_mismatch: 'job',
  bed_plate_type_unset: 'job',
  file_plate_type_unknown: 'job',
  plate_type_mismatch: 'job',
  no_filaments_in_file: 'job',
  filament_no_matching_material: 'job',
  filament_ambiguous: 'job',
  filament_material_mismatch: 'job',
  filament_target_empty: 'job',
  external_spool_multi_filament: 'job',
  // The filament mapping waits for the read: the release needs the mapping, so this blocks it like the mapping does.
  ams_reading: 'job',
} as const satisfies Record<PreflightBlockerCode, PreflightScope>;

const PreflightScopeSchema = z.enum(PREFLIGHT_SCOPES).meta({
  description:
    '`job`: whether the job fits the printer (decides the release); `moment`: whether it can start right now',
});

export const PreflightBlockerSchema = z
  .object({
    code: z.enum(PREFLIGHT_BLOCKER_CODES),
    scope: PreflightScopeSchema,
    expected: z.string().optional(),
    actual: z.string().optional(),
    filament_id: z.number().int().min(1).optional(),
    target: FilamentTargetSchema.optional(),
    candidates: z.array(FilamentTargetSchema).optional(),
  })
  .meta({ id: 'PreflightBlocker' });
export type PreflightBlocker = z.infer<typeof PreflightBlockerSchema>;

export const PREFLIGHT_WARNING_CODES = [
  'color_mismatch',
  'color_unknown',
  'low_filament',
  'external_spool_unverified',
  'external_spool_loaded',
  'override_filament_not_used',
] as const;
export type PreflightWarningCode = (typeof PREFLIGHT_WARNING_CODES)[number];

/** The scope of every warning code (see `PREFLIGHT_BLOCKER_SCOPES`). */
export const PREFLIGHT_WARNING_SCOPES = {
  color_mismatch: 'job',
  color_unknown: 'job',
  low_filament: 'job',
  external_spool_unverified: 'moment',
  external_spool_loaded: 'moment',
  override_filament_not_used: 'job',
} as const satisfies Record<PreflightWarningCode, PreflightScope>;

export const PreflightWarningSchema = z
  .object({
    code: z.enum(PREFLIGHT_WARNING_CODES),
    scope: PreflightScopeSchema,
    filament_id: z.number().int().min(1).optional(),
    target: FilamentTargetSchema.optional(),
    expected: z.string().optional(),
    actual: z.string().optional(),
    required_grams: z.number().min(0).optional(),
    remaining_grams: z.number().min(0).optional(),
    estimated: z.boolean().optional(),
  })
  .meta({ id: 'PreflightWarning' });
export type PreflightWarning = z.infer<typeof PreflightWarningSchema>;

/**
 * A warning of the start itself, not of the pre-flight's rules: the start went out, and the job keeps the note
 * beside the warnings of its pre-flight (AP-33 step 3). `k_profile_not_selected`: the K profile the bridge chose for
 * a slot the print uses could not be checked or selected again before the start; the printer may print that slot
 * with its default.
 */
export const START_WARNING_CODES = ['k_profile_not_selected'] as const;
export type StartWarningCode = (typeof START_WARNING_CODES)[number];

export const StartWarningSchema = z
  .object({
    code: z.enum(START_WARNING_CODES),
    scope: z.literal('moment'),
    target: FilamentTargetSchema,
  })
  .meta({ id: 'StartWarning' });
export type StartWarning = z.infer<typeof StartWarningSchema>;

/** Whether a warning a job keeps is one of its start (`StartWarning`) rather than one of its pre-flight. */
export const isStartWarning = (warning: PreflightWarning | StartWarning): warning is StartWarning =>
  (START_WARNING_CODES as readonly string[]).includes(warning.code);

export const PreflightResultSchema = z
  .object({
    phase: z.enum(PREFLIGHT_PHASES).meta({
      description: '`release`: only job-scope checks ran; `start`: every check ran',
    }),
    status: z.enum(['passed', 'blocked']),
    blockers: z.array(PreflightBlockerSchema),
    warnings: z.array(PreflightWarningSchema),
    filaments: z.array(CheckedFilamentEntrySchema),
    print_mapping: PrintAmsMappingSchema.nullable(),
  })
  .meta({ id: 'PreflightResult' });
export type PreflightResult = z.infer<typeof PreflightResultSchema>;

/**
 * A job's last release pre-flight as the bridge stores it (`jobs.preflight_result_json`): the result with the time
 * it ran. The parameters of each blocker and warning stay, so that the text can be built in the language of every
 * later request. The per-filament entries (`filaments`, with what each mapped slot held) are kept since to-do
 * `release-seen-mapping`; a result stored before has none. Its warnings may end with those of the job's start.
 */
export const StoredPreflightResultSchema = z.object({
  phase: z.enum(PREFLIGHT_PHASES),
  status: z.enum(['passed', 'blocked']),
  checked_at: z.string(),
  blockers: z.array(PreflightBlockerSchema),
  warnings: z.array(z.union([PreflightWarningSchema, StartWarningSchema])),
  print_mapping: PrintAmsMappingSchema.nullable(),
  filaments: z.array(CheckedFilamentEntrySchema).optional(),
});
export type StoredPreflightResult = z.infer<typeof StoredPreflightResultSchema>;

const messageField = () =>
  z.string().meta({
    description:
      'The text for people, in the language of `Accept-Language`, otherwise in the default language',
  });

export const JobPreflightBlockerSchema = PreflightBlockerSchema.extend({ message: messageField() }).meta({
  id: 'JobPreflightBlocker',
});
export type JobPreflightBlocker = z.infer<typeof JobPreflightBlockerSchema>;

export const JobPreflightWarningSchema = PreflightWarningSchema.extend({ message: messageField() }).meta({
  id: 'JobPreflightWarning',
});
export type JobPreflightWarning = z.infer<typeof JobPreflightWarningSchema>;

export const JobStartWarningSchema = StartWarningSchema.extend({ message: messageField() }).meta({
  id: 'JobStartWarning',
});
export type JobStartWarning = z.infer<typeof JobStartWarningSchema>;

export const JobPreflightResultSchema = z
  .object({
    phase: z.enum(PREFLIGHT_PHASES).meta({
      description: '`release`: only job-scope checks ran; `start`: every check ran',
    }),
    status: z.enum(['passed', 'blocked']),
    checked_at: z
      .string()
      .meta({ description: 'When the check ran, ISO 8601 in UTC', example: '2026-12-17T14:03:00Z' }),
    blockers: z.array(JobPreflightBlockerSchema),
    warnings: z.array(z.union([JobPreflightWarningSchema, JobStartWarningSchema])).meta({
      description:
        "The pre-flight's warnings, then those of the job's start once it went out (`k_profile_not_selected`)",
    }),
    print_mapping: PrintAmsMappingSchema.nullable().meta({
      description: 'The filament mapping the check produced, as `project_file` sends it; `null` when none',
    }),
    filaments: z
      .array(FilamentMappingEntrySchema)
      .optional()
      .meta({
        description:
          'Each used filament of the file: its colour, where it was mapped and what that slot held when the check ' +
          'read it (`target_material`, `target_color_hex`), for "file colour → slot colour". ' +
          'Absent for a result stored before the bridge kept it',
      }),
  })
  .meta({ id: 'JobPreflightResult' });
export type JobPreflightResult = z.infer<typeof JobPreflightResultSchema>;
