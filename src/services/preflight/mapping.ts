// Pure AMS and external-spool filament mapping (AP-23).
//
// Matching rule (documented in docs/ARCHITECTURE.md):
//   - NEVER match by `tray_info_idx` / `filament_id`: OrcaSlicer 2.5.4 writes its own `OF…` filament ids while
//     the AMS reports Bambu `GF…` ids.
//   - Match strictly by material type (case-insensitive exact match), then by colour: the colour is chosen for the
//     look only, so it is compared as a person names it (`color.ts`: `same`, `similar`, `different`, `unknown`).
//   - Wrong material ALWAYS blocks (including on manual overrides).
//   - While the AMS reads a spool (a slot's tag, after an insert) that slot could hold anything: a filament that
//     needs an automatic choice – by colour, or as "the only slot of the material" – waits until the read ends
//     (`ams_reading`), and so does a manual choice of that very slot. A filament settled without any choice (one
//     equal RGB, or chosen by hand on another slot) is not held up by a read elsewhere: a job mapped entirely by exact
//     matches starts during a read.
//   - Among the loaded slots of the material, in this order: one equal RGB wins (`auto_exact`; a clear slot equal
//     only by its RGB – OrcaSlicer writes `#000000` for `00000000`, read from its source, not yet seen in a sliced
//     file – only while no other slot is `same`, and with a
//     `color_mismatch` warning until a sliced file proves that premise); otherwise, when exactly one slot of the
//     material is `same` or `similar` and every other slot of it (also one an override took) is `different`, that
//     slot wins (`auto_color` or `auto_similar`, no warning: a green for a green is what the person wants); with
//     several `same` or `similar` slots the nearest `same` one wins when it is clearly nearer than every other of
//     them (`auto_color`; when about equally near `same` slots remain, the one whose spool has enough for the
//     filament's grams wins if every other is known to be short, flagged `decided_by_weight`); with none of them, the only loaded slot with the material is taken (`auto_material`)
//     with a `color_mismatch` warning when its colour is `different`.
//   - A tray chosen by a manual override is taken out of the automatic pool.
//   - Anything ambiguous (multiple equal-RGB matches, a `same` slot not clearly nearer than the next `same` or
//     `similar` one, several `similar` slots, a `similar` one beside a slot without a colour or beside an equally
//     unfit one, or an auto-mapped filament sharing a physical tray with any other filament) blocks with
//     `filament_ambiguous` so the job waits in the queue until a person chooses the slot by hand.
//   - External spool is auto-selected only for single-filament prints when it is proven loaded (`present === true`),
//     never from stale `vir_slot` settings while unloaded. Manual override to `{ kind: 'external' }` is allowed
//     on single-filament prints whenever the external spool's configured material matches (warning if `present`
//     is not confirmed).
//   - Produces ready-to-send `project_file` mapping (`use_ams`, `ams_mapping`, `ams_mapping2`).

import type { AmsTray, AmsUnit, ExternalSpool } from '../../shared/printer.ts';
import type {
  AmsMapping2Entry,
  FilamentMappingEntry,
  FilamentTarget,
  ManualFilamentMapping,
  PreflightBlocker,
  PreflightWarning,
  PrintAmsMapping,
} from '../../shared/preflight.ts';
import type { ParsedFilament } from '../../shared/threemf.ts';
import { CLEAR_ALPHA_MAX, colorLabel, compareColors, parseColor } from './color.ts';
import { scopeBlocker, scopeWarning, type UnscopedBlocker, type UnscopedWarning } from './scope.ts';

const AMS_HT_FIRST_ID = 128;

/**
 * A slot whose colour is `same` wins only when it is clearly nearer than every other slot of the material whose
 * colour is `same` or `similar`: the next is at least this many times as far ...
 */
export const CLEARLY_NEARER_RATIO = 2;
/**
 * ... and at least this much farther, one just noticeable difference in OKLab (see `NEAR_DISTANCE` in `color.ts`):
 * two slots a person cannot tell apart from each other are not a choice the bridge makes.
 */
export const CLEARLY_NEARER_GAP = 0.02;

/**
 * What is left on the spool in a slot or the external holder, from the copy of the app's spools (AP-33: the spool
 * assigned to the slot, its `quantity_g`); built by the slot assignment (`spoolRemaining`).
 */
export type SpoolRemainingInfo = {
  target: FilamentTarget;
  remaining_grams: number;
};

export type FilamentMappingInput = {
  filaments: readonly ParsedFilament[];
  ams: readonly AmsUnit[];
  external_spool: ExternalSpool | null;
  overrides?: readonly ManualFilamentMapping[];
  spools?: readonly SpoolRemainingInfo[];
  /** The spools' tag ids per slot, kept with each mapped entry (`target_tray_uuid`); none without. */
  spool_ids?: SpoolIds;
};

/**
 * The tag id (`tray_uuid`, upper case) of the spool in each slot that holds one with a Bambu tag, keyed by
 * `spoolIdKey`. Read inside the bridge from the slot details of the printer's reports (`spoolIdsOfSlots`), never
 * from the snapshot: the snapshot is readable by the slicer's key, the id only by admin and panel.
 */
export type SpoolIds = ReadonlyMap<string, string>;

/** A slot's key in `SpoolIds`: `<unit>/<slot>` for an AMS slot, `external` for the external holder. */
export function spoolIdKey(target: FilamentTarget): string {
  return target.kind === 'external' ? 'external' : `${target.unit}/${target.slot}`;
}

export type FilamentMappingOutput = {
  blockers: PreflightBlocker[];
  warnings: PreflightWarning[];
  entries: FilamentMappingEntry[];
  print_mapping: PrintAmsMapping | null;
};

type LoadedSlot = {
  target: FilamentTarget;
  material: string;
  color_hex: string | null;
  present: boolean | null;
  bambu_spool: boolean | null;
  remain_percent: number | null;
};

export function normalizeMaterial(material: string | null | undefined): string | null {
  if (typeof material !== 'string') return null;
  const trimmed = material.trim().toUpperCase();
  return trimmed === '' ? null : trimmed;
}

/** Strips optional `#` and alpha channel so `#FFFFFF` and `#FFFFFFFF` compare equal. */
export function rgbKey(colorHex: string | null | undefined): string | null {
  if (typeof colorHex !== 'string') return null;
  const clean = colorHex.trim().replace(/^#/, '').toUpperCase();
  if (/^[0-9A-F]{6}([0-9A-F]{2})?$/.test(clean)) return clean.slice(0, 6);
  return null;
}

export function targetKey(target: FilamentTarget): string {
  return target.kind === 'external' ? 'external' : `ams:${target.unit}:${target.slot}`;
}

export function isFilamentUsed(filament: ParsedFilament): boolean {
  if (filament.used_grams === null && filament.used_meters === null) return true;
  return (filament.used_grams ?? 0) > 0 || (filament.used_meters ?? 0) > 0;
}

function findAmsTray(ams: readonly AmsUnit[], unit: number, slot: number): AmsTray | null {
  const foundUnit = ams.find((u) => u.id === unit);
  return foundUnit?.trays.find((t) => t.slot === slot) ?? null;
}

/** The AMS slots whose spool the AMS is reading right now (their filament fields say nothing until it ends). */
function readingAmsSlots(ams: readonly AmsUnit[]): FilamentTarget[] {
  return ams.flatMap((unit) =>
    unit.trays
      .filter((tray) => tray.reading === true)
      .map((tray): FilamentTarget => ({ kind: 'ams', unit: unit.id, slot: tray.slot })),
  );
}

function loadedAmsSlots(ams: readonly AmsUnit[]): LoadedSlot[] {
  const slots: LoadedSlot[] = [];
  for (const unit of ams) {
    for (const tray of unit.trays) {
      const material =
        tray.present === true && tray.reading !== true ? normalizeMaterial(tray.material) : null;
      if (material === null) continue;
      slots.push({
        target: { kind: 'ams', unit: unit.id, slot: tray.slot },
        material,
        color_hex: tray.color_hex,
        present: tray.present,
        bambu_spool: tray.bambu_spool,
        remain_percent: tray.remain_percent,
      });
    }
  }
  return slots;
}

function loadedExternalSlot(external: ExternalSpool | null): LoadedSlot | null {
  if (!external || external.present !== true) return null;
  const material = normalizeMaterial(external.material);
  if (material === null) return null;
  return {
    target: { kind: 'external' },
    material,
    color_hex: external.color_hex,
    present: external.present,
    bambu_spool: external.bambu_spool,
    remain_percent: external.remain_percent,
  };
}

function globalTrayIndex(unit: number, slot: number): number {
  return unit >= AMS_HT_FIRST_ID ? unit : unit * 4 + slot;
}

function buildPrintMapping(
  allFilaments: readonly ParsedFilament[],
  entries: readonly FilamentMappingEntry[],
): PrintAmsMapping | null {
  if (entries.length === 0 || entries.some((e) => e.status !== 'mapped' || e.target === null)) {
    return null;
  }

  const externalEntries = entries.filter((e) => e.target?.kind === 'external');
  if (externalEntries.length > 0) {
    if (entries.length !== 1) return null;
    // Confirmed on the real P2S in spike B run 2:
    // use_ams: false, ams_mapping: [-1], ams_mapping2: [{ ams_id: 255, slot_id: 0 }]
    return {
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    };
  }

  const maxId = Math.max(...allFilaments.map((f) => f.id), ...entries.map((e) => e.filament_id));
  const amsMapping: number[] = Array.from({ length: maxId }, () => -1);
  const amsMapping2: AmsMapping2Entry[] = Array.from({ length: maxId }, () => ({
    ams_id: 255,
    slot_id: 255,
  }));

  for (const entry of entries) {
    const target = entry.target;
    if (!target || target.kind !== 'ams') return null;
    const pos = entry.filament_id - 1;
    amsMapping[pos] = globalTrayIndex(target.unit, target.slot);
    amsMapping2[pos] = { ams_id: target.unit, slot_id: target.slot };
  }

  return { use_ams: true, ams_mapping: amsMapping, ams_mapping2: amsMapping2 };
}

/**
 * Whether a slot holds exactly the colour the file asks for: the same RGB and judged `same`, which ignores the alpha
 * unless both colours give one (OrcaSlicer writes `#000000` for a slot it took the AMS's clear `00000000` from; a
 * file's `#000000FF` against `00000000` is opaque black against clear). A slot without a colour never is one.
 */
function isEqualColor(wanted: string | null, actual: string | null): boolean {
  const wantedRgb = rgbKey(wanted);
  return (
    wantedRgb !== null && wantedRgb === rgbKey(actual) && compareColors(wanted, actual).judgement === 'same'
  );
}

/** Clear filament: an alpha up to `CLEAR_ALPHA_MAX` (Bambu's code is `00000000`). */
function isClear(color: string | null): boolean {
  const parsed = parseColor(color);
  return parsed !== null && parsed.alpha <= CLEAR_ALPHA_MAX;
}

type ColorSlot = { slot: LoadedSlot; distance: number };

/**
 * The slots whose colour is `same` as the wanted one (the candidates) and those that are `same` or `similar` (what
 * a candidate has to be clearly nearer than), each with its distance.
 */
function colorSlots(
  wanted: string | null,
  slots: readonly LoadedSlot[],
): { same: ColorSlot[]; related: ColorSlot[] } {
  const same: ColorSlot[] = [];
  const related: ColorSlot[] = [];
  for (const slot of slots) {
    const { judgement, distance } = compareColors(wanted, slot.color_hex);
    if (distance === null) continue;
    if (judgement === 'same') same.push({ slot, distance });
    if (judgement === 'same' || judgement === 'similar') related.push({ slot, distance });
  }
  return { same, related };
}

/** Whether a slot's spool has enough for the job's grams of a filament: `unknown` when its weight is not known. */
type SpoolSufficiency = 'enough' | 'short' | 'unknown';

/** The nearest `same` slot, and whether the spools' remaining weight (not the colour) settled the choice. */
type NearestChoice = { slot: LoadedSlot; by_weight: boolean };

/**
 * What is left on the spool in a slot, as far as it is known: the copy's weight (`spools`, exact as far as the app
 * knows) when there is one, else a Bambu spool's own estimate (the AMS's fill level times the filament on a full
 * spool as its tag says). `null` when nothing is known (a third-party spool, a tag still being read).
 */
export function knownRemainingGrams(
  target: FilamentTarget,
  ams: readonly AmsUnit[],
  spools: readonly SpoolRemainingInfo[],
): { grams: number; estimated: boolean } | null {
  const key = targetKey(target);
  const copy = spools.filter((spool) => targetKey(spool.target) === key).at(-1);
  if (copy !== undefined) return { grams: copy.remaining_grams, estimated: false };
  if (target.kind !== 'ams') return null;
  const tray = findAmsTray(ams, target.unit, target.slot);
  const nominal = tray?.nominal_weight_g ?? null;
  if (tray?.bambu_spool === true && tray.remain_percent !== null && nominal !== null) {
    return { grams: (tray.remain_percent / 100) * nominal, estimated: true };
  }
  return null;
}

/**
 * The nearest `same` slot when it is clearly nearer than every other `same` or `similar` slot
 * (`CLEARLY_NEARER_RATIO` times as far and `CLEARLY_NEARER_GAP` farther), otherwise `null`: about equally near
 * slots, or a `similar` one nearer than the `same` one, are a choice for a person.
 *
 * Exception (to-do `preflight-slot-choice-by-weight`): when the slots about equally near – the nearest and every
 * other that is not clearly farther – are all `same`, the spools' remaining weight settles it: the one slot whose
 * spool has enough for the filament's grams (`sufficiency`) wins when every other of them is known to be short.
 * A weight that is unknown never decides; with several slots enough or none, the choice stays a person's.
 */
function clearlyNearest(
  same: readonly ColorSlot[],
  related: readonly ColorSlot[],
  sufficiency: (slot: LoadedSlot) => SpoolSufficiency,
): NearestChoice | null {
  const nearest = [...same].sort((x, y) => x.distance - y.distance)[0];
  if (nearest === undefined) return null;
  const next = related
    .filter((other) => other.slot !== nearest.slot)
    .sort((x, y) => x.distance - y.distance)[0];
  if (next === undefined) return { slot: nearest.slot, by_weight: false };
  const isClearlyNearer = (other: ColorSlot): boolean =>
    other.distance >= CLEARLY_NEARER_RATIO * nearest.distance &&
    other.distance - nearest.distance >= CLEARLY_NEARER_GAP;
  if (isClearlyNearer(next)) return { slot: nearest.slot, by_weight: false };

  // About equally near: only `same` slots may be settled by weight, the colour rules stay above it.
  const contenders = related.filter((other) => other.slot === nearest.slot || !isClearlyNearer(other));
  if (contenders.length < 2 || contenders.some((other) => !same.some((s) => s.slot === other.slot)))
    return null;
  const states = contenders.map((other) => ({ slot: other.slot, state: sufficiency(other.slot) }));
  const enough = states.filter((entry) => entry.state === 'enough');
  if (enough.length !== 1 || states.some((entry) => entry.state === 'unknown')) return null;
  return { slot: (enough[0] as { slot: LoadedSlot }).slot, by_weight: true };
}

/**
 * Warns about the colour of a mapped slot: `color_unknown` when the file asks for a colour and the slot reports
 * none, `color_mismatch` only when the two are `different` (a strong deviation). A colour that is `same` or
 * `similar` (a darker green for a green, cream for white) gives no warning; a file without a colour asks for
 * nothing. The colours are shown with their alpha when it is not opaque (`colorLabel`): clear `#00000000` is never
 * shown as black.
 */
function checkColorWarning(
  filament: ParsedFilament,
  target: FilamentTarget,
  actualColor: string | null,
  warnings: UnscopedWarning[],
): void {
  const expected = colorLabel(filament.color_hex);
  if (expected === null || parseColor(filament.color_hex) === null) return;
  const { judgement } = compareColors(filament.color_hex, actualColor);
  if (judgement === 'unknown') {
    // The slot reports no colour: nothing proves the right one is loaded.
    warnings.push({ code: 'color_unknown', filament_id: filament.id, target, expected });
  } else if (judgement === 'different') {
    warnings.push({
      code: 'color_mismatch',
      filament_id: filament.id,
      target,
      expected,
      actual: colorLabel(actualColor) ?? '?',
    });
  }
}

/**
 * The grams a job takes from each slot, all its filaments mapped there together, keyed by `targetKey`: only mapped
 * entries with grams count. The low-filament warning and the run-out forecast of a release (`forecastRunout`) read
 * the same sums.
 */
export function gramsByTarget(
  entries: readonly Pick<FilamentMappingEntry, 'status' | 'target' | 'used_grams'>[],
): Map<string, { target: FilamentTarget; grams: number }> {
  const byTarget = new Map<string, { target: FilamentTarget; grams: number }>();
  for (const entry of entries) {
    if (
      entry.status !== 'mapped' ||
      entry.target === null ||
      entry.used_grams === null ||
      entry.used_grams <= 0
    )
      continue;
    const key = targetKey(entry.target);
    const prev = byTarget.get(key);
    byTarget.set(key, { target: entry.target, grams: (prev?.grams ?? 0) + entry.used_grams });
  }
  return byTarget;
}

/**
 * Warns (`low_filament`, never a blocker) about a slot whose spool has less left than the job takes from it, all its
 * filaments mapped there together: from the copy's weight (`spools`, exact as far as the app knows) when there is
 * one, else from a Bambu spool's own estimate (`estimated: true`). An unknown weight gives no warning.
 */
function checkRemainingWarnings(
  entries: readonly FilamentMappingEntry[],
  ams: readonly AmsUnit[],
  spools: readonly SpoolRemainingInfo[],
  warnings: UnscopedWarning[],
): void {
  for (const [, { target, grams }] of gramsByTarget(entries)) {
    const known = knownRemainingGrams(target, ams, spools);
    if (known !== null && grams > known.grams) {
      warnings.push({
        code: 'low_filament',
        target,
        required_grams: Math.round(grams * 100) / 100,
        remaining_grams: Math.round(known.grams * 100) / 100,
        estimated: known.estimated,
      });
    }
  }
}

/** Maps every used filament of a plate to a loaded AMS tray or the external spool. Pure, deterministic. */
export function mapFilaments({
  filaments,
  ams,
  external_spool,
  overrides = [],
  spools = [],
  spool_ids: spoolIds = new Map(),
}: FilamentMappingInput): FilamentMappingOutput {
  const blockers: UnscopedBlocker[] = [];
  const warnings: UnscopedWarning[] = [];

  const used = filaments.filter(isFilamentUsed).sort((a, b) => a.id - b.id);
  if (used.length === 0) {
    blockers.push({ code: 'no_filaments_in_file' });
    return { blockers: blockers.map(scopeBlocker), warnings: [], entries: [], print_mapping: null };
  }

  const overrideMap = new Map<number, FilamentTarget>();
  for (const ov of overrides) overrideMap.set(ov.filament_id, ov.target);
  const usedIds = new Set(used.map((f) => f.id));
  for (const [filamentId, target] of overrideMap) {
    if (!usedIds.has(filamentId)) {
      warnings.push({ code: 'override_filament_not_used', filament_id: filamentId, target });
    }
  }

  const allowExternal = used.length === 1;
  const amsPool = loadedAmsSlots(ams);
  const extLoaded = allowExternal ? loadedExternalSlot(external_spool) : null;
  const loadedPool: LoadedSlot[] = extLoaded ? [...amsPool, extLoaded] : amsPool;
  // A tray a person chose for a used filament is theirs: the automatic match never picks it for another filament.
  const manuallyClaimed = new Set<string>();
  for (const filament of used) {
    const manual = overrideMap.get(filament.id);
    if (manual) manuallyClaimed.add(targetKey(manual));
  }
  const autoPool = loadedPool.filter((slot) => !manuallyClaimed.has(targetKey(slot.target)));
  // A slot being read could hold any material in any colour: until the read ends, no automatic choice is safe – not
  // by colour, and not as "the only slot of the material", since the spool being read could be a second one.
  const reading = readingAmsSlots(ams);
  const readingKeys = new Set(reading.map(targetKey));
  const readingForAuto = reading.filter((target) => !manuallyClaimed.has(targetKey(target)));

  const entries: FilamentMappingEntry[] = [];

  for (const filament of used) {
    const requiredMaterial = normalizeMaterial(filament.type);
    // Shown to a person: every loaded slot with the material, also one claimed by an override.
    const candidateTargets = requiredMaterial
      ? loadedPool.filter((slot) => slot.material === requiredMaterial).map((slot) => slot.target)
      : [];
    const matchingCandidates = requiredMaterial
      ? autoPool.filter((slot) => slot.material === requiredMaterial)
      : [];

    const manualTarget = overrideMap.get(filament.id);
    if (manualTarget) {
      if (manualTarget.kind === 'external') {
        if (!allowExternal) {
          blockers.push({
            code: 'external_spool_multi_filament',
            filament_id: filament.id,
            target: manualTarget,
          });
          entries.push({
            filament_id: filament.id,
            type: filament.type,
            color_hex: filament.color_hex,
            used_grams: filament.used_grams,
            status: 'mismatch',
            match_kind: 'unmapped',
            target: null,
            candidates: candidateTargets,
          });
          continue;
        }
        const extMaterial = normalizeMaterial(external_spool?.material);
        if (!external_spool || extMaterial === null) {
          blockers.push({
            code: 'filament_target_empty',
            filament_id: filament.id,
            target: manualTarget,
          });
          entries.push({
            filament_id: filament.id,
            type: filament.type,
            color_hex: filament.color_hex,
            used_grams: filament.used_grams,
            status: 'unmapped',
            match_kind: 'unmapped',
            target: null,
            candidates: candidateTargets,
          });
          continue;
        }
        if (requiredMaterial === null || extMaterial !== requiredMaterial) {
          blockers.push({
            code: 'filament_material_mismatch',
            filament_id: filament.id,
            target: manualTarget,
            expected: requiredMaterial ?? filament.type,
            actual: extMaterial,
          });
          entries.push({
            filament_id: filament.id,
            type: filament.type,
            color_hex: filament.color_hex,
            used_grams: filament.used_grams,
            status: 'mismatch',
            match_kind: 'unmapped',
            target: null,
            candidates: candidateTargets,
          });
          continue;
        }
        checkColorWarning(filament, manualTarget, external_spool.color_hex, warnings);
        if (external_spool.present !== true) {
          warnings.push({
            code: 'external_spool_unverified',
            filament_id: filament.id,
            target: manualTarget,
          });
        }
        entries.push({
          filament_id: filament.id,
          type: filament.type,
          color_hex: filament.color_hex,
          used_grams: filament.used_grams,
          status: 'mapped',
          match_kind: 'manual',
          target: manualTarget,
          candidates: candidateTargets,
        });
        continue;
      }

      // Manual AMS target
      if (readingKeys.has(targetKey(manualTarget))) {
        blockers.push({ code: 'ams_reading', filament_id: filament.id, target: manualTarget });
        entries.push({
          filament_id: filament.id,
          type: filament.type,
          color_hex: filament.color_hex,
          used_grams: filament.used_grams,
          status: 'unmapped',
          match_kind: 'unmapped',
          target: null,
          candidates: candidateTargets,
        });
        continue;
      }
      const tray = findAmsTray(ams, manualTarget.unit, manualTarget.slot);
      const trayMaterial = tray?.present === true ? normalizeMaterial(tray.material) : null;
      if (!tray || tray.present !== true || trayMaterial === null) {
        blockers.push({
          code: 'filament_target_empty',
          filament_id: filament.id,
          target: manualTarget,
        });
        entries.push({
          filament_id: filament.id,
          type: filament.type,
          color_hex: filament.color_hex,
          used_grams: filament.used_grams,
          status: 'unmapped',
          match_kind: 'unmapped',
          target: null,
          candidates: candidateTargets,
        });
        continue;
      }
      if (requiredMaterial === null || trayMaterial !== requiredMaterial) {
        blockers.push({
          code: 'filament_material_mismatch',
          filament_id: filament.id,
          target: manualTarget,
          expected: requiredMaterial ?? filament.type,
          actual: trayMaterial,
        });
        entries.push({
          filament_id: filament.id,
          type: filament.type,
          color_hex: filament.color_hex,
          used_grams: filament.used_grams,
          status: 'mismatch',
          match_kind: 'unmapped',
          target: null,
          candidates: candidateTargets,
        });
        continue;
      }
      checkColorWarning(filament, manualTarget, tray.color_hex, warnings);
      entries.push({
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        used_grams: filament.used_grams,
        status: 'mapped',
        match_kind: 'manual',
        target: manualTarget,
        candidates: candidateTargets,
      });
      continue;
    }

    // Automatic mapping: match by material type, then colour ONLY (never by tray_info_idx / filament_id).
    // (When every slot with the material is taken by an override, the filament falls through to "ambiguous".)
    // A slot being read: the filament waits wherever it needs a choice (`waitForRead`), not for one equal RGB.
    const readingTarget = readingForAuto[0];
    const waitForRead = (target: FilamentTarget): void => {
      blockers.push({ code: 'ams_reading', filament_id: filament.id, target });
      entries.push({
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        used_grams: filament.used_grams,
        status: 'unmapped',
        match_kind: 'unmapped',
        target: null,
        candidates: candidateTargets,
      });
    };

    if (candidateTargets.length === 0 && readingTarget !== undefined) {
      // The spool being read may be the material.
      waitForRead(readingTarget);
      continue;
    }

    if (candidateTargets.length === 0) {
      blockers.push({
        code: 'filament_no_matching_material',
        filament_id: filament.id,
        expected: requiredMaterial ?? filament.type,
      });
      entries.push({
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        used_grams: filament.used_grams,
        status: 'unmapped',
        match_kind: 'unmapped',
        target: null,
        candidates: [],
      });
      continue;
    }

    let exactColorMatches = matchingCandidates.filter((slot) =>
      isEqualColor(filament.color_hex, slot.color_hex),
    );
    // OrcaSlicer writes a clear slot's colour without its alpha (`#000000` for `00000000`) – read from its source
    // (src/slic3r/GUI/Plater.cpp on its main branch, 2026-12-18; the slicer here is 2.5.4), not yet seen in a sliced
    // file (to-do `threemf-real-fixtures`) – so a clear slot equal only by its RGB could as well be meant as black:
    // it wins only while no other slot of the material is the same colour (with one, a person chooses), and it is
    // warned about, as black on clear is a strong deviation should the premise be wrong. That choice depends on the
    // colours of the other slots, so it waits for a read like any choice by colour.
    const onlyExact = exactColorMatches.length === 1 ? exactColorMatches[0] : undefined;
    const clearForBlack =
      onlyExact !== undefined && isClear(onlyExact.color_hex) && !isClear(filament.color_hex);
    if (clearForBlack && readingTarget !== undefined) {
      waitForRead(readingTarget);
      continue;
    }
    if (clearForBlack) {
      const alike = new Set(colorSlots(filament.color_hex, matchingCandidates).same.map((s) => s.slot));
      exactColorMatches = matchingCandidates.filter((slot) => slot === onlyExact || alike.has(slot));
    }

    if (exactColorMatches.length === 1) {
      const winner = exactColorMatches[0] as LoadedSlot;
      if (clearForBlack) {
        warnings.push({
          code: 'color_mismatch',
          filament_id: filament.id,
          target: winner.target,
          expected: colorLabel(filament.color_hex) ?? '?',
          actual: colorLabel(winner.color_hex) ?? '?',
        });
      }
      entries.push({
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        used_grams: filament.used_grams,
        status: 'mapped',
        match_kind: 'auto_exact',
        target: winner.target,
        candidates: candidateTargets,
      });
      continue;
    }

    if (exactColorMatches.length > 1) {
      const exactTargets = exactColorMatches.map((s) => s.target);
      blockers.push({
        code: 'filament_ambiguous',
        filament_id: filament.id,
        expected: requiredMaterial ?? filament.type,
        candidates: exactTargets,
      });
      entries.push({
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        used_grams: filament.used_grams,
        status: 'ambiguous',
        match_kind: 'unmapped',
        target: null,
        candidates: exactTargets,
      });
      continue;
    }

    // Everything below chooses by colour or as "the only slot of the material": not while a spool is being read.
    if (readingTarget !== undefined) {
      waitForRead(readingTarget);
      continue;
    }

    // No equal colour. The one slot of the material near the colour (`same` or `similar`) wins while every other
    // slot of the material – also one an override took – is a different colour: a green for a green.
    const { same: sameColor, related } = colorSlots(filament.color_hex, matchingCandidates);
    const materialSlots = loadedPool.filter((slot) => slot.material === requiredMaterial);
    const sole = related.length === 1 ? related[0] : undefined;
    if (
      sole !== undefined &&
      materialSlots.every(
        (slot) =>
          slot === sole.slot || compareColors(filament.color_hex, slot.color_hex).judgement === 'different',
      )
    ) {
      entries.push({
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        used_grams: filament.used_grams,
        status: 'mapped',
        match_kind: sameColor.length === 1 ? 'auto_color' : 'auto_similar',
        target: sole.slot.target,
        candidates: candidateTargets,
      });
      continue;
    }

    // Several near: the slots whose colour a person calls the same are the candidates (a slot without a colour never
    // is one), and the nearest wins when it is clearly nearer than every other `same` or `similar` slot.
    if (sameColor.length > 0) {
      const winner = clearlyNearest(sameColor, related, (slot) => {
        const grams = filament.used_grams;
        const known = knownRemainingGrams(slot.target, ams, spools);
        if (grams === null || grams <= 0 || known === null) return 'unknown';
        return grams <= known.grams ? 'enough' : 'short';
      });
      if (winner !== null) {
        entries.push({
          filament_id: filament.id,
          type: filament.type,
          color_hex: filament.color_hex,
          used_grams: filament.used_grams,
          status: 'mapped',
          match_kind: 'auto_color',
          target: winner.slot.target,
          candidates: candidateTargets,
          ...(winner.by_weight ? { decided_by_weight: true as const } : {}),
        });
        continue;
      }
      // The choice for a person: every slot of the material in the same or a similar colour.
      const sameTargets = related.map((s) => s.slot.target);
      blockers.push({
        code: 'filament_ambiguous',
        filament_id: filament.id,
        expected: requiredMaterial ?? filament.type,
        candidates: sameTargets,
      });
      entries.push({
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        used_grams: filament.used_grams,
        status: 'ambiguous',
        match_kind: 'unmapped',
        target: null,
        candidates: sameTargets,
      });
      continue;
    }

    // No slot of the material has the same colour: unambiguous only if exactly one loaded slot holds the material
    // at all; among several the nearest is never guessed, since none fits. A slot that is left over because an
    // override took the others is a guess, not a match.
    if (matchingCandidates.length === 1 && candidateTargets.length === 1) {
      const sole = matchingCandidates[0] as LoadedSlot;
      checkColorWarning(filament, sole.target, sole.color_hex, warnings);
      entries.push({
        filament_id: filament.id,
        type: filament.type,
        color_hex: filament.color_hex,
        used_grams: filament.used_grams,
        status: 'mapped',
        match_kind: 'auto_material',
        target: sole.target,
        candidates: candidateTargets,
      });
      continue;
    }

    // Several slots hold the material, none of them in the same colour -> ambiguous. The choice shown: the slots in a
    // similar colour when there are several, else every slot of the material.
    const choice = related.length > 1 ? related.map((s) => s.slot.target) : candidateTargets;
    blockers.push({
      code: 'filament_ambiguous',
      filament_id: filament.id,
      expected: requiredMaterial ?? filament.type,
      candidates: choice,
    });
    entries.push({
      filament_id: filament.id,
      type: filament.type,
      color_hex: filament.color_hex,
      used_grams: filament.used_grams,
      status: 'ambiguous',
      match_kind: 'unmapped',
      target: null,
      candidates: choice,
    });
  }

  // Cross-filament conflict check: an automatically mapped filament never silently shares its tray with any other
  // filament, automatic or manual. Only deliberate manual overrides may put two filaments on one tray.
  const claimsByTarget = new Map<string, FilamentMappingEntry[]>();
  for (const entry of entries) {
    if (entry.status !== 'mapped' || entry.target === null) continue;
    const key = targetKey(entry.target);
    const list = claimsByTarget.get(key) ?? [];
    list.push(entry);
    claimsByTarget.set(key, list);
  }
  for (const claimed of claimsByTarget.values()) {
    if (claimed.length <= 1) continue;
    for (const entry of claimed) {
      if (entry.match_kind === 'manual') continue;
      const conflictTarget = entry.target as FilamentTarget;
      entry.status = 'ambiguous';
      entry.match_kind = 'unmapped';
      entry.target = null;
      blockers.push({
        code: 'filament_ambiguous',
        filament_id: entry.filament_id,
        expected: normalizeMaterial(entry.type) ?? entry.type,
        candidates: entry.candidates.length > 0 ? entry.candidates : [conflictTarget],
      });
    }
  }

  // Remaining-filament warnings on all successfully mapped targets.
  checkRemainingWarnings(entries, ams, spools, warnings);

  // A spool fed from the external holder while the print maps to the AMS: how the P2S handles that start is not
  // verified, so a person should unload it first.
  if (
    external_spool?.in_use === true &&
    entries.some((e) => e.status === 'mapped' && e.target?.kind === 'ams')
  ) {
    warnings.push({ code: 'external_spool_loaded', target: { kind: 'external' } });
  }

  const printMapping = blockers.length === 0 ? buildPrintMapping(filaments, entries) : null;
  return {
    blockers: blockers.map(scopeBlocker),
    warnings: warnings.map(scopeWarning),
    // What the pre-flight read in each mapped slot: shown beside the file's colour, covered by the release's value.
    entries: entries.map((entry) =>
      entry.status === 'mapped' && entry.target !== null
        ? { ...entry, ...readTarget(entry.target, ams, external_spool, spoolIds) }
        : entry,
    ),
    print_mapping: printMapping,
  };
}

/** What a slot held when the pre-flight read it: material, colour and the spool's tag id, as the printer gave them. */
function readTarget(
  target: FilamentTarget,
  ams: readonly AmsUnit[],
  external: ExternalSpool | null,
  spoolIds: SpoolIds,
): Pick<FilamentMappingEntry, 'target_material' | 'target_color_hex' | 'target_tray_uuid'> {
  const spool = target.kind === 'external' ? external : findAmsTray(ams, target.unit, target.slot);
  return {
    target_material: spool?.material ?? null,
    target_color_hex: spool?.color_hex ?? null,
    target_tray_uuid: spoolIds.get(spoolIdKey(target)) ?? null,
  };
}

/**
 * Whether two ready-to-send mappings send the same: the same `use_ams` and the same entries in the same order. The
 * start (AP-24) sends only when the mapping of phase `start` equals the one the person released; `null` (none)
 * equals nothing.
 */
export function samePrintMapping(a: PrintAmsMapping | null, b: PrintAmsMapping | null): boolean {
  if (a === null || b === null) return false;
  return (
    a.use_ams === b.use_ams &&
    a.ams_mapping.length === b.ams_mapping.length &&
    a.ams_mapping.every((tray, i) => tray === b.ams_mapping[i]) &&
    a.ams_mapping2.length === b.ams_mapping2.length &&
    a.ams_mapping2.every(
      (entry, i) =>
        entry.ams_id === b.ams_mapping2[i]?.ams_id && entry.slot_id === b.ams_mapping2[i]?.slot_id,
    )
  );
}
