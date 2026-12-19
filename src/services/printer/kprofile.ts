// The K profiles (pressure advance) the printer keeps, and which one a slot gets (AP-33). Pure functions, no I/O.
//
// The printer stores its K profiles itself, each with a filament ID, a name and a nozzle diameter; the answer to
// `extrusion_cali_get` lists them in `filaments` (spike B, `send-cali-get`: `cali_idx` 0, `filament_id` `GFG00`,
// `name` "Bambu PETG Basic", `k_value` "0.029000", `nozzle_diameter` "0.4", `extruder_id` 0). The owner decided on
// 2026-12-18 that the bridge chooses automatically: the profile whose filament ID is the spool's and whose nozzle
// diameter is the nozzle's. Exactly one such profile is selected; none or several leave the printer's default
// (`cali_idx` -1). There is no K-profile field in the app.
//
// One rule everywhere (`kProfileTarget`), for a slot just written and before a start: exactly one profile fits →
// that one; none or several → the printer default, **except** that a profile the slot shows already and that fits
// (one of several a person selected at the printer) is kept – never back to "no profile" while the printer has one
// that fits. The profiles are those the printer lists for the nozzle it has now.
//
// Before a print starts (AP-33 step 3; scope section 4 item 5: the printer can lose a slot's profile, e.g. after a
// restart) the bridge checks every slot the print uses that holds a spool it wrote: the plan below says per slot what
// to do, the control service does it (`startPrint`). When the slot shows the profile the bridge chose last, and the
// bridge chose it for the nozzle the printer has now (the slot assignment keeps the diameter with the choice, because
// the printer keeps a slot's `cali_idx` through a nozzle change), nothing is sent (the common case). When it shows
// another, or the choice was made for another nozzle or for none known, the bridge does not send its old choice
// again – the profile may be lost, a person may have selected one at the printer, the nozzle may be another – but
// chooses again by the rule from the printer's list, selects only if that differs from what the slot shows, and
// keeps the new choice with the nozzle. Never for a slot that may hold an original Bambu spool (the condition of
// `writeSlot`), and never for a slot that no longer shows the filament ID the bridge writes for its spool (changed at
// the printer, or the spool changed in the app): then it warns and sends nothing. The recordings show `cali_idx` in every status report for every filled tray and
// the external holder (`vir_slot`), always -1; an empty tray reports none.

import type { ApiMessages } from '../../shared/i18n/api/index.ts';
import type { FilamentTarget, PrintAmsMapping, StartWarning } from '../../shared/preflight.ts';
import type { SlotAddress } from './commands.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID, TRAY_READ_STATES, type SlotDetail } from './model.ts';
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

/** Whether two nozzle diameters (mm) are the same one, as the profile list matches them. */
export const sameDiameter = (a: number, b: number) => Math.abs(a - b) < 0.001;

/** Whether a profile is for the filament ID (case ignored) and the nozzle's diameter. */
export function profileFits(profile: KProfile, filamentId: string, nozzleDiameter: number | null): boolean {
  return (
    nozzleDiameter !== null &&
    profile.nozzle_diameter !== null &&
    sameDiameter(profile.nozzle_diameter, nozzleDiameter) &&
    profile.filament_id.toUpperCase() === filamentId.trim().toUpperCase()
  );
}

/**
 * The K profile for a slot: the one profile with the spool's filament ID (case ignored) and the nozzle's diameter.
 * None, several, or no nozzle known: the printer default.
 */
export function chooseKProfile(
  profiles: readonly KProfile[],
  filamentId: string,
  nozzleDiameter: number | null,
): KProfileChoice {
  const fits = profiles.filter((profile) => profileFits(profile, filamentId, nozzleDiameter));
  const [only] = fits;
  if (fits.length === 1 && only) return { cali_idx: only.cali_idx, reason: 'matched', name: only.name };
  return { cali_idx: DEFAULT_CALI_IDX, reason: fits.length === 0 ? 'none' : 'ambiguous', name: null };
}

/** What the rule gives a slot that shows `reported`: the choice, and whether it keeps the slot's own profile. */
export type KProfileTarget = KProfileChoice & {
  /** The slot's profile is kept: one of several that fit, which a person selected at the printer. */
  kept: boolean;
};

/**
 * The one rule, for a slot just written and before a start: exactly one profile fits → that one (it wins over any
 * other the slot shows); none or several → the printer default, unless the slot already shows a profile that fits –
 * then that one stays (never back to "no profile" while the printer has one that fits).
 */
export function kProfileTarget(
  profiles: readonly KProfile[],
  filamentId: string,
  nozzleDiameter: number | null,
  reported: number | null,
): KProfileTarget {
  const choice = chooseKProfile(profiles, filamentId, nozzleDiameter);
  if (choice.reason !== 'matched' && reported !== null && reported >= 0) {
    const own = profiles.find(
      (profile) => profile.cali_idx === reported && profileFits(profile, filamentId, nozzleDiameter),
    );
    if (own) return { cali_idx: own.cali_idx, reason: choice.reason, name: own.name, kept: true };
  }
  return { ...choice, kept: false };
}

/**
 * Whether a slot may hold an original Bambu spool, by the condition `writeSlot` uses: `bambu` true, or an AMS slot
 * whose tag fields are not reported yet (`bambu` null). The bridge writes no such slot and selects no profile for
 * it. The external holder has no reader: `bambu` null there is no Bambu spool.
 */
export function bambuSpoolStatus(slot: SlotDetail): 'bambu' | 'unknown' | 'none' {
  if (slot.bambu === true) return 'bambu';
  if (slot.ams_id !== EXTERNAL_AMS_ID && slot.bambu === null) return 'unknown';
  return 'none';
}

/** A slot holding a spool the bridge wrote (never an original Bambu spool), as the slot assignment keeps it. */
export type AssignedSlotProfile = SlotAddress & {
  /** The K profile the bridge chose for it last (-1 the printer default); `null` when it chose none. */
  caliIdx: number | null;
  /**
   * The nozzle diameter (mm) `caliIdx` was chosen for; `null` when unknown: rows from before it was kept, or a
   * choice made while the printer reported no nozzle.
   */
  caliNozzle: number | null;
  /**
   * The filament ID the bridge writes for the spool (`slotSettingOfSpool` of the spool copy as it is now); `null`
   * when the spool is not known. The slot must show it: otherwise the slot no longer holds what the bridge would
   * write (changed at the printer, or the spool changed in the app since).
   */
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
 *   - `leave`: the slot shows the profile the bridge chose last, and it was chosen for the nozzle the printer has
 *     now (`same`: no command), or it may hold an original
 *     Bambu spool (`bambu`: never touched);
 *   - `choose`: the slot shows another profile than the bridge chose last, the choice was made for another nozzle or
 *     for none known, or the bridge kept no choice: choose
 *     again by the rule from the printer's list (`kProfileTarget`), select it only if it differs from what the slot
 *     shows, and keep it;
 *   - `unknown`: the bridge cannot or must not tell – the report names no such slot, its tag fields are not reported
 *     (`writeSlot`'s condition) or it is being read, it reports no `cali_idx`, the spool is not known, or the slot no
 *     longer shows the filament ID the bridge writes for its spool. It leaves the slot as it is and warns. Never a
 *     guess.
 */
export type KProfileStep =
  | { kind: 'leave'; why: 'same' | 'bambu' }
  | { kind: 'choose'; filamentId: string }
  | {
      kind: 'unknown';
      why:
        | 'slot_unreported'
        | 'tag_unreported'
        | 'slot_reading'
        | 'cali_unreported'
        | 'filament_unknown'
        | 'slot_changed';
    };

export type KProfilePlanEntry = { address: SlotAddress; step: KProfileStep };

const sameAddress = (a: SlotAddress, b: SlotAddress) => a.amsId === b.amsId && a.trayId === b.trayId;
const reportedSlot = (slots: readonly SlotDetail[], address: SlotAddress) =>
  slots.find((slot) => slot.ams_id === address.amsId && slot.tray_id === address.trayId);
const isReading = (slot: SlotDetail) =>
  slot.reading === true || (slot.state !== null && TRAY_READ_STATES.has(slot.state));

/**
 * Whether the bridge's choice was made for the nozzle the printer has now. The printer keeps a slot's `cali_idx`
 * through a nozzle change, so the same index alone proves nothing. A choice kept without its nozzle (`null`, rows
 * from before it was kept) is not trusted: choosing again costs one read of the printer's list, sends nothing when
 * the slot already shows the right profile, and keeps the nozzle, so it happens once per slot. A printer that reports
 * no nozzle leaves nothing to compare (and nothing to choose by): the choice stands.
 */
function choiceHolds(assigned: AssignedSlotProfile, nozzle: number | null): boolean {
  if (nozzle === null) return true;
  return assigned.caliNozzle !== null && sameDiameter(assigned.caliNozzle, nozzle);
}

/** The step for one slot the print uses that holds an assigned spool, from what the printer reports of it. */
export function kProfileStep(
  assigned: AssignedSlotProfile,
  slot: SlotDetail | undefined,
  nozzle: number | null,
): KProfileStep {
  if (!slot) return { kind: 'unknown', why: 'slot_unreported' };
  const bambu = bambuSpoolStatus(slot);
  if (bambu === 'bambu') return { kind: 'leave', why: 'bambu' };
  if (bambu === 'unknown') return { kind: 'unknown', why: 'tag_unreported' };
  if (isReading(slot)) return { kind: 'unknown', why: 'slot_reading' };
  if (slot.cali_idx === null) return { kind: 'unknown', why: 'cali_unreported' };
  if (assigned.filamentId === null) return { kind: 'unknown', why: 'filament_unknown' };
  if (slot.tray_info_idx?.toUpperCase() !== assigned.filamentId.toUpperCase()) {
    return { kind: 'unknown', why: 'slot_changed' };
  }
  if (assigned.caliIdx !== null && slot.cali_idx === assigned.caliIdx && choiceHolds(assigned, nozzle)) {
    return { kind: 'leave', why: 'same' };
  }
  return { kind: 'choose', filamentId: assigned.filamentId };
}

/**
 * The plan before a start: one entry for every slot the print's mapping uses that holds a spool the bridge wrote.
 * Slots without such a spool are not in it: the bridge chose no profile for them.
 */
export function planKProfileReselection(
  mapping: PrintAmsMapping,
  assigned: readonly AssignedSlotProfile[],
  slots: readonly SlotDetail[],
  nozzle: number | null,
): KProfilePlanEntry[] {
  const plan: KProfilePlanEntry[] = [];
  for (const address of slotsOfMapping(mapping)) {
    const spool = assigned.find((entry) => sameAddress(entry, address));
    if (spool) plan.push({ address, step: kProfileStep(spool, reportedSlot(slots, address), nozzle) });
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
