// Schemas and types for printer control and print start (AP-24). Pure zod, no Hono.
import { z } from 'zod';
import { PlateTypeSchema } from './plate.ts';
import { PRINTER_STATES, SpeedLevelSchema, type SpeedLevel } from './printer.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-17T16:00:00Z' });

export const TRI_STATES = ['off', 'on', 'auto'] as const;
export type TriState = (typeof TRI_STATES)[number];

/** How the printer prepares a job's print, as `project_file` sends it (to-do `bridge-job-edit-api`). */
export const JobPrintOptionsSchema = z
  .strictObject({
    bed_leveling: z.enum(TRI_STATES).meta({
      description: 'Bed levelling before the print: `auto` (the printer decides, the default), `on` or `off`',
    }),
    flow_cali: z.enum(TRI_STATES).meta({
      description: 'Flow dynamics calibration before the print: `auto` (the default), `on` or `off`',
    }),
    timelapse: z.boolean().meta({ description: 'Record a timelapse of the print (default `false`)' }),
  })
  .meta({ id: 'JobPrintOptions' });
export type JobPrintOptions = z.infer<typeof JobPrintOptionsSchema>;

/** What every start sent before print options could be set. */
export const DEFAULT_PRINT_OPTIONS: JobPrintOptions = {
  bed_leveling: 'auto',
  flow_cali: 'auto',
  timelapse: false,
};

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

export type ControlActionName =
  'start' | 'pause' | 'resume' | 'ignore' | 'stop' | 'speed' | 'light' | 'detect_plate';

export type { SpeedLevel };
