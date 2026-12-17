// Schemas and types for printer control and print start (AP-24). Pure zod, no Hono.
import { z } from 'zod';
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

export type StartPrintResult = {
  state: 'preparing' | 'printing';
  task_id: string;
  confirmed_at: string;
};

export type ControlActionName = 'start' | 'pause' | 'resume' | 'stop' | 'speed' | 'light';

export type { SpeedLevel };
