// When an assignment ends by itself, and when the bridge assigns an original Bambu spool by itself (AP-33). Pure
// functions over one slot of a fresh report; the service applies them.
//
//   - The external holder has no sensor: its assignment ends only through the API.
//   - A slot the report does not name (an AMS unit missing from it) and a slot whose presence is unknown keep their
//     assignment: never released on `null`.
//   - An AMS slot reported empty (`present === false`) is released (`removed`).
//   - A slot assigned an original Bambu spool is released when it shows another Bambu spool ID or no Bambu spool
//     any more (`tray_changed`).
//   - A slot assigned any other spool is released when it now shows an original Bambu spool (`bambu_spool`).
//   - Both only once the AMS has read the slot (`state` 11): while it reads, the tag fields may be zeros for a
//     moment, and an assignment would end and come back.
//   - An original Bambu spool in a slot without an assignment, whose spool ID a spool of the copy has, is assigned
//     to that spool (`source: 'bambu'`).

import { EXTERNAL_AMS_ID, TRAY_READY, type SlotDetail } from '../printer/model.ts';
import type { SlotReleaseReason } from '../../shared/slots.ts';
import type { AssignmentRow } from './store.ts';

/** Why the assignment of a slot ends after this report; `null`: it stays. */
export function releaseReason(
  assignment: Pick<AssignmentRow, 'ams_id' | 'source' | 'tray_uuid'>,
  slot: SlotDetail | undefined,
): Exclude<SlotReleaseReason, 'released' | 'moved'> | null {
  if (assignment.ams_id === EXTERNAL_AMS_ID || !slot) return null;
  if (slot.present === false) return 'removed';
  if (slot.state !== TRAY_READY) return null;
  if (assignment.source === 'bambu') {
    if (slot.bambu === false) return 'tray_changed';
    if (slot.tray_uuid !== null && slot.tray_uuid !== assignment.tray_uuid) return 'tray_changed';
    return null;
  }
  return slot.bambu === true ? 'bambu_spool' : null;
}

/** The Bambu spool ID of a slot the bridge may assign by itself; `null` for any other slot. */
export function bambuSpoolIdOf(slot: SlotDetail): string | null {
  if (slot.ams_id === EXTERNAL_AMS_ID || slot.present === false || slot.bambu !== true) return null;
  return slot.tray_uuid;
}
