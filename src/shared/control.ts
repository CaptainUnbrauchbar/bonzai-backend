// Schemas and types for printer control and print start (AP-24). Pure zod, no Hono.
import { z } from 'zod';
import { PlateTypeSchema } from './plate.ts';
import { PRINTER_STATES, SpeedLevelSchema, type SpeedLevel } from './printer.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-17T16:00:00Z' });

export const TRI_STATES = ['off', 'on', 'auto'] as const;
export type TriState = (typeof TRI_STATES)[number];

export const SetSpeedBodySchema = z
  .object({
    level: SpeedLevelSchema,
  })
  .meta({ id: 'SetSpeedRequest' });
export type SetSpeedBody = z.infer<typeof SetSpeedBodySchema>;

export const SetLightBodySchema = z
  .object({
    on: z.boolean().meta({ description: 'Turn the chamber light on (`true`) or off (`false`)' }),
  })
  .meta({ id: 'SetLightRequest' });
export type SetLightBody = z.infer<typeof SetLightBodySchema>;

export const PrinterControlResultSchema = z
  .object({
    state: z.enum(PRINTER_STATES).meta({ description: 'Confirmed printer state from the status report' }),
    confirmed_at: timestamp().meta({ description: 'When the printer reported the new state' }),
  })
  .meta({ id: 'PrinterControlResult' });
export type PrinterControlResult = z.infer<typeof PrinterControlResultSchema>;

export const SpeedControlResultSchema = z
  .object({
    speed_level: SpeedLevelSchema.meta({ description: 'Confirmed speed level from the status report' }),
    confirmed_at: timestamp().meta({ description: 'When the printer reported the new speed level' }),
  })
  .meta({ id: 'SpeedControlResult' });
export type SpeedControlResult = z.infer<typeof SpeedControlResultSchema>;

export const LightControlResultSchema = z
  .object({
    chamber_light: z.boolean().meta({ description: 'Confirmed chamber light state from the status report' }),
    confirmed_at: timestamp().meta({ description: 'When the printer reported the new light state' }),
  })
  .meta({ id: 'LightControlResult' });
export type LightControlResult = z.infer<typeof LightControlResultSchema>;

export const DetectPlateResultSchema = z
  .object({
    detected_plate_id: z.string().nullable().meta({
      description: 'Raw `device.plate.cur_id` reported after the scan (`"00000"` when unreadable)',
      example: 'P0101',
    }),
    detected_plate_type: PlateTypeSchema.nullable().meta({
      description: 'Recognised canonical plate type, or `null` when the plate marker was not recognised',
    }),
    plate_type: PlateTypeSchema.nullable().meta({
      description:
        'Effective plate type stored on the bridge after the scan (updated when recognised, kept otherwise)',
    }),
    confirmed_at: timestamp().meta({ description: 'When the printer reported the scan result' }),
  })
  .meta({ id: 'DetectPlateResult' });
export type DetectPlateResult = z.infer<typeof DetectPlateResultSchema>;

export type StartPrintResult = {
  state: 'preparing' | 'printing';
  task_id: string;
  confirmed_at: string;
};

// Extended control (AP-42). The limits are the P2S's own: hot end up to 300 °C, heatbed up to 110 °C (Bambu Lab's
// P2S specification); a move is a small relative step per call.

/** Highest nozzle target the bridge sends (P2S: hot end up to 300 °C). */
export const NOZZLE_MAX_C = 300;
/** Highest bed target the bridge sends (P2S: heatbed up to 110 °C). */
export const BED_MAX_C = 110;
/** The largest step of one move, in millimetres, in either direction. */
export const MOVE_MAX_MM = 10;
/** The longest free G-code line, in characters. */
export const GCODE_LINE_MAX = 120;

export const HEATERS = ['nozzle', 'bed'] as const;
export type Heater = (typeof HEATERS)[number];
/** The fans the bridge sets: the part cooling fan and the auxiliary fan of the P2S's airduct. */
export const FANS = ['part', 'aux'] as const;
export type Fan = (typeof FANS)[number];
export const AIRDUCT_MODES = ['cooling', 'heating'] as const;
export type AirductMode = (typeof AIRDUCT_MODES)[number];
export const AXES = ['x', 'y', 'z'] as const;
export type Axis = (typeof AXES)[number];

export const SetTemperatureBodySchema = z
  .object({
    heater: z.enum(HEATERS).meta({ description: 'The nozzle or the bed' }),
    target: z
      .number()
      .int()
      .min(0)
      .max(NOZZLE_MAX_C)
      .meta({
        description: `Target in whole °C; 0 switches the heater off. Nozzle up to ${NOZZLE_MAX_C}, bed up to ${BED_MAX_C}`,
        example: 60,
      }),
  })
  .meta({ id: 'SetTemperatureRequest' });
export type SetTemperatureBody = z.infer<typeof SetTemperatureBodySchema>;

export const SetFanBodySchema = z
  .object({
    fan: z
      .enum(FANS)
      .meta({ description: '`part`: the part cooling fan; `aux`: the auxiliary fan of the airduct' }),
    percent: z
      .number()
      .int()
      .min(0)
      .max(100)
      .meta({ description: 'Speed in whole percent; 0 switches it off', example: 50 }),
  })
  .meta({ id: 'SetFanRequest' });
export type SetFanBody = z.infer<typeof SetFanBodySchema>;

export const SetAirductBodySchema = z
  .object({
    mode: z.enum(AIRDUCT_MODES).meta({
      description:
        '`cooling`: the airduct takes cool air in; `heating`: it keeps the warm air in the chamber',
    }),
  })
  .meta({ id: 'SetAirductRequest' });
export type SetAirductBody = z.infer<typeof SetAirductBodySchema>;

export const MoveAxisBodySchema = z
  .object({
    axis: z.enum(AXES).meta({ description: 'The axis to move' }),
    distance_mm: z
      .number()
      .min(-MOVE_MAX_MM)
      .max(MOVE_MAX_MM)
      .meta({
        description:
          `Relative step in millimetres, 0.1 to ${MOVE_MAX_MM} in either direction, at most one decimal. On the ` +
          'P2S a positive Z step lowers the bed',
        example: 10,
      }),
  })
  .meta({ id: 'MoveAxisRequest' });
export type MoveAxisBody = z.infer<typeof MoveAxisBodySchema>;

export const GcodeLineBodySchema = z
  .object({
    line: z
      .string()
      .min(1)
      .max(GCODE_LINE_MAX)
      .regex(/^[\x20-\x7e]+$/, { error: 'gcodeLine' })
      .meta({
        description: `One G-code line, sent as it is: up to ${GCODE_LINE_MAX} printable ASCII characters, no line break`,
        example: 'M400',
      }),
    confirm: z.literal(true, { error: 'gcodeConfirm' }).meta({
      description: '`true`: the person was asked and confirmed sending this line',
    }),
  })
  .meta({ id: 'GcodeLineRequest' });
export type GcodeLineBody = z.infer<typeof GcodeLineBodySchema>;

export const LoadFilamentBodySchema = z
  .object({
    ams_id: z.number().int().meta({ description: 'The AMS unit (0–3, an AMS HT 128–135)', example: 0 }),
    tray_id: z
      .number()
      .int()
      .meta({ description: 'The slot within the unit (0–3; an AMS HT 0)', example: 1 }),
  })
  .meta({ id: 'LoadFilamentRequest' });
export type LoadFilamentBody = z.infer<typeof LoadFilamentBodySchema>;

export const TemperatureControlResultSchema = z
  .object({
    heater: z.enum(HEATERS),
    target: z.number().int().meta({ description: 'The target the status report confirmed, in °C' }),
    confirmed_at: timestamp().meta({ description: 'When the printer reported the new target' }),
  })
  .meta({ id: 'TemperatureControlResult' });
export type TemperatureControlResult = z.infer<typeof TemperatureControlResultSchema>;

export const FanControlResultSchema = z
  .object({
    fan: z.enum(FANS),
    percent: z.number().int().meta({ description: 'The speed that was asked for' }),
    reported_percent: z.number().int().meta({
      description:
        'The speed the status report showed, from the printer’s steps of 0 to 15: within one step of the asked one',
    }),
    confirmed_at: timestamp().meta({ description: 'When the printer reported the fan at that speed' }),
  })
  .meta({ id: 'FanControlResult' });
export type FanControlResult = z.infer<typeof FanControlResultSchema>;

export const AirductControlResultSchema = z
  .object({
    mode: z.enum(AIRDUCT_MODES).meta({ description: 'The mode the status report confirmed' }),
    confirmed_at: timestamp().meta({ description: 'When the printer reported the new mode' }),
  })
  .meta({ id: 'AirductControlResult' });
export type AirductControlResult = z.infer<typeof AirductControlResultSchema>;

/** Commands whose effect no status report shows: the bridge only says that it sent them. */
export const SENT_COMMANDS = ['gcode_line', 'move', 'home'] as const;
export type SentCommand = (typeof SENT_COMMANDS)[number];

export const CommandSentResultSchema = z
  .object({
    status: z.literal('sent').meta({
      description: 'Sent, **not confirmed**: no status report shows what the command did. It is not "done"',
    }),
    command: z.enum(SENT_COMMANDS),
    sent_at: timestamp().meta({ description: 'When the bridge published the command' }),
    printer_reply: z.enum(['success', 'none']).meta({
      description:
        '`success`: the printer answered the command with success within 3 s (it took it, nothing more); `none`: ' +
        'no answer came in that time',
    }),
  })
  .meta({ id: 'CommandSentResult' });
export type CommandSentResult = z.infer<typeof CommandSentResultSchema>;

export const FilamentChangeResultSchema = z
  .object({
    status: z.literal('started').meta({
      description:
        'The printer reported the filament change running. It takes one to three minutes; follow `in_use` of the ' +
        'trays in `GET /api/printer`',
    }),
    action: z.enum(['load', 'unload']),
    ams_id: z.number().int().meta({ description: 'The AMS unit of the slot loaded, or unloaded' }),
    tray_id: z.number().int().meta({ description: 'The slot within the unit' }),
    started_at: timestamp().meta({ description: 'When the printer reported the change running' }),
  })
  .meta({ id: 'FilamentChangeResult' });
export type FilamentChangeResult = z.infer<typeof FilamentChangeResultSchema>;

export type ControlActionName =
  | 'start'
  | 'pause'
  | 'resume'
  | 'ignore'
  | 'stop'
  | 'speed'
  | 'light'
  | 'detect_plate'
  | 'temperature'
  | 'fan'
  | 'airduct'
  | 'move'
  | 'home'
  | 'gcode_line'
  | 'load'
  | 'unload';

export type { SpeedLevel };
