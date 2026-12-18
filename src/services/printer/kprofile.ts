// The K profiles (pressure advance) the printer keeps, and which one a slot gets (AP-33). Pure functions, no I/O.
//
// The printer stores its K profiles itself, each with a filament ID, a name and a nozzle diameter; the answer to
// `extrusion_cali_get` lists them in `filaments` (spike B, `send-cali-get`: `cali_idx` 0, `filament_id` `GFG00`,
// `name` "Bambu PETG Basic", `k_value` "0.029000", `nozzle_diameter` "0.4", `extruder_id` 0). The owner decided on
// 2026-12-18 that the bridge chooses automatically: the profile whose filament ID is the spool's and whose nozzle
// diameter is the nozzle's. Exactly one such profile is selected; none or several leave the printer's default
// (`cali_idx` -1). There is no K-profile field in the app.
//
// Before a print starts (AP-33 step 3; scope section 4 item 5: the printer can lose a slot's profile, e.g. after a
// restart) the bridge selects the profile again for every slot the print uses that holds a spool it wrote: the plan
// below says per slot what to do, the control service does it (`startPrint`). Never for an original Bambu spool,
// whose profile the printer manages. The recordings show `cali_idx` in every status report for every filled tray and
// the external holder (`vir_slot`), always -1; an empty tray reports none.

import type { ApiMessages } from '../../shared/i18n/api/index.ts';
import type { FilamentTarget, PrintAmsMapping, StartWarning } from '../../shared/preflight.ts';
import type { SlotAddress } from './commands.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID, type SlotDetail } from './model.ts';
import { isObject, type Json, type JsonObject } from './report.ts';

/** The printer default: no K profile of its own. */
export const DEFAULT_CALI_IDX = -1;

export type KProfile = {
  cali_idx: number;
  filament_id: string;
  name: string | null;
  /** As the printer reports it, e.g. `"0.029000"`. */
  k_value: string | null;
  /** In mm; `null` when the profile names none the bridge can read. */
  nozzle_diameter: number | null;
  extruder_id: number | null;
};

export type KProfileChoice = {
  cali_idx: number;
  /** `matched`: exactly one profile fits; `none`: no profile fits; `ambiguous`: several fit. */
  reason: 'matched' | 'none' | 'ambiguous';
  /** The name of the matched profile; `null` otherwise. */
  name: string | null;
};

const text = (value: Json | undefined): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

function number(value: Json | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    return Number(value);
  return null;
}

/** The K profiles in the answer to `extrusion_cali_get`. An entry without a `cali_idx` or a filament ID is left out. */
export function parseKProfiles(body: JsonObject): KProfile[] {
  const list = Array.isArray(body.filaments) ? body.filaments.filter(isObject) : [];
  const profiles: KProfile[] = [];
  for (const entry of list) {
    const caliIdx = number(entry.cali_idx);
    const filamentId = text(entry.filament_id);
    if (caliIdx === null || !Number.isInteger(caliIdx) || caliIdx < 0 || filamentId === null) continue;
    const extruder = number(entry.extruder_id);
    profiles.push({
      cali_idx: caliIdx,
      filament_id: filamentId,
      name: text(entry.name),
      k_value: text(entry.k_value),
      nozzle_diameter: number(entry.nozzle_diameter),
      extruder_id: extruder === null ? null : Math.round(extruder),
    });
  }
  return profiles;
}

const sameDiameter = (a: number, b: number) => Math.abs(a - b) < 0.001;

/**
 * The K profile for a slot: the one profile with the spool's filament ID (case ignored) and the nozzle's diameter.
 * None, several, or no nozzle known: the printer default.
 */
export function chooseKProfile(
  profiles: readonly KProfile[],
  filamentId: string,
  nozzleDiameter: number | null,
): KProfileChoice {
  const wanted = filamentId.trim().toUpperCase();
  const fits = profiles.filter(
    (profile) =>
      nozzleDiameter !== null &&
      profile.nozzle_diameter !== null &&
      sameDiameter(profile.nozzle_diameter, nozzleDiameter) &&
      profile.filament_id.toUpperCase() === wanted,
  );
  const [only] = fits;
  if (fits.length === 1 && only) return { cali_idx: only.cali_idx, reason: 'matched', name: only.name };
  return { cali_idx: DEFAULT_CALI_IDX, reason: fits.length === 0 ? 'none' : 'ambiguous', name: null };
}

/** A slot holding a spool the bridge wrote (never an original Bambu spool), as the slot assignment keeps it. */
export type AssignedSlotProfile = SlotAddress & {
  /** The K profile the bridge chose for it (-1 the printer default); `null` when it chose none (its K step failed). */
  caliIdx: number | null;
  /** The spool's filament ID, as the bridge wrote it into the slot; `null` when the spool is not known. */
  filamentId: string | null;
};

/** The slots a print's mapping feeds from, each once: AMS slots, or the external holder. */
export function slotsOfMapping(mapping: PrintAmsMapping): SlotAddress[] {
  if (!mapping.use_ams) return [{ amsId: EXTERNAL_AMS_ID, trayId: EXTERNAL_TRAY_ID }];
  const seen = new Map<string, SlotAddress>();
  for (const entry of mapping.ams_mapping2) {
    // `{ ams_id: 255, slot_id: 255 }` marks a filament the plate does not use.
    if (entry.ams_id === EXTERNAL_AMS_ID) continue;
    seen.set(`${entry.ams_id}/${entry.slot_id}`, { amsId: entry.ams_id, trayId: entry.slot_id });
  }
  return [...seen.values()];
}

/**
 * What to do with one slot's K profile before a start:
 *   - `leave`: the printer shows the profile the bridge chose (`same`), or the slot holds an original Bambu spool
 *     (`bambu`: never touched);
 *   - `select`: send `extrusion_cali_sel` with the bridge's choice, which the printer no longer shows;
 *   - `choose`: the bridge kept no choice (its K step failed): choose again from the printer's profiles, as
 *     `writeSlot` does, and select it if the printer shows another one;
 *   - `unknown`: the bridge cannot tell (the report names no such slot, no `cali_idx` for it, no filament ID): it
 *     leaves the slot as it is and warns. Never a guess.
 */
export type KProfileStep =
  | { kind: 'leave'; why: 'same' | 'bambu' }
  | { kind: 'select'; caliIdx: number; filamentId: string }
  | { kind: 'choose'; filamentId: string }
  | { kind: 'unknown'; why: 'slot_unreported' | 'cali_unreported' | 'filament_unknown' };

export type KProfilePlanEntry = { address: SlotAddress; step: KProfileStep };

const sameAddress = (a: SlotAddress, b: SlotAddress) => a.amsId === b.amsId && a.trayId === b.trayId;
const reportedSlot = (slots: readonly SlotDetail[], address: SlotAddress) =>
  slots.find((slot) => slot.ams_id === address.amsId && slot.tray_id === address.trayId);

/** The step for one slot the print uses that holds an assigned spool, from what the printer reports of it. */
export function kProfileStep(assigned: AssignedSlotProfile, slot: SlotDetail | undefined): KProfileStep {
  if (!slot) return { kind: 'unknown', why: 'slot_unreported' };
  if (slot.bambu === true) return { kind: 'leave', why: 'bambu' };
  if (slot.cali_idx === null) return { kind: 'unknown', why: 'cali_unreported' };
  if (assigned.caliIdx !== null && slot.cali_idx === assigned.caliIdx) return { kind: 'leave', why: 'same' };
  const filamentId = assigned.filamentId ?? slot.tray_info_idx;
  if (filamentId === null) return { kind: 'unknown', why: 'filament_unknown' };
  return assigned.caliIdx === null
    ? { kind: 'choose', filamentId }
    : { kind: 'select', caliIdx: assigned.caliIdx, filamentId };
}

/**
 * The plan before a start: one entry for every slot the print's mapping uses that holds a spool the bridge wrote.
 * Slots without such a spool are not in it: the bridge chose no profile for them.
 */
export function planKProfileReselection(
  mapping: PrintAmsMapping,
  assigned: readonly AssignedSlotProfile[],
  slots: readonly SlotDetail[],
): KProfilePlanEntry[] {
  const plan: KProfilePlanEntry[] = [];
  for (const address of slotsOfMapping(mapping)) {
    const spool = assigned.find((entry) => sameAddress(entry, address));
    if (spool) plan.push({ address, step: kProfileStep(spool, reportedSlot(slots, address)) });
  }
  return plan;
}

/** The slot of a start warning, as the pre-flight names slots. */
export function targetOfSlot(address: SlotAddress): FilamentTarget {
  return address.amsId === EXTERNAL_AMS_ID
    ? { kind: 'external' }
    : { kind: 'ams', unit: address.amsId, slot: address.trayId };
}

/** The warning a job keeps when a slot's K profile could not be checked or selected again before its start. */
export const kProfileWarning = (address: SlotAddress): StartWarning => ({
  code: 'k_profile_not_selected',
  scope: 'moment',
  target: targetOfSlot(address),
});

/** A slot as the panel names it: `A1`–`D4` for an AMS, `HT1` for an AMS HT. */
function slotLabel(unit: number, slot: number): string {
  if (unit >= 128) return `HT${unit - 127}`;
  const letter = unit < 26 ? String.fromCharCode(65 + unit) : `${unit + 1}-`;
  return `${letter}${slot + 1}`;
}

/** The text of a start warning, in the language of `m`. */
export function formatStartWarning(warning: StartWarning, m: ApiMessages): string {
  const t = m.preflight.startWarnings;
  const slot =
    warning.target.kind === 'external'
      ? t.externalSpool
      : t.amsSlot(slotLabel(warning.target.unit, warning.target.slot));
  return t.k_profile_not_selected(slot);
}
