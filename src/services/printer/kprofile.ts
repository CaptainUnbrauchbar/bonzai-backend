// The K profiles (pressure advance) the printer keeps, and which one a slot gets (AP-33). Pure functions, no I/O.
//
// The printer stores its K profiles itself, each with a filament ID, a name and a nozzle diameter; the answer to
// `extrusion_cali_get` lists them in `filaments` (spike B, `send-cali-get`: `cali_idx` 0, `filament_id` `GFG00`,
// `name` "Bambu PETG Basic", `k_value` "0.029000", `nozzle_diameter` "0.4", `extruder_id` 0). The owner decided on
// 2026-12-18 that the bridge chooses automatically: the profile whose filament ID is the spool's and whose nozzle
// diameter is the nozzle's. Exactly one such profile is selected; none or several leave the printer's default
// (`cali_idx` -1). There is no K-profile field in the app.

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
