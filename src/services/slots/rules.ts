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
//     to that spool (`source: 'bambu'`) – not while the slot is unverified.
//   - Unverified: a slot seen empty stays so until a report shows a read state (1, 5, 17, 21) for it – after a push,
//     or after a manual re-read (`ams_get_rfid`, the way out for an unverified slot). During a print
//     or with another slot loaded the AMS reads no tag (spike B): a slot filled again then comes back with the
//     values of the spool before, without a read state (`print-external` 00:15:04–00:15:14: 10 → 3 → 27 → 11).

import { EXTERNAL_AMS_ID, TRAY_READ_STATES, TRAY_READY, type SlotDetail } from '../printer/model.ts';
import type { SlotReleaseReason } from '../../shared/slots.ts';
import type { AssignmentRow } from './store.ts';

/** Why the assignment of a slot ends after this report; `null`: it stays. */
export function releaseReason(
  assignment: Pick<AssignmentRow, 'ams_id' | 'source' | 'tray_uuid'>,
  slot: SlotDetail | undefined,
): Exclude<SlotReleaseReason, 'released' | 'moved' | 'replaced'> | null {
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

/** Tray states in which the AMS reads a spool (spike B: 1 and 17 inserted, 5 and 21 reading); also `ams_get_rfid`. */
export { TRAY_READ_STATES };

/**
 * What a report says about whether the AMS read a slot's spool: `emptied` (seen empty: unverified from now on),
 * `read` (a read state or the slot's bit in `tray_reading_bits`: verified), `null` (nothing new). Never anything for the external holder, which has no
 * sensor and no reader.
 */
export function verificationOf(slot: SlotDetail): 'emptied' | 'read' | null {
  if (slot.ams_id === EXTERNAL_AMS_ID) return null;
  if (slot.present === false) return 'emptied';
  if (slot.reading === true) return 'read';
  return slot.state !== null && TRAY_READ_STATES.has(slot.state) ? 'read' : null;
}

/** The Bambu spool ID of a slot the bridge may assign by itself; `null` for any other slot. */
export function bambuSpoolIdOf(slot: SlotDetail): string | null {
  if (slot.ams_id === EXTERNAL_AMS_ID || slot.present === false || slot.bambu !== true) return null;
  return slot.tray_uuid;
}
