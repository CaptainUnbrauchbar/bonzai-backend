// The rules of the load window (AP-33, step 2), as pure functions: no I/O, no clock, no database. The service
// (./service.ts) applies them to the NFC events, the printer's reports and the timers.
//
// What a scan opens (`classifyScan`):
//   - a tag whose UID a spool of the copy has: a window of mode `load` for that spool – whatever the chip
//   - an unknown MIFARE Classic 1K with a 4-byte UID, the tag of an original Bambu spool (scope section 4 item 8):
//     a window of mode `learn` – the bridge asks to push the spool into the AMS and learns the tag from the read
//   - an unknown NTAG: no window (`unknown_tag`: the panel offers to create or link a spool)
//   - any other chip: no window (`unsupported`); a tag whose UID could not be read: `unreadable`
//
// Which slot took the spool (`watchInsertion`): only one order exists, scan first and insert afterwards. So a slot
// counts as filled during the window only when a fresh report of this window showed it empty (`present === false`)
// and a later one shows it present – never a slot that was full all along, never on an unknown presence, never the
// external holder, which reports nothing. One such slot in a report is the slot; several in the same report are
// ambiguous, and a person chooses. A swap faster than two reports (about a second apart) is never seen empty and
// so not detected: the slot is chosen by hand then.
//
// When the slot is read (`advanceRead`): `state` 11, no read bit, and its tag fields reported – until then it may
// still turn out to hold an original Bambu spool. A slot that showed a read state since it was detected is ready at
// once. One that never did (during a print or with filament loaded the AMS reads no tag and the slot is back within
// a second with the values of the spool before) is ready only after it stayed so for `settleMs`, so that a read
// that starts a moment late is not cut short. A slot reported empty again is `gone`.
//
// What happens with a read slot (`decideLoad`):
//   - the external holder: written for the spool (it has no reader; chosen by hand only)
//   - a third-party spool into a slot without a Bambu tag: written (`ams_filament_setting`, K profile), also when the
//     AMS did not read the slot – the values are then the scanned spool's
//   - an original Bambu spool is never written: the slot is assigned only when the AMS read the spool ID the scanned
//     spool has (`load`), or a spool ID a spool of the copy has (`learn`, which then learns the tag)
//   - a slot the AMS did not read (`unverified`) proves nothing about a Bambu spool: `not_read`
//   - a Bambu spool that is not the scanned spool: `bambu_mismatch`; none where one was expected:
//     `bambu_not_recognised`; a Bambu spool no spool of the copy knows (`learn`): `unknown_spool`

import type { NfcTag } from '../../shared/nfc.ts';
import type { SpoolLoadMode, SpoolLoadNoWindowReason, SpoolLoadSlot } from '../../shared/spool-load.ts';
import type { Spool } from '../../shared/spools.ts';
import { EXTERNAL_AMS_ID, TRAY_READ_STATES, TRAY_READY, type SlotDetail } from '../printer/model.ts';

/** How long a window waits for an insertion (scope module 3). */
export const LOAD_WINDOW_MS = 60_000;
/** From the detection of a slot until the AMS has read it (about 21 s third-party, 37 s Bambu; HARDWARE.md). */
export const LOAD_READ_TIMEOUT_MS = 90_000;
/**
 * How long a slot that showed no read state must stay ready before the bridge takes it as not read by the AMS (a
 * read starts about 2.5 s after the push).
 */
export const LOAD_SETTLE_MS = 3_000;
/** How long a read slot waits for a busy printer control (a re-read of another slot, a plate scan): as the runner. */
export const LOAD_BUSY_WAIT_MS = 120_000;
/** How often the wait looks at the busy control again. */
export const LOAD_BUSY_POLL_MS = 1_000;

export const slotKey = (amsId: number, trayId: number) => `${amsId}/${trayId}`;

export type ScanResult =
  | { opens: 'load'; uid: string; spool: Spool }
  | { opens: 'learn'; uid: string }
  | { opens: null; uid: string | null; reason: Exclude<SpoolLoadNoWindowReason, 'busy'> };

/** What a tag placed on the reader opens. `lookup` finds the spool of the copy with a tag UID. */
export function classifyScan(tag: NfcTag, lookup: (uid: string) => Spool | null): ScanResult {
  if (tag.uid === null || tag.kind === 'unreadable')
    return { opens: null, uid: tag.uid, reason: 'unreadable' };
  const spool = lookup(tag.uid);
  if (spool) return { opens: 'load', uid: tag.uid, spool };
  if (tag.kind === 'foreign') {
    // The tag of an original Bambu spool: MIFARE Classic 1K with a 4-byte UID. Any other foreign chip is none.
    return tag.chip === 'mifare_classic_1k' && tag.uid.length === 8
      ? { opens: 'learn', uid: tag.uid }
      : { opens: null, uid: tag.uid, reason: 'unsupported' };
  }
  return { opens: null, uid: tag.uid, reason: 'unknown_tag' };
}

/**
 * One fresh report while a window waits: which AMS slots it has seen empty so far, and which of those the report
 * now shows filled.
 */
export function watchInsertion(
  seenEmpty: ReadonlySet<string>,
  slots: readonly SlotDetail[],
): { seenEmpty: Set<string>; inserted: SpoolLoadSlot[] } {
  const next = new Set(seenEmpty);
  const inserted: SpoolLoadSlot[] = [];
  for (const slot of slots) {
    if (slot.ams_id === EXTERNAL_AMS_ID) continue;
    const key = slotKey(slot.ams_id, slot.tray_id);
    if (slot.present === false) next.add(key);
    else if (slot.present === true && next.delete(key)) {
      inserted.push({ ams_id: slot.ams_id, tray_id: slot.tray_id });
    }
  }
  return { seenEmpty: next, inserted };
}

/** The AMS reads the slot's tag: a read state or its bit in `tray_reading_bits`. */
const isReading = (slot: SlotDetail): boolean =>
  slot.reading === true || (slot.state !== null && TRAY_READ_STATES.has(slot.state));

/** Present, `state` 11, no read bit, tag fields reported. */
const isReady = (slot: SlotDetail): boolean =>
  slot.present !== false && slot.state === TRAY_READY && slot.reading !== true && slot.bambu !== null;

/** What the bridge remembers of the slot a window is set on while the AMS reads it. */
export type ReadWatch = {
  /** A report showed a read state since the slot was set. */
  sawRead: boolean;
  /** Since when (epoch ms) the slot has been ready without a read state before; `null` while it is not. */
  readySinceMs: number | null;
};

export const NEW_READ_WATCH: ReadWatch = { sawRead: false, readySinceMs: null };

/**
 * One fresh report while a window waits for the AMS to read its slot. `ready`: go on to set the slot up. `gone`: the
 * spool was pulled out again. The external holder has no reader and no state: ready at once.
 */
export function advanceRead(
  watch: ReadWatch,
  slot: SlotDetail | undefined,
  nowMs: number,
  settleMs: number = LOAD_SETTLE_MS,
): { watch: ReadWatch; outcome: 'wait' | 'ready' | 'gone' } {
  // A report that does not name the slot (its AMS unit missing for a moment) says nothing.
  if (!slot) return { watch, outcome: 'wait' };
  if (slot.ams_id === EXTERNAL_AMS_ID) return { watch, outcome: 'ready' };
  if (slot.present === false) return { watch: NEW_READ_WATCH, outcome: 'gone' };
  if (isReading(slot)) return { watch: { sawRead: true, readySinceMs: null }, outcome: 'wait' };
  if (!isReady(slot)) return { watch: { ...watch, readySinceMs: null }, outcome: 'wait' };
  if (watch.sawRead) return { watch, outcome: 'ready' };
  const since = watch.readySinceMs ?? nowMs;
  return { watch: { ...watch, readySinceMs: since }, outcome: nowMs - since >= settleMs ? 'ready' : 'wait' };
}

/**
 * Whether a slot chosen by hand may be set up right now, without waiting for a read: it is ready as it stands (it
 * was not pushed in a moment ago as far as the bridge saw, so there is no read to wait for).
 */
export function readyAsItStands(slot: SlotDetail): boolean {
  return slot.ams_id === EXTERNAL_AMS_ID || isReady(slot);
}

/**
 * Whether the AMS read the very tag that was scanned: `tag_uid` of a slot is the 4-byte UID of the tag facing the
 * AMS's reader followed by `00000100` (scope section 4 item 5). A Bambu spool has two tags, so `false` does not
 * mean another spool.
 */
export function sameTag(scannedUid: string, tagUid: string | null): boolean {
  return (
    tagUid !== null && scannedUid.length === 8 && tagUid.toUpperCase().startsWith(scannedUid.toUpperCase())
  );
}

export type LoadDecision =
  /** Write the slot for the spool and select its K profile (the slot assignment's `assign`). */
  | { action: 'write'; spoolId: number }
  /** An original Bambu spool the AMS named: assign it by its spool ID, write nothing; `teachUid` is stored on it. */
  | { action: 'bambu'; spoolId: number; trayUuid: string; teachUid: string | null; verified: boolean }
  /** `learn`: the AMS read an original Bambu spool the copy does not know. */
  | { action: 'unknown_spool'; trayUuid: string }
  | { action: 'fail'; code: 'not_read' | 'bambu_mismatch' | 'bambu_not_recognised' | 'internal' };

export type LoadDecisionInput = {
  mode: SpoolLoadMode;
  /** The scanned tag. */
  uid: string;
  /** The scanned spool (`load`); `null` with `learn`. */
  spool: Spool | null;
  /** The slot as the latest fresh report shows it, read and ready. */
  slot: SlotDetail;
  /** The AMS has not read the slot since it was seen empty (the slot assignment's flag). */
  unverified: boolean;
  /** The spool of the copy with the slot's Bambu spool ID, if it shows one and the copy knows it. */
  spoolOfSlot: Spool | null;
};

/** What to do with the slot a window is set on, once it is read. */
export function decideLoad(input: LoadDecisionInput): LoadDecision {
  const { mode, uid, spool, slot, unverified, spoolOfSlot } = input;
  const external = slot.ams_id === EXTERNAL_AMS_ID;

  if (mode === 'load') {
    // A window of mode `load` always has its spool; without one nothing can be assigned.
    if (!spool) return { action: 'fail', code: 'internal' };
    if (external) return { action: 'write', spoolId: spool.id };
    if (spool.bambu_tray_uuid !== null) {
      if (unverified) return { action: 'fail', code: 'not_read' };
      if (slot.bambu !== true || slot.tray_uuid === null) {
        return { action: 'fail', code: 'bambu_not_recognised' };
      }
      if (slot.tray_uuid !== spool.bambu_tray_uuid) return { action: 'fail', code: 'bambu_mismatch' };
      return {
        action: 'bambu',
        spoolId: spool.id,
        trayUuid: slot.tray_uuid,
        teachUid: null,
        verified: sameTag(uid, slot.tag_uid),
      };
    }
    if (slot.bambu === true) return { action: 'fail', code: unverified ? 'not_read' : 'bambu_mismatch' };
    return { action: 'write', spoolId: spool.id };
  }

  // `learn`: only what the AMS read tells which spool this is.
  if (external || unverified) return { action: 'fail', code: 'not_read' };
  if (slot.bambu !== true || slot.tray_uuid === null) return { action: 'fail', code: 'bambu_not_recognised' };
  if (!spoolOfSlot) return { action: 'unknown_spool', trayUuid: slot.tray_uuid };
  return {
    action: 'bambu',
    spoolId: spoolOfSlot.id,
    trayUuid: slot.tray_uuid,
    teachUid: uid,
    verified: sameTag(uid, slot.tag_uid),
  };
}
