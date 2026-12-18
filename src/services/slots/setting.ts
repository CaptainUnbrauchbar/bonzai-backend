// What a spool of the app means for the slot it goes into (AP-33): the values of `ams_filament_setting`. Pure.
//
//   tray_type        the spool's material, trimmed and in upper case (`PLA`, `PETG`); a spool without one is refused
//   tray_info_idx    the spool's filament ID (`filament_id` of the copy: the app's, which falls back to the default of
//                    the material); a spool without one is refused
//   tray_color       the spool's colour `#RRGGBB` as `RRGGBBFF` (opaque); a spool without one is refused
//   nozzle temps     the spool's range when it has both ends (rounded to whole degrees), otherwise the default of the
//                    material family below – the letters the material starts with, so `PLA-CF` counts as PLA and
//                    `PA6-CF` as PA

import { conflict } from '../../lib/errors.ts';
import type { Spool } from '../../shared/spools.ts';
import type { SlotSetting } from '../printer/commands.ts';

/** Nozzle temperatures by material family, in °C, when the spool has none. */
export const DEFAULT_NOZZLE_TEMPERATURES: Readonly<Record<string, readonly [number, number]>> = {
  PLA: [190, 230],
  PETG: [220, 260],
  ABS: [240, 270],
  ASA: [240, 270],
  TPU: [200, 250],
  PA: [260, 290],
  PC: [260, 290],
};
/** For any other material. */
export const FALLBACK_NOZZLE_TEMPERATURES: readonly [number, number] = [190, 250];

/** The nozzle temperature range of a material family when the spool names none. */
export function defaultNozzleTemperatures(material: string): readonly [number, number] {
  const family = /^[A-Z]+/.exec(material.trim().toUpperCase())?.[0] ?? '';
  return DEFAULT_NOZZLE_TEMPERATURES[family] ?? FALLBACK_NOZZLE_TEMPERATURES;
}

/** The values a slot gets for a spool. Throws a 409 naming what the spool lacks. */
export function slotSettingOfSpool(spool: Spool): SlotSetting {
  const name = spool.name;
  const material = spool.material?.trim().toUpperCase() ?? '';
  if (material === '') throw conflict((m) => m.slots.spoolWithoutMaterial(name));
  const filamentId = spool.filament_id?.trim() ?? '';
  if (filamentId === '') throw conflict((m) => m.slots.spoolWithoutFilamentId(name));
  const color = spool.color_hex?.replace(/^#/, '').toUpperCase() ?? '';
  if (!/^[0-9A-F]{6}$/.test(color)) throw conflict((m) => m.slots.spoolWithoutColor(name));

  const min = spool.nozzle_temp_min;
  const max = spool.nozzle_temp_max;
  const [low, high] =
    min !== null && max !== null && min <= max
      ? [Math.round(min), Math.round(max)]
      : defaultNozzleTemperatures(material);
  return {
    tray_type: material,
    tray_info_idx: filamentId,
    tray_color: `${color}FF`,
    nozzle_temp_min: low,
    nozzle_temp_max: high,
  };
}
