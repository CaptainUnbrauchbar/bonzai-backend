// Between the app's inventory items and the bridge's spool copy: pure functions, no I/O.
//
// The app keeps a filament spool's details in `attributes` with German keys (`docs/API.md` of the app):
// `material`, `zusatz` (variant), `hersteller` (maker), `farbe_name`, `farbe_hex`, `durchmesser_mm`, `temp_duese`
// and `temp_bett` (ranges as the text "230–250" or "240"), `nenngewicht_g`, `leergewicht_g`, `bruttogewicht_g`; and
// since AP-32 `nfc_uid`, `bambu_tray_uuid` and `tray_info_idx`. Beside `attributes` the item carries the derived
// `filament_id` and `slicer_preset` (the OrcaSlicer preset of its category). A value the bridge cannot read becomes
// `null` in the copy; it is never guessed.

import type { AppItem, AppItemCreate, AttributeValue } from '../../adapters/app/client.ts';
import {
  SPOOL_NFC_UID_PATTERN,
  TRAY_INFO_IDX_PATTERN,
  TRAY_UUID_PATTERN,
  type Spool,
  type SpoolCreate,
} from '../../shared/spools.ts';

/** The category every filament item of the bridge goes into; the app cannot rename or delete it. */
export const FILAMENT_CATEGORY = 'Filament';

/** A row of `spool_copy`. */
export type CopyRow = Omit<Spool, 'id'> & { app_id: number };

function text(value: AttributeValue | undefined): string | null {
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed === '' ? null : trimmed;
}

/** A number attribute; numeric texts ("1,75", "250") count as well, as in the app. */
export function numberOf(value: AttributeValue | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.trim().replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

const RANGE = /^(\d+(?:[.,]\d+)?)\s*(?:°\s*C)?\s*(?:(?:–|-|to|bis)\s*(\d+(?:[.,]\d+)?)\s*(?:°\s*C)?)?$/i;

/** A range of the app ("230–250", "240", 240) as its two ends; `null` for anything else. */
export function rangeOf(value: AttributeValue | undefined): { min: number; max: number } | null {
  if (typeof value === 'number')
    return Number.isFinite(value) && value >= 0 ? { min: value, max: value } : null;
  if (typeof value !== 'string') return null;
  const match = RANGE.exec(value.trim());
  if (!match) return null;
  const first = Number(match[1]!.replace(',', '.'));
  const second = match[2] === undefined ? first : Number(match[2].replace(',', '.'));
  return { min: Math.min(first, second), max: Math.max(first, second) };
}

/** A range as the app stores it: "230–250" with an en dash, or "240" when both ends are the same. */
export function rangeText(min: number | undefined, max: number | undefined): string | undefined {
  const low = min ?? max;
  const high = max ?? min;
  if (low === undefined || high === undefined) return undefined;
  return low === high ? String(low) : `${low}–${high}`;
}

/** `#RRGGBB` in uppercase from `RRGGBB`, `#rrggbb` or with an alpha channel; `null` otherwise. */
export function colorHexOf(value: AttributeValue | undefined): string | null {
  if (typeof value !== 'string') return null;
  const match = /^#?([0-9A-Fa-f]{6})(?:[0-9A-Fa-f]{2})?$/.exec(value.trim());
  return match ? `#${match[1]!.toUpperCase()}` : null;
}

/** Spaces, colons and dashes, as readers and apps print IDs; the app drops them as well (AP-32). */
const SEPARATORS = /[\s:-]+/g;

/** A tag UID in the form of the copy: uppercase hex; separators some tools write are dropped. */
export function nfcUidOf(value: AttributeValue | undefined): string | null {
  if (typeof value !== 'string') return null;
  const uid = value.replace(SEPARATORS, '').toUpperCase();
  return SPOOL_NFC_UID_PATTERN.test(uid) ? uid : null;
}

/** An AMS spool ID in the form of the copy, normalised as the app does: uppercase hex, separators dropped. */
export function trayUuidOf(value: AttributeValue | undefined): string | null {
  if (typeof value !== 'string') return null;
  const uuid = value.replace(SEPARATORS, '').toUpperCase();
  return TRAY_UUID_PATTERN.test(uuid) ? uuid : null;
}

/** The app's limit for a preset name, in characters (it also keeps it to one line). */
export const PRESET_NAME_MAX = 120;

/**
 * A preset name of the app: trimmed, `null` for none. The app keeps it to one line of at most 120 characters; a
 * name that breaks that (a broken app) is dropped, not cut, since a cut name would name another preset or none.
 */
function presetNameOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  const control = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
  return name === '' || [...name].length > PRESET_NAME_MAX || control.test(name) ? null : name;
}

function trayInfoIdxOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const idx = value.trim();
  return TRAY_INFO_IDX_PATTERN.test(idx) ? idx : null;
}

/** The row of the copy for an item of the app; `null` for an item that is not filament. */
export function copyRowOf(item: AppItem, syncedAt: string): CopyRow | null {
  if (item.item_type !== 'filament') return null;
  const a = item.attributes;
  const nozzle = rangeOf(a.temp_duese);
  const bed = rangeOf(a.temp_bett);
  return {
    app_id: item.id,
    name: item.name,
    material: text(a.material),
    color_name: text(a.farbe_name),
    color_hex: colorHexOf(a.farbe_hex),
    maker: text(a.hersteller),
    diameter_mm: numberOf(a.durchmesser_mm),
    nozzle_temp_min: nozzle?.min ?? null,
    nozzle_temp_max: nozzle?.max ?? null,
    bed_temp_min: bed?.min ?? null,
    bed_temp_max: bed?.max ?? null,
    quantity_g: Number.isFinite(item.quantity) ? Math.max(0, item.quantity) : 0,
    nominal_weight_g: numberOf(a.nenngewicht_g),
    nfc_uid: nfcUidOf(a.nfc_uid),
    bambu_tray_uuid: trayUuidOf(a.bambu_tray_uuid),
    tray_info_idx: trayInfoIdxOf(a.tray_info_idx),
    // Read-only in the app since AP-32: the spool's own filament ID or the default of its material.
    filament_id: trayInfoIdxOf(item.filament_id) ?? trayInfoIdxOf(a.tray_info_idx),
    // Derived in the app from the item's category (inventory-orca-preset-name); absent from an older app.
    slicer_preset: presetNameOf(item.slicer_preset),
    updated_at: item.updated_at,
    synced_at: syncedAt,
  };
}

export function spoolOf({ app_id, ...rest }: CopyRow): Spool {
  return { id: app_id, ...rest };
}

/**
 * The rows of a refresh. The app keeps a tag UID and an AMS spool ID unique (AP-32); should it hold one twice all
 * the same (data from before AP-32), the most recently changed item keeps it and the others lose it in the copy,
 * so that a scan never finds two spools. `duplicates` counts the values taken away.
 */
export function rowsOf(items: readonly AppItem[], syncedAt: string): { rows: CopyRow[]; duplicates: number } {
  const rows = items
    .map((item) => copyRowOf(item, syncedAt))
    .filter((row): row is CopyRow => row !== null)
    .sort((a, b) =>
      a.updated_at === b.updated_at ? a.app_id - b.app_id : a.updated_at < b.updated_at ? 1 : -1,
    );
  let duplicates = 0;
  for (const key of ['nfc_uid', 'bambu_tray_uuid'] as const) {
    const seen = new Set<string>();
    for (const row of rows) {
      const value = row[key];
      if (value === null) continue;
      if (seen.has(value)) {
        row[key] = null;
        duplicates += 1;
      } else {
        seen.add(value);
      }
    }
  }
  return { rows, duplicates };
}

/** The app's create body for a spool from the panel's form. */
export function appItemCreateOf(input: SpoolCreate): AppItemCreate {
  const attributes: Record<string, AttributeValue> = {};
  const set = (key: string, value: AttributeValue | undefined) => {
    if (value !== undefined) attributes[key] = value;
  };
  set('material', input.material);
  set('zusatz', input.variant);
  set('hersteller', input.maker);
  set('farbe_name', input.color_name);
  set('farbe_hex', input.color_hex);
  set('durchmesser_mm', input.diameter_mm);
  set('temp_duese', rangeText(input.nozzle_temp_min, input.nozzle_temp_max));
  set('temp_bett', rangeText(input.bed_temp_min, input.bed_temp_max));
  set('nenngewicht_g', input.nominal_weight_g);
  set('leergewicht_g', input.empty_weight_g);
  set('bruttogewicht_g', input.gross_weight_g);
  set('nfc_uid', input.nfc_uid);
  set('bambu_tray_uuid', input.bambu_tray_uuid);
  set('tray_info_idx', input.tray_info_idx);

  // With the empty and the gross weight the app computes the quantity itself.
  const fromWeights = input.empty_weight_g !== undefined && input.gross_weight_g !== undefined;
  const quantity = input.quantity_g ?? (fromWeights ? undefined : input.nominal_weight_g);
  return {
    item_type: 'filament',
    category: FILAMENT_CATEGORY,
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(quantity === undefined ? {} : { quantity }),
    attributes,
  };
}
