// Pure AMS and external-spool filament mapping (AP-23).
//
// Matching rule (documented in docs/ARCHITECTURE.md):
//   - NEVER match by `tray_info_idx` / `filament_id`: OrcaSlicer 2.5.4 writes its own `OF…` filament ids while
//     the AMS reports Bambu `GF…` ids.
//   - Match strictly by material type (case-insensitive exact match), then by colour: the colour is chosen for the
//     look only, so it is compared as a person sees it (`color.ts`: `same`, `different`, `unknown`).
//   - Wrong material ALWAYS blocks (including on manual overrides).
//   - Among the loaded slots of the material, in this order: one equal RGB wins (`auto_exact`); otherwise the slots
//     whose colour is `same` are the candidates and the nearest wins when it is clearly nearer than the next
//     (`auto_color`, no warning); with none of them, the only loaded slot with the material is taken
//     (`auto_material`) with a `color_mismatch` warning when its colour is `different`.
//   - A tray chosen by a manual override is taken out of the automatic pool.
//   - Anything ambiguous (multiple equal-RGB matches, several `same` slots none clearly nearest, several slots of
//     the material none of them `same` – the nearest is never guessed –, or an auto-mapped filament sharing a
//     physical tray with any other filament) blocks with `filament_ambiguous` so the job waits in the queue until a
//     person chooses the slot by hand.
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
import { compareColors, parseColor } from './color.ts';
import { scopeBlocker, scopeWarning, type UnscopedBlocker, type UnscopedWarning } from './scope.ts';

/** Standard Bambu spool capacity used to estimate remaining grams when only `remain_percent` is known. */
const BAMBU_SPOOL_GRAMS = 1000;
const AMS_HT_FIRST_ID = 128;

/**
 * Among several slots whose colour is `same`, the nearest wins only when it is clearly nearer than the next: the
 * next is at least this many times as far ...
 */
export const CLEARLY_NEARER_RATIO = 2;
/**
 * ... and at least this much farther, one just noticeable difference in OKLab (see `NEAR_DISTANCE` in `color.ts`):
 * two slots a person cannot tell apart from each other are not a choice the bridge makes.
 */
export const CLEARLY_NEARER_GAP = 0.02;

/** Optional inventory remaining weight for a specific tray or external spool (Phase 3 / AP-33). */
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
};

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

function loadedAmsSlots(ams: readonly AmsUnit[]): LoadedSlot[] {
  const slots: LoadedSlot[] = [];
  for (const unit of ams) {
    for (const tray of unit.trays) {
      const material = tray.present === true ? normalizeMaterial(tray.material) : null;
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
 * Whether a slot holds exactly the colour the file asks for: the same RGB (alpha ignored, as `rgbKey`), both
 * colours known and judged `same` (so a slot without a colour, `00000000`, or a clear filament against an opaque
 * one of the same RGB is not an equal colour).
 */
function isEqualColor(wanted: string | null, actual: string | null): boolean {
  const wantedRgb = rgbKey(wanted);
  return (
    wantedRgb !== null && wantedRgb === rgbKey(actual) && compareColors(wanted, actual).judgement === 'same'
  );
}

type SameColorSlot = { slot: LoadedSlot; distance: number };

/** The slots whose colour a person calls the same as the wanted one, each with its distance. */
function sameColorSlots(wanted: string | null, slots: readonly LoadedSlot[]): SameColorSlot[] {
  const same: SameColorSlot[] = [];
  for (const slot of slots) {
    const { judgement, distance } = compareColors(wanted, slot.color_hex);
    if (judgement === 'same' && distance !== null) same.push({ slot, distance });
  }
  return same;
}

/**
 * The nearest of the `same` slots when it is clearly nearer than the next (`CLEARLY_NEARER_RATIO` times as far
 * and `CLEARLY_NEARER_GAP` farther), otherwise `null`: about equally near slots are a choice for a person.
 */
function clearlyNearest(same: readonly SameColorSlot[]): LoadedSlot | null {
  const [nearest, next] = [...same].sort((x, y) => x.distance - y.distance);
  if (nearest === undefined) return null;
  if (next === undefined) return nearest.slot;
  const clearly =
    next.distance >= CLEARLY_NEARER_RATIO * nearest.distance &&
    next.distance - nearest.distance >= CLEARLY_NEARER_GAP;
  // To-do `preflight-spool-remaining`: this is where the spools' remaining weight is to settle two about equally
  // near slots (the one with enough filament for the print). Until then they stay ambiguous.
  return clearly ? nearest.slot : null;
}

/**
 * Warns about the colour of a mapped slot: `color_unknown` when the file asks for a colour and the slot reports
 * none, `color_mismatch` only when the two are `different` (a strong deviation). A colour that is `same` but not
 * equal (a darker green for a green) gives no warning; a file without a colour asks for nothing.
 */
function checkColorWarning(
  filament: ParsedFilament,
  target: FilamentTarget,
  actualColor: string | null,
  warnings: UnscopedWarning[],
): void {
  const expectedRgb = rgbKey(filament.color_hex);
  if (expectedRgb === null || parseColor(filament.color_hex) === null) return;
  const { judgement } = compareColors(filament.color_hex, actualColor);
  if (judgement === 'unknown') {
    // The slot reports no colour: nothing proves the right one is loaded.
    warnings.push({ code: 'color_unknown', filament_id: filament.id, target, expected: `#${expectedRgb}` });
  } else if (judgement === 'different') {
    warnings.push({
      code: 'color_mismatch',
      filament_id: filament.id,
      target,
      expected: `#${expectedRgb}`,
      actual: `#${rgbKey(actualColor) ?? '?'}`,
    });
  }
}

function checkRemainingWarnings(
  entries: readonly FilamentMappingEntry[],
  ams: readonly AmsUnit[],
  spools: readonly SpoolRemainingInfo[],
  warnings: UnscopedWarning[],
): void {
  const requiredByTarget = new Map<string, { target: FilamentTarget; grams: number }>();
  for (const entry of entries) {
    if (
      entry.status !== 'mapped' ||
      entry.target === null ||
      entry.used_grams === null ||
      entry.used_grams <= 0
    )
      continue;
    const key = targetKey(entry.target);
    const prev = requiredByTarget.get(key);
    requiredByTarget.set(key, {
      target: entry.target,
      grams: (prev?.grams ?? 0) + entry.used_grams,
    });
  }

  const inventoryByTarget = new Map<string, number>();
  for (const spool of spools) {
    inventoryByTarget.set(targetKey(spool.target), spool.remaining_grams);
  }

  for (const [key, { target, grams }] of requiredByTarget) {
    const exact = inventoryByTarget.get(key);
    if (exact !== undefined) {
      if (grams > exact) {
        warnings.push({
          code: 'low_filament',
          target,
          required_grams: Math.round(grams * 100) / 100,
          remaining_grams: Math.round(exact * 100) / 100,
          estimated: false,
        });
      }
      continue;
    }

    if (target.kind === 'ams') {
      const tray = findAmsTray(ams, target.unit, target.slot);
      if (tray?.bambu_spool === true && tray.remain_percent !== null) {
        const estimatedRemaining = (tray.remain_percent / 100) * BAMBU_SPOOL_GRAMS;
        if (grams > estimatedRemaining) {
          warnings.push({
            code: 'low_filament',
            target,
            required_grams: Math.round(grams * 100) / 100,
            remaining_grams: Math.round(estimatedRemaining * 100) / 100,
            estimated: true,
          });
        }
      }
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

    const exactColorMatches = matchingCandidates.filter((slot) =>
      isEqualColor(filament.color_hex, slot.color_hex),
    );

    if (exactColorMatches.length === 1) {
      const winner = exactColorMatches[0] as LoadedSlot;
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

    // No equal colour: the slots whose colour a person calls the same are the candidates (a slot without a colour
    // never is one), and the nearest wins when it is clearly nearer than the next.
    const sameColor = sameColorSlots(filament.color_hex, matchingCandidates);
    if (sameColor.length > 0) {
      const winner = clearlyNearest(sameColor);
      if (winner !== null) {
        entries.push({
          filament_id: filament.id,
          type: filament.type,
          color_hex: filament.color_hex,
          used_grams: filament.used_grams,
          status: 'mapped',
          match_kind: 'auto_color',
          target: winner.target,
          candidates: candidateTargets,
        });
        continue;
      }
      const sameTargets = sameColor.map((s) => s.slot.target);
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

    // Several slots hold the material, none of them in the same colour -> ambiguous.
    blockers.push({
      code: 'filament_ambiguous',
      filament_id: filament.id,
      expected: requiredMaterial ?? filament.type,
      candidates: candidateTargets,
    });
    entries.push({
      filament_id: filament.id,
      type: filament.type,
      color_hex: filament.color_hex,
      used_grams: filament.used_grams,
      status: 'ambiguous',
      match_kind: 'unmapped',
      target: null,
      candidates: candidateTargets,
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
    entries,
    print_mapping: printMapping,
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
