// The printer snapshot: what the app and the touch panel read about the printer (`GET /api/printer`). An
// abstraction over the printer's MQTT reports, not a copy of them: names and units are ours, and a value the
// bridge does not know is `null` – never a guess. Pure zod, no Hono; the single source for validation, types and
// the OpenAPI document.
//
// Built against recordings of the real printer in step 1.7 (`src/services/printer/model.ts` says which report field
// feeds which value). Fields may be added – optional, so that what a reader of schema_version 1 checks stays as it
// was – and a change that could break a reader raises `PRINTER_SNAPSHOT_VERSION`.
import { z } from 'zod';
import { PLATE_STATES } from '../services/queue/machine.ts';
import { PlateTypeSchema } from './plate.ts';

/** Raised with every change of the snapshot that an existing reader could misread. Adding a field is no such change. */
export const PRINTER_SNAPSHOT_VERSION = 1;

/** Bambu `print_error` codes confirmed on the P2S (spike B + plate-detection-spike, 2026-12-17/18). */
export const PRINT_ERROR_CODES = {
  /** Print stopped / cancelled by user (`0x0300400C`). */
  STOPPED: 50_348_044,
  /** Build plate does not match the plate sliced in G-code (`0x05008051`). */
  PLATE_MISMATCH: 83_918_929,
  /** Build plate marker was not detected (`0x05008062`, e.g. Cool Plate SuperTack). */
  PLATE_MARKER_MISSING: 83_918_946,
} as const;

const hex8 = (value: number) => (value >>> 0).toString(16).toUpperCase().padStart(8, '0');

/** A numeric Bambu `print_error` code as the 8 hex digits the printer's lists use (`50348044` → `"0300400C"`). */
export const printErrorHex = hex8;

/** Formats a numeric Bambu `print_error` code as `XXXX-XXXX` (e.g. `83918929` → `"0500-8051"`). */
export function formatPrintErrorCode(code: number): string {
  const hex = hex8(code);
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

/**
 * Formats an HMS entry of the printer (`print.hms[]`: `attr` and `code`, two 32-bit numbers) as the printer's screen
 * and Bambu's HMS lists show it, `XXXX-XXXX-XXXX-XXXX` (e.g. `attr` 50370048, `code` 196609 →
 * `"0300-9600-0003-0001"`).
 */
export function formatHmsCode(attr: number, code: number): string {
  const hex = hex8(attr) + hex8(code);
  return [0, 4, 8, 12].map((at) => hex.slice(at, at + 4)).join('-');
}

/** How serious an HMS entry is: the upper 16 bits of its `code` (1–4, as ha-bambulab reads them). */
export const HMS_SEVERITIES = ['fatal', 'serious', 'common', 'info'] as const;
export type HmsSeverity = (typeof HMS_SEVERITIES)[number];

/** The severity of an HMS entry from its `code`; `null` for a value outside 1–4. */
export function hmsSeverity(code: number): HmsSeverity | null {
  return HMS_SEVERITIES[(code >>> 16) - 1] ?? null;
}

export const PRINTER_STATES = [
  'idle',
  'preparing',
  'printing',
  'paused',
  'finished',
  'failed',
  'unknown',
] as const;
export type PrinterStateName = (typeof PRINTER_STATES)[number];

export const PRINTER_SOURCES = ['printer', 'simulation', 'replay'] as const;
export type PrinterSourceKind = (typeof PRINTER_SOURCES)[number];

export const SPEED_LEVELS = ['silent', 'standard', 'sport', 'ludicrous'] as const;
export type SpeedLevel = (typeof SPEED_LEVELS)[number];
export const SpeedLevelSchema = z.enum(SPEED_LEVELS).meta({
  description: 'Print speed level: silent (50 %), standard (100 %), sport (124 %) or ludicrous (166 %)',
});

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-16T14:03:00Z' });
const unknownNote = '`null` when the printer does not say or the bridge cannot read it yet.';

/**
 * What the printer is doing within a print (`print.stg_cur`), as named stages: every stage number the P2S sent in the
 * recordings of spike B (test/fixtures/printer; `src/services/printer/model.ts` says which recording shows each one),
 * named as ha-bambulab (MIT) names that number. `none` is the printer's -1 (no stage: between prints and in the
 * first seconds of one); any other number is `unknown`, with its number kept.
 */
export const PRINTER_STAGES = [
  'none',
  'printing',
  'auto_bed_leveling',
  'heatbed_preheating',
  'sweeping_xy_mech_mode',
  'changing_filament',
  'heating_hotend',
  'calibrating_extrusion',
  'identifying_build_plate_type',
  'homing_toolhead',
  'cleaning_nozzle_tip',
  'print_calibration_lines',
  'waiting_for_heatbed_temperature',
  'purifying_chamber_air',
  'unknown',
] as const;
export type PrinterStageName = (typeof PRINTER_STAGES)[number];

/**
 * The coarse phase of a print, derived from the stage and the state (`stagePhase` in
 * `src/services/printer/model.ts`): `idle` no print is running, `preparing` everything before the first layer
 * (homing, heating, levelling, plate check, calibration), `printing` the layers, `changing_filament` loading or
 * unloading a spool, `paused` the printer is paused (whatever its stage), `finishing` after the last layer while
 * the state still says it prints (the air purification), `unknown` the printer is unreachable, the state is
 * unknown or the stage number has not been seen.
 */
export const PRINTER_PHASES = [
  'idle',
  'preparing',
  'printing',
  'changing_filament',
  'paused',
  'finishing',
  'unknown',
] as const;
export type PrinterPhase = (typeof PRINTER_PHASES)[number];

/**
 * The air duct's mode (`print.device.airduct.modeCur`). The names are ha-bambulab's (0 cooling, 1 heating) and stay
 * unused until someone compares them with the printer's screen: the P2S sent 1 in every recorded report, idle and
 * printing alike. Until then every mode is `unknown`, with its number.
 */
export const AIRDUCT_MODES = ['cooling', 'heating', 'unknown'] as const;
export type AirductModeName = (typeof AIRDUCT_MODES)[number];

/** Whether the printer runs the firmware the bridge was tested with (`src/services/printer/firmware.ts`). */
export const FIRMWARE_STATUSES = ['tested', 'older', 'newer', 'unknown'] as const;
export type FirmwareStatus = (typeof FIRMWARE_STATUSES)[number];

const codeField = (what: string) =>
  z
    .number()
    .int()
    .meta({ description: `The printer's own number for the ${what}, also for an \`unknown\` one` });

export const PrinterStageSchema = z.object({
  code: codeField('stage'),
  name: z.enum(PRINTER_STAGES).meta({
    description:
      '`none` between prints and in the first seconds of one (the printer sends -1); `unknown` for a number the ' +
      'bridge has not seen the P2S send – show it with its `code`',
  }),
});
export type PrinterStage = z.infer<typeof PrinterStageSchema>;

export const AirductModeSchema = z.object({ code: codeField('air duct mode'), name: z.enum(AIRDUCT_MODES) });
export type AirductMode = z.infer<typeof AirductModeSchema>;

const fanPercent = (which: string) =>
  z
    .number()
    .int()
    .min(0)
    .max(100)
    .nullable()
    .meta({ description: `The ${which} in percent; 0 is off. ${unknownNote}` });

export const PrinterFansSchema = z
  .object({
    part_cooling_percent: fanPercent('part cooling fan (at the toolhead)'),
    chamber_percent: fanPercent(
      'chamber fan: 50 % while the P2S prepares a print, off while it prints, 100 % while it purifies the air at ' +
        'the end',
    ),
    heatbreak_percent: fanPercent('heat break fan of the hotend: runs whenever the nozzle is warm'),
  })
  .meta({ id: 'PrinterFans' });
export type PrinterFans = z.infer<typeof PrinterFansSchema>;

export const PrinterUpdateSchema = z
  .object({
    running: z
      .boolean()
      .nullable()
      .meta({
        description:
          'Whether a firmware update of the printer or an AMS is under way (`upgrade_state`): `true` while its status ' +
          'is anything but idle, finished or failed; `null` while the printer has not said. The last value is kept ' +
          'across partial reports and while the printer is out of sight (it restarts during an update)',
      }),
    module: z.string().nullable().meta({
      description:
        'The module being updated as the printer names it (`ota`, `ams/0`, …); `null` when none is named',
      example: 'ota',
    }),
  })
  .meta({ id: 'PrinterUpdate' });
export type PrinterUpdate = z.infer<typeof PrinterUpdateSchema>;

export const FirmwareCheckSchema = z
  .object({
    status: z.enum(FIRMWARE_STATUSES).meta({
      description:
        "`tested`: the printer's firmware is the one the bridge was tested with; `older` or `newer`: another one – " +
        'the bridge works on but may misread what changed; `unknown`: the printer has not named its version yet',
    }),
    tested: z
      .string()
      .meta({ description: 'The printer firmware the bridge was tested with', example: '01.03.00.00' }),
    tested_on: z.string().meta({ description: 'When it was confirmed, `YYYY-MM-DD`', example: '2026-12-16' }),
  })
  .meta({ id: 'FirmwareCheck' });
export type FirmwareCheck = z.infer<typeof FirmwareCheckSchema>;

export const TemperatureSchema = z
  .object({
    current: z
      .number()
      .nullable()
      .meta({ description: `Degrees Celsius. ${unknownNote}` }),
    target: z
      .number()
      .nullable()
      .meta({ description: `Degrees Celsius; 0 means heating is off. ${unknownNote}` }),
  })
  .meta({ id: 'Temperature' });
export type Temperature = z.infer<typeof TemperatureSchema>;

/** What a filament position holds: an AMS slot or the external spool holder. */
const filamentFields = {
  present: z
    .boolean()
    .nullable()
    .meta({ description: `A spool is in this position. ${unknownNote}` }),
  material: z
    .string()
    .nullable()
    .meta({
      description: `Material as the printer names it, e.g. \`PLA\`, \`PETG\`. ${unknownNote}`,
      example: 'PLA',
    }),
  name: z
    .string()
    .nullable()
    .meta({
      description: `Filament name or preset, e.g. \`PLA Basic\`. ${unknownNote}`,
      example: 'PLA Basic',
    }),
  color_hex: z
    .string()
    .regex(/^#[0-9A-F]{6}([0-9A-F]{2})?$/)
    .nullable()
    .meta({
      description: `Colour as \`#RRGGBB\`, or \`#RRGGBBAA\` when the printer gives an alpha value. ${unknownNote}`,
      example: '#FFAA00',
    }),
  remain_percent: z
    .number()
    .int()
    .min(0)
    .max(100)
    .nullable()
    .meta({
      description: `Filament left, as the printer estimates it. Only a Bambu spool reports it; ${unknownNote}`,
    }),
  nominal_weight_g: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .meta({
      description:
        "Filament on a full spool, in g, as the Bambu spool's tag says (`tray_weight`); with `remain_percent` it " +
        `estimates what is left. Only a Bambu spool reports it. Added after schema_version 1. ${unknownNote}`,
      example: 1000,
    }),
  bambu_spool: z
    .boolean()
    .nullable()
    .meta({ description: `The spool carries a Bambu Lab RFID tag. ${unknownNote}` }),
  in_use: z.boolean().meta({ description: 'The printer feeds from this position right now' }),
  filament_id: z
    .string()
    .nullable()
    .optional()
    .meta({
      description:
        "Bambu's filament id of the spool, the slicer's `filament_id` (e.g. `GFG97`): read from a Bambu tag or set " +
        `for the slot on the printer or by the bridge. Added after schema_version 1. ${unknownNote}`,
      example: 'GFG97',
    }),
  slicer_preset: z
    .string()
    .nullable()
    .optional()
    .meta({
      description:
        'The name of the OrcaSlicer filament preset for the spool the bridge has assigned to this position: the ' +
        "preset of the spool's filament type in the app, as typed there. `null` for an empty position, one " +
        'without an assigned spool, a spool whose type names no preset, and while the slot values are not fresh. ' +
        'For the OrcaSlicer plug-in (AP-37). Added after schema_version 1.',
      example: 'Sunlu PLA+ @BBL P2S',
    }),
};

export const AmsTraySchema = z
  .object({
    slot: z.number().int().min(0).meta({ description: 'Slot of the unit, counted from 0' }),
    ...filamentFields,
    reading: z
      .literal(true)
      .optional()
      .meta({
        description:
          'The AMS is reading the spool in this slot (its tag, after an insert); until it ends the filament fields ' +
          'say nothing about it. Present only while it reads. Added after schema_version 1.',
      }),
  })
  .meta({ id: 'AmsTray' });
export type AmsTray = z.infer<typeof AmsTraySchema>;

export const ExternalSpoolSchema = z.object(filamentFields);
export type ExternalSpool = z.infer<typeof ExternalSpoolSchema>;

/**
 * What an AMS unit reports about drying (`dry_setting`, `dry_time` and `dry_sf_reason` of its report; the AMS 2 Pro
 * dries its filament, also while the printer prints). Idle the unit reports `dry_time` 0 and a setting of -1 (all
 * `null` here); while drying it reports the run it was given and the minutes left.
 */
export const AmsDryingSchema = z
  .object({
    active: z.boolean().meta({
      description:
        'The unit is drying: its countdown (`remaining_minutes`) is above 0. Read `filament`, `temperature_c` and ' +
        '`duration_hours` as the current run only while this is true.',
    }),
    filament: z
      .string()
      .nullable()
      .meta({ description: `The filament the run was started for, e.g. "PETG". ${unknownNote}` }),
    temperature_c: z
      .number()
      .nullable()
      .meta({ description: `The drying temperature in degrees Celsius. ${unknownNote}` }),
    duration_hours: z
      .number()
      .nullable()
      .meta({ description: `How long the run was set for, in hours (\`dry_duration\`). ${unknownNote}` }),
    remaining_minutes: z
      .number()
      .int()
      .min(0)
      .nullable()
      .meta({ description: `Minutes left of the run (\`dry_time\`); 0 when not drying. ${unknownNote}` }),
    reason_codes: z.array(z.number().int()).meta({
      description:
        'The numbers of `dry_sf_reason`: [6] in every report while the unit dries, empty most of the time otherwise, ' +
        'and [2] or [3] for a second or two now and then in an idle unit after a print or a drying run. What they ' +
        'mean is not decoded: carry them, show none. Empty when the unit reports none.',
    }),
  })
  .meta({ id: 'AmsDrying' });
export type AmsDrying = z.infer<typeof AmsDryingSchema>;

export const AmsUnitSchema = z
  .object({
    id: z
      .number()
      .int()
      .min(0)
      .meta({ description: 'Unit number as the printer counts it; the first AMS is 0' }),
    humidity_percent: z
      .number()
      .min(0)
      .max(100)
      .nullable()
      .meta({ description: `Relative humidity inside the unit. ${unknownNote}` }),
    humidity_level: z
      .number()
      .int()
      .min(1)
      .max(5)
      .nullable()
      .optional()
      .meta({
        description:
          'The humidity level the unit itself reports (`humidity`), 1 to 5, 5 the driest. It is not a function of the ' +
          'percent: it follows the temperature in the unit (a hot unit reads 1 or 2 at 18 percent, a cold one 5 at 20), ' +
          `so it is no humidity limit. Added after schema_version 1. ${unknownNote}`,
      }),
    temperature: z
      .number()
      .nullable()
      .meta({ description: `Degrees Celsius inside the unit. ${unknownNote}` }),
    firmware: z
      .string()
      .nullable()
      .meta({ description: `Firmware version of the unit. ${unknownNote}` }),
    drying: AmsDryingSchema.nullable()
      .optional()
      .meta({
        description:
          'Whether the unit dries its filament, and the run it was given. `null` when the unit reports nothing ' +
          'about drying. Added after schema_version 1.',
      }),
    trays: z.array(AmsTraySchema),
  })
  .meta({ id: 'AmsUnit' });
export type AmsUnit = z.infer<typeof AmsUnitSchema>;

export const PrinterJobSchema = z.object({
  name: z
    .string()
    .nullable()
    .meta({ description: `Name of the print. ${unknownNote}`, example: 'bracket' }),
  plate: z
    .number()
    .int()
    .min(1)
    .nullable()
    .meta({ description: `Plate of the file being printed, counted from 1. ${unknownNote}` }),
  progress_percent: z.number().int().min(0).max(100).nullable().meta({ description: unknownNote }),
  layer_current: z.number().int().min(0).nullable().meta({ description: unknownNote }),
  layer_total: z.number().int().min(0).nullable().meta({ description: unknownNote }),
  remaining_minutes: z
    .number()
    .int()
    .min(0)
    .nullable()
    .meta({ description: `The printer's estimate of the time left. ${unknownNote}` }),
  started_at: timestamp()
    .nullable()
    .meta({ description: `When the print began, ISO 8601 in UTC. ${unknownNote}` }),
});
export type PrinterJob = z.infer<typeof PrinterJobSchema>;

export const PrinterConnectionSchema = z
  .object({
    reachable: z.boolean().meta({ description: 'The bridge has a working connection to the printer' }),
    since: timestamp()
      .nullable()
      .meta({
        description:
          'Since when `reachable` has had its current value (reachable since / unreachable since), ISO 8601 in UTC. ' +
          '`null` if not known.',
      }),
    last_report_at: timestamp().nullable().meta({
      description:
        'When the last report of the printer arrived, ISO 8601 in UTC; `null` if none arrived since the bridge started',
    }),
  })
  .meta({ id: 'PrinterConnection' });
export type PrinterConnection = z.infer<typeof PrinterConnectionSchema>;

export const FirmwareModuleSchema = z
  .object({
    name: z.string().meta({
      description:
        "The printer's name for the module: `ota` the printer, `n3f/0` the first AMS 2 Pro, `ahb` the filament buffer",
      example: 'ota',
    }),
    product: z.string().nullable().meta({
      description: 'What the printer calls the module; `null` when it names none',
      example: 'Bambu Lab P2S',
    }),
    version: z.string().meta({ example: '01.03.00.00' }),
  })
  .meta({ id: 'FirmwareModule' });
export type FirmwareModule = z.infer<typeof FirmwareModuleSchema>;

/** One active HMS entry as a source of printer state reads it: its code, without a text. */
export const HmsCodeSchema = z.object({
  code: z
    .string()
    .regex(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/)
    .meta({
      description:
        "The HMS code as the printer screen and Bambu Lab list it, `XXXX-XXXX-XXXX-XXXX` (the entry's `attr` and " +
        '`code` in hex)',
      example: '0300-9600-0003-0001',
    }),
  severity: z
    .enum(HMS_SEVERITIES)
    .nullable()
    .meta({
      description:
        "From the upper 16 bits of the entry's `code`: 1 `fatal`, 2 `serious`, 3 `common`, 4 `info`; `null` for " +
        'any other value',
    }),
});
export type HmsCode = z.infer<typeof HmsCodeSchema>;

/** One active HMS entry in the snapshot: its code and its text in the language of the reader. */
export const HmsMessageSchema = HmsCodeSchema.extend({
  message: z
    .string()
    .nullable()
    .meta({
      description:
        'What the code means, in the language of the request (`Accept-Language`; on the live WebSocket the ' +
        'language of the ticket request), English when the catalogue has no German text. `null` when the bridge ' +
        'has no text for the code: show the code alone then, never nothing.',
      example: 'The door of the printer is open.',
    }),
}).meta({ id: 'HmsMessage' });
export type HmsMessage = z.infer<typeof HmsMessageSchema>;

/**
 * What a source of printer state knows: everything in the snapshot except what the bridge itself owns (the
 * plate) and the envelope (version, time, source).
 */
export const PrinterReadingSchema = z.object({
  connection: PrinterConnectionSchema,
  state: z.enum(PRINTER_STATES).meta({
    description:
      '`unknown` while the printer is not reachable and for any state the bridge does not recognise; never read ' +
      'it as "nothing is happening"',
  }),
  job: PrinterJobSchema.nullable().meta({
    description:
      'The current print, or the last one while the state is `finished` or `failed`. `null` when there is none.',
  }),
  temperatures: z.object({
    nozzle: TemperatureSchema,
    bed: TemperatureSchema,
    chamber: TemperatureSchema.nullable().meta({
      description: '`null` when the printer reports no chamber value',
    }),
  }),
  ams: z
    .array(AmsUnitSchema)
    .meta({ description: 'The AMS units, empty when none is connected or reported' }),
  external_spool: ExternalSpoolSchema.nullable().meta({
    description: 'The spool holder at the back; `null` when the printer does not report it',
  }),
  firmware: z.object({
    printer: z
      .string()
      .nullable()
      .meta({ description: `Firmware version of the printer. ${unknownNote}`, example: '01.02.00.00' }),
    modules: z
      .array(FirmwareModuleSchema)
      .nullable()
      .optional()
      .meta({
        description:
          'Every module the printer names when asked for its versions: printer, AMS units, filament buffer and ' +
          `inner boards. Added after schema_version 1. ${unknownNote}`,
      }),
    check: FirmwareCheckSchema.optional().meta({
      description:
        "Whether the printer's firmware is the one the bridge was tested with (scope, section 4 item 1). It informs " +
        'and refuses nothing. Added after schema_version 1.',
    }),
  }),
  usb_stick: z
    .boolean()
    .nullable()
    .meta({ description: `A USB stick is in the printer (a print needs one). ${unknownNote}` }),
  usb_stick_space: z
    .object({
      free_bytes: z.number().int().min(0),
      total_bytes: z.number().int().min(0),
    })
    .nullable()
    .optional()
    .meta({
      description:
        'Free and total space of the USB stick as the printer reports it. `null` without a stick or when the ' +
        'printer does not say. Added after schema_version 1.',
    }),
  door_open: z
    .boolean()
    .nullable()
    .meta({
      description:
        'The front door is open. Read from a status bit of the P2S (not a documented field), confirmed at the ' +
        `printer by opening and closing the door. ${unknownNote}`,
    }),
  speed_level: SpeedLevelSchema.nullable()
    .optional()
    .meta({
      description: `Active speed level reported by the printer (\`spd_lvl\` 1–4). Added after schema_version 1. ${unknownNote}`,
    }),
  chamber_light: z
    .boolean()
    .nullable()
    .optional()
    .meta({
      description: `State of the chamber light (\`lights_report\` \`chamber_light\`). Added after schema_version 1. ${unknownNote}`,
    }),
  nozzle_diameter: z
    .number()
    .positive()
    .nullable()
    .optional()
    .meta({
      description:
        'Installed nozzle diameter in millimetres as reported by the printer (e.g. `0.4`). Added after ' +
        `schema_version 1. ${unknownNote}`,
      example: 0.4,
    }),
  print_error: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .optional()
    .meta({
      description:
        'Active non-zero `print_error` code reported by the printer (e.g. `83918929` = `0500-8051` build plate ' +
        'mismatch, `83918946` = `0500-8062` plate marker not detected, `50348044` = print stopped); `null` when 0 ' +
        'or absent. Added after schema_version 1.',
      example: 83918929,
    }),
  hms: z
    .array(HmsCodeSchema)
    .optional()
    .meta({
      description:
        'The active HMS entries (`print.hms`), empty when there are none or no report came yet. Added after ' +
        'schema_version 1.',
    }),
  detected_plate_id: z
    .string()
    .nullable()
    .optional()
    .meta({
      description:
        'Last build plate marker ID reported by the printer camera (`device.plate.cur_id`, e.g. `"P0101"` Textured ' +
        'PEI, `"P0501"` Engineering Plate, `"00000"` unread). Only refreshed on print start or an explicit plate ' +
        'scan. Added after schema_version 1.',
      example: 'P0101',
    }),
  detected_plate_type: PlateTypeSchema.nullable()
    .optional()
    .meta({
      description:
        'Canonical build plate type decoded from `detected_plate_id`; `null` when unknown or unread (`"00000"`). ' +
        'Added after schema_version 1.',
    }),
  stage: PrinterStageSchema.nullable()
    .optional()
    .meta({
      description:
        'What the printer is doing within a print (`stg_cur`), finer than `state`: heating, levelling, changing ' +
        `filament and so on. While paused it keeps the stage it paused in. Added after schema_version 1. ${unknownNote}`,
    }),
  fans: PrinterFansSchema.nullable()
    .optional()
    .meta({
      description:
        'The fans the P2S reports. It reports no auxiliary fan (`aux_part_fan` is false). Added after ' +
        `schema_version 1. ${unknownNote}`,
    }),
  update: PrinterUpdateSchema.optional().meta({
    description:
      'The firmware update of the printer or an AMS (`upgrade_state`); the smart plug is not switched off while it ' +
      'runs. Added after schema_version 1',
  }),
  airduct_mode: AirductModeSchema.nullable()
    .optional()
    .meta({
      description:
        "The air duct's mode (`device.airduct.modeCur`): `unknown` with its `code` for every mode until the names " +
        "are compared with the printer's screen (the P2S sends 1 idle and printing alike). Added after " +
        `schema_version 1. ${unknownNote}`,
    }),
});
export type PrinterReading = z.infer<typeof PrinterReadingSchema>;

export const PlateInfoSchema = z
  .object({
    state: z.enum(PLATE_STATES).meta({
      description:
        '`clear` only after a person confirmed the plate empty; `occupied` from the start of a print on; ' +
        '`unknown` after a start of the bridge and whenever the bridge lost track. See docs/QUEUE.md',
    }),
    since: timestamp().meta({ description: 'Since when the plate has had this state, ISO 8601 in UTC' }),
    type: PlateTypeSchema.nullable().meta({
      description:
        'Which plate lies on the bed, as a person set it; `null` until set. Uses the canonical plate types fixed ' +
        'with the file parser (AP-20, B16); not settable yet.',
    }),
  })
  .meta({ id: 'Plate' });
export type PlateInfo = z.infer<typeof PlateInfoSchema>;

export const PrinterSnapshotSchema = PrinterReadingSchema.extend({
  schema_version: z.literal(PRINTER_SNAPSHOT_VERSION).meta({
    description:
      'Version of this contract. Raised with every change an existing reader could misread; new fields may ' +
      'appear without it.',
  }),
  generated_at: timestamp().meta({
    description: 'When the bridge put this snapshot together, ISO 8601 in UTC',
  }),
  source: z.enum(PRINTER_SOURCES).meta({
    description:
      '`printer`: the real printer. `simulation`: a made-up printer walking through scenarios ' +
      '(`MOCK_HARDWARE=true`). `replay`: recordings of the real printer played back',
  }),
  plate: PlateInfoSchema,
  hms: z
    .array(HmsMessageSchema)
    .optional()
    .meta({
      description:
        'The active HMS entries of the printer (`print.hms`), each with its text; empty when there are none or no ' +
        'report came yet. Added after schema_version 1 (AP-43).',
    }),
  print_error_message: z
    .string()
    .nullable()
    .optional()
    .meta({
      description:
        'What `print_error` means, in the language of the request (on the live WebSocket the language of the ' +
        'ticket request), English when the catalogue has no German text. `null` without a `print_error` or when ' +
        'the bridge has no text for it: show the code alone then (`XXXX-XXXX`). Added after schema_version 1 (AP-43).',
      example: 'The build plate on the bed is not the one the file was sliced for.',
    }),
  stage: PrinterStageSchema.extend({
    phase: z.enum(PRINTER_PHASES).meta({
      description:
        'The coarse phase of the print, from the stage and the state: `idle`, `preparing` (everything before the ' +
        'first layer), `printing`, `changing_filament`, `paused`, `finishing` (after the last layer, the state ' +
        'still says printing: the air purification) or `unknown`. Show the `label` for detail and this for a ' +
        'summary or a colour. Added after schema_version 1.',
      example: 'preparing',
    }),
    phase_label: z.string().meta({
      description: 'The phase in words, in the language of the request',
      example: 'Preparing',
    }),
    label: z.string().meta({
      description:
        'The stage in words, in the language of the request (on the live WebSocket the language of the ticket ' +
        'request); for an `unknown` stage with its number, e.g. "Unknown stage (99)"',
      example: 'Heating the nozzle',
    }),
  })
    .nullable()
    .optional()
    .meta({
      description:
        'What the printer is doing within a print (`stg_cur`), finer than `state`: heating, levelling, changing ' +
        `filament and so on. While paused it keeps the stage it paused in. Added after schema_version 1. ${unknownNote}`,
    }),
  airduct_mode: AirductModeSchema.extend({
    label: z
      .string()
      .meta({ description: 'The mode in words, in the language of the request', example: 'Heating' }),
  })
    .nullable()
    .optional()
    .meta({
      description:
        "The air duct's mode (`device.airduct.modeCur`): `unknown` with its `code` for every mode until the names " +
        "are compared with the printer's screen (the P2S sends 1 idle and printing alike). Added after " +
        `schema_version 1. ${unknownNote}`,
    }),
}).meta({ id: 'PrinterSnapshot' });
export type PrinterSnapshot = z.infer<typeof PrinterSnapshotSchema>;
