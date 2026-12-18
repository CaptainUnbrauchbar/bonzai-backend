// What a release would start, as one short value (to-do `release-seen-mapping`). Pure.
//
// A person releases a job after looking at its pre-flight result: the filament mapping (which slot each filament
// comes from) and the warnings. The automatic re-check can rewrite that result at any time (a spool swap), so the
// release names what the person saw – the job's `preflight_fingerprint` – and the bridge releases only while the
// fresh result still stands for it (`compareSeen`):
//   - the mapping must be the same, in the sense of `samePrintMapping` (`use_ams`, every entry of `ams_mapping` and
//     `ams_mapping2` in order); `printMappingKey` is that comparison as a key;
//   - each mapped slot must hold what the pre-flight read there when the person looked: its material, its colour as
//     the printer reported it and the spool's tag id (`tray_uuid`, for a spool with a Bambu tag). Since colours are
//     matched by family, a light green swapped for a dark green keeps the mapping and brings no warning, yet another
//     spool sits there now: not what the person saw (`slotsKey`). The AMS reports these values unchanged for one
//     spool, so a re-check, or a re-read of the same spool's tag, keeps the value; a spool without a tag counts by
//     material and colour only;
//   - the print options must be the ones the person saw (bed levelling, flow calibration, timelapse: a job edited on
//     hold, to-do `bridge-job-edit-api`); `optionsKey`;
//   - no warning may be new: a warning that appeared after the person looked (a strong colour deviation) is
//     something they see before the print starts; one that went away is not a reason to refuse.
// The value is a fingerprint of the content, not a time: a re-check that changes nothing keeps it. A warning counts
// by what a person tells it from another by – its code, filament, slot and the colours it names – not by its grams,
// which drift with every print while it stays the same warning. The format is the bridge's own; a client copies it.

import { createHash } from 'node:crypto';
import { DEFAULT_PRINT_OPTIONS, type JobPrintOptions } from '../../shared/control.ts';
import type { FilamentMappingEntry, PreflightWarning, PrintAmsMapping } from '../../shared/preflight.ts';

/** Hex digits per part: 40 bits, plenty to tell the few results of one job apart. */
const DIGEST_HEX = 10;

/** What of a pre-flight result the value covers (a stored result and a fresh one both have it). */
export type FingerprintSource = {
  print_mapping: PrintAmsMapping | null;
  warnings: readonly PreflightWarning[];
  filaments?: readonly FilamentMappingEntry[];
  /** The print options a release would start with (a job's `printOptions`); the defaults when not given. */
  print_options?: JobPrintOptions;
};

/** Whether what the person saw still stands for the fresh result, and if not, why. */
export type SeenComparison =
  'current' | 'mapping_changed' | 'spool_changed' | 'options_changed' | 'new_warning';

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, DIGEST_HEX);
}

/**
 * The mapping as a key: two non-null mappings have the same key exactly when `samePrintMapping` calls them the same.
 * `null` (no mapping) has a key of its own.
 */
export function printMappingKey(mapping: PrintAmsMapping | null): string {
  if (mapping === null) return 'none';
  return JSON.stringify([
    mapping.use_ams,
    mapping.ams_mapping,
    mapping.ams_mapping2.map((entry) => [entry.ams_id, entry.slot_id]),
  ]);
}

/**
 * What the mapped slots held, as a key: per mapped filament in order its slot, the slot's material, colour and the
 * spool's tag id. A result stored before these were kept has them as `null`.
 */
export function slotsKey(filaments: readonly FilamentMappingEntry[] | undefined): string {
  const mapped = (filaments ?? [])
    .filter((entry) => entry.status === 'mapped' && entry.target !== null)
    .sort((x, y) => x.filament_id - y.filament_id);
  return JSON.stringify(
    mapped.map((entry) => [
      entry.filament_id,
      entry.target?.kind === 'ams' ? [entry.target.unit, entry.target.slot] : 'external',
      entry.target_material ?? null,
      entry.target_color_hex ?? null,
      entry.target_tray_uuid ?? null,
    ]),
  );
}

/** The print options as a key: bed levelling, flow calibration and timelapse, in that order. */
export function optionsKey(options: JobPrintOptions | undefined): string {
  const { bed_leveling, flow_cali, timelapse } = options ?? DEFAULT_PRINT_OPTIONS;
  return JSON.stringify([bed_leveling, flow_cali, timelapse]);
}

/** A warning as a key: code, filament, slot and the colours it names; not its grams. */
export function warningKey(warning: PreflightWarning): string {
  const target = warning.target;
  return JSON.stringify([
    warning.code,
    warning.filament_id ?? null,
    target === undefined ? null : target.kind === 'external' ? 'external' : [target.unit, target.slot],
    warning.expected ?? null,
    warning.actual ?? null,
  ]);
}

/**
 * The value of a result: the digest of its mapping, the digest of what the mapped slots held, the digest of the
 * print options, then the digests of its distinct warnings in sorted order, joined by `.`. A job without a result
 * has the value of "no mapping, no slots, the default options, no warnings".
 */
export function preflightFingerprint(result: FingerprintSource | null): string {
  const mapping = digest(printMappingKey(result?.print_mapping ?? null));
  const slots = digest(slotsKey(result?.filaments));
  const options = digest(optionsKey(result?.print_options));
  const warnings = [...new Set((result?.warnings ?? []).map((w) => digest(warningKey(w))))].sort();
  return [mapping, slots, options, ...warnings].join('.');
}

/**
 * Whether `seen` (a `preflightFingerprint` as a person was shown it) still stands for `result`: `current` with the
 * same mapping, the same spools in the mapped slots and no warning they did not see; `mapping_changed` with another
 * mapping; `spool_changed` with the same mapping but another spool in a mapped slot; `options_changed` when the
 * print options were changed (a job edited on hold); `new_warning` with a warning that is new. A value the bridge
 * cannot read is not current (`mapping_changed`).
 */
export function compareSeen(seen: string, result: FingerprintSource | null): SeenComparison {
  const [seenMapping, seenSlots, seenOptions, ...seenWarnings] = seen.split('.');
  const [mapping, slots, options, ...warnings] = preflightFingerprint(result).split('.');
  if (seenMapping !== mapping) return 'mapping_changed';
  if (seenSlots !== slots) return 'spool_changed';
  if (seenOptions !== options) return 'options_changed';
  const known = new Set(seenWarnings);
  return warnings.every((w) => known.has(w)) ? 'current' : 'new_warning';
}
