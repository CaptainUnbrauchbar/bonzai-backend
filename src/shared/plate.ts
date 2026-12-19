// Build plate types shared by the printer snapshot, the plate API (AP-22), the .gcode.3mf parser (AP-20) and
// the pre-flight check (AP-23). Pure zod, no Hono.
//
// Values are the canonical snake_case `bed_type` identifiers that Bambu Studio and OrcaSlicer write into
// `Metadata/plate_N.json` and that MQTT `project_file` expects (choice B16).
import { z } from 'zod';

export const PLATE_TYPES = [
  'cool_plate',
  'eng_plate',
  'hot_plate',
  'textured_plate',
  'textured_cool_plate',
  'supertack_plate',
] as const;
export type PlateType = (typeof PLATE_TYPES)[number];

export const PlateTypeSchema = z.enum(PLATE_TYPES).meta({
  id: 'PlateType',
  description:
    'Build plate surface type as OrcaSlicer writes it into `Metadata/plate_N.json` (`bed_type`): ' +
    '`cool_plate` (Cool Plate), `eng_plate` (Engineering Plate), `hot_plate` (High Temp / Smooth PEI Plate), ' +
    '`textured_plate` (Textured PEI Plate), `textured_cool_plate` (Textured Cool Plate), ' +
    '`supertack_plate` (Cool Plate SuperTack).',
});

const KNOWN_PLATE_TYPES: ReadonlySet<string> = new Set(PLATE_TYPES);

/** Maps canonical identifiers and OrcaSlicer display names (case-insensitive) to canonical `PlateType`. */
const PLATE_TYPE_ALIASES = new Map<string, PlateType>([
  ['cool_plate', 'cool_plate'],
  ['cool plate', 'cool_plate'],
  ['eng_plate', 'eng_plate'],
  ['engineering_plate', 'eng_plate'],
  ['engineering plate', 'eng_plate'],
  ['hot_plate', 'hot_plate'],
  ['high_temp_plate', 'hot_plate'],
  ['high temp plate', 'hot_plate'],
  ['smooth_pei_plate', 'hot_plate'],
  ['smooth pei plate', 'hot_plate'],
  ['smooth high temp plate', 'hot_plate'],
  ['smooth pei plate / high temp plate', 'hot_plate'],
  ['textured_plate', 'textured_plate'],
  ['textured_pei_plate', 'textured_plate'],
  ['textured pei plate', 'textured_plate'],
  ['textured_cool_plate', 'textured_cool_plate'],
  ['textured cool plate', 'textured_cool_plate'],
  ['supertack_plate', 'supertack_plate'],
  ['supertack plate', 'supertack_plate'],
  ['cool plate supertack', 'supertack_plate'],
  ['cool plate (supertack)', 'supertack_plate'],
  ['bambu cool plate supertack', 'supertack_plate'],
]);

const UNSET_PLATE_TYPES = new Set(['', 'auto', 'unknown', '0']);

/**
 * Confirmed P2S `device.plate.cur_id` codes mapped to canonical `PlateType` (`plate-detection-spike`, 2026-12-17/18).
 * `"00000"` means the marker was not recognised (e.g. Cool Plate SuperTack) and maps to `null`.
 */
export const DETECTED_PLATE_TYPES: ReadonlyMap<string, PlateType> = new Map([
  ['P0101', 'textured_plate'],
  ['P0501', 'eng_plate'],
]);

/** Maps a printer-reported `device.plate.cur_id` to a canonical `PlateType`, or `null` when unknown / `"00000"`. */
export function plateTypeFromDetectedId(plateId: string | null | undefined): PlateType | null {
  if (typeof plateId !== 'string') return null;
  return DETECTED_PLATE_TYPES.get(plateId.trim().toUpperCase()) ?? null;
}

export function isKnownPlateType(value: string): value is PlateType {
  return KNOWN_PLATE_TYPES.has(value);
}

/**
 * Normalises a raw plate type string from `plate_N.json`, `model_settings.config` or `project_settings.config`.
 * Known identifiers and OrcaSlicer display names map to canonical `PlateType`; `auto` / `unknown` / empty map to
 * `null`; any unrecognised non-empty string is kept trimmed so a future plate type is never silently lost.
 */
export function normalizePlateType(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const key = trimmed.toLowerCase();
  if (UNSET_PLATE_TYPES.has(key)) return null;
  return PLATE_TYPE_ALIASES.get(key) ?? trimmed;
}

/**
 * The plate types by the English names the printer, Bambu Studio and OrcaSlicer show; the panel and the API texts
 * use them in every language (owner, 2026-12-19; the panel's `PLATE_NAMES` is the same list).
 */
const PLATE_TYPE_LABELS: Record<PlateType, string> = {
  textured_plate: 'Textured PEI Plate',
  hot_plate: 'High Temp / Smooth PEI',
  supertack_plate: 'Cool Plate SuperTack',
  cool_plate: 'Cool Plate',
  textured_cool_plate: 'Textured Cool Plate',
  eng_plate: 'Engineering Plate',
};

/** A plate type as a name for people; an unknown value comes back unchanged. */
export function plateTypeLabel(type: string): string {
  return isKnownPlateType(type) ? PLATE_TYPE_LABELS[type] : type;
}
