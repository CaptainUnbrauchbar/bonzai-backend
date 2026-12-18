// What a release would start, as one short value (to-do `release-seen-mapping`). Pure.
//
// A person releases a job after looking at its pre-flight result: the filament mapping (which slot each filament
// comes from) and the warnings. The automatic re-check can rewrite that result at any time (a spool swap), so the
// release names what the person saw – the job's `preflight_fingerprint` – and the bridge releases only while the
// fresh result still stands for it (`compareSeen`):
//   - the mapping must be the same, in the sense of `samePrintMapping` (`use_ams`, every entry of `ams_mapping` and
//     `ams_mapping2` in order); `printMappingKey` is that comparison as a key;
//   - no warning may be new: a warning that appeared after the person looked (a strong colour deviation) is
//     something they see before the print starts; one that went away is not a reason to refuse.
// The value is a fingerprint of the content, not a time: a re-check that changes nothing keeps it. A warning counts
// by what a person tells it from another by – its code, filament, slot and the colours it names – not by its grams,
// which drift with every print while it stays the same warning. The format is the bridge's own; a client copies it.

import { createHash } from 'node:crypto';
import type { PreflightWarning, PrintAmsMapping } from '../../shared/preflight.ts';

/** Hex digits per part: 40 bits, plenty to tell the few results of one job apart. */
const DIGEST_HEX = 10;

/** What of a pre-flight result the value covers (a stored result and a fresh one both have it). */
export type FingerprintSource = {
  print_mapping: PrintAmsMapping | null;
  warnings: readonly PreflightWarning[];
};

/** Whether what the person saw still stands for the fresh result, and if not, why. */
export type SeenComparison = 'current' | 'mapping_changed' | 'new_warning';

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
 * The value of a result: the digest of its mapping, then the digests of its distinct warnings in sorted order,
 * joined by `.`. A job without a result has the value of "no mapping, no warnings".
 */
export function preflightFingerprint(result: FingerprintSource | null): string {
  const mapping = digest(printMappingKey(result?.print_mapping ?? null));
  const warnings = [...new Set((result?.warnings ?? []).map((w) => digest(warningKey(w))))].sort();
  return [mapping, ...warnings].join('.');
}

/**
 * Whether `seen` (a `preflightFingerprint` as a person was shown it) still stands for `result`: `current` with the
 * same mapping and no warning they did not see; `mapping_changed` with another mapping; `new_warning` with the same
 * mapping and a warning that is new. A value the bridge cannot read is not current (`mapping_changed`).
 */
export function compareSeen(seen: string, result: FingerprintSource | null): SeenComparison {
  const [seenMapping, ...seenWarnings] = seen.split('.');
  const [mapping, ...warnings] = preflightFingerprint(result).split('.');
  if (seenMapping !== mapping) return 'mapping_changed';
  const known = new Set(seenWarnings);
  return warnings.every((w) => known.has(w)) ? 'current' : 'new_warning';
}
