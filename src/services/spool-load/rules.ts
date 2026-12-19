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
// once – unless the AMS read an original Bambu spool: then it goes on turning the spool to measure what is left
// (`state` 27 with the hall bit and the feed on that slot, about 18 s; recording `slot-insert` 23:51:05–23:51:25),
// and the slot is ready only at `state` 11 with `remain` reported (as `rereadSlot` waits), or `levelTimeoutMs` after
// the read, with the slot as last read. A slot that never showed a read state (during a print or with filament
// loaded the AMS reads no tag and the slot is back within a second with the values of the spool before) is ready
// only after it stayed so for `settleMs`, so that a read that starts a moment late is not cut short. A slot reported
// empty again is `gone`.
//
// What happens with a read slot (`decideLoad`):
//   - the external holder: written for the spool (it has no reader; chosen by hand only)
//   - a third-party spool into a slot without a Bambu tag: written (`ams_filament_setting`, K profile), also when the
//     AMS did not read the slot – the values are then the scanned spool's
//   - an original Bambu spool is never written: the slot is assigned only when the AMS read the spool ID the scanned
//     spool has (`load`), or a spool ID a spool of the copy has (`learn`)
//   - `learn` stores the scanned tag only when the AMS read that very tag (`sameTag`). A Bambu spool has two tags,
//     so another tag in the slot may be the same spool's – or another spool that was pushed in instead of the
//     scanned one. The bridge cannot tell the two apart, and a wrong tag on a spool can only be undone in the app:
//     so the spool is assigned by what the AMS read, and the tag is not stored (`not_verified`)
//   - a slot the AMS did not read (`unverified`) proves nothing about a Bambu spool: `not_read`
//   - a Bambu spool that is not the scanned spool: `bambu_mismatch`; none where one was expected:
//     `bambu_not_recognised`; a Bambu spool no spool of the copy knows (`learn`): `unknown_spool`

import type { NfcTag } from '../../shared/nfc.ts';
import type { SpoolLoadMode, SpoolLoadNoWindowReason, SpoolLoadSlot } from '../../shared/spool-load.ts';
import type { Spool } from '../../shared/spools.ts';
import { EXTERNAL_AMS_ID, TRAY_READ_STATES, TRAY_READY, type SlotDetail } from '../printer/model.ts';

/** How long a window waits for an insertion (scope module 3). */
export const LOAD_WINDOW_MS = 60_000;
/**
 * How long a window may hold its slot – and with it the queue runner – before the slot's set-up is sent: the AMS
 * reading the slot (about 21 s for a third-party spool, 37 s with the fill level of a Bambu spool; HARDWARE.md) and
 * the wait for a busy printer control, together. Once it is up the window waits for nothing more. A set-up that was
 * sent has the control's limits (10 s for the values, 5 s and 10 s for the K profile), so the hold ends 100 s after
 * the slot was set at the latest: 20 s short of the 120 s a job whose file is on the stick waits for a busy control
 * before it goes back on hold (`RUNNER_BUSY_LIMIT_MS`). A test holds the two together.
 */
export const LOAD_HOLD_LIMIT_MS = 75_000;
/**
 * How long a slot that showed no read state must stay ready before the bridge takes it as not read by the AMS (a
 * read starts about 2.5 s after the push).
 */
export const LOAD_SETTLE_MS = 3_000;
/**
 * How long the AMS may take to measure what is left on an original Bambu spool it has read (about 18 s) before the
 * bridge goes on with the slot as last read; never beyond the hold limit.
 */
export const LOAD_LEVEL_TIMEOUT_MS = 45_000;
/**
 * How long the AMS must have been at rest – no report of a filament change (`ams_status` high byte 1) – before a
 * window counts the change as over. A change is not one run of reports: `ams_status` fell to 0 for a second between
 * an unload and the load that followed it (recording `print-ams`, 22:43:28), and the control refuses a slot write for
 * as long as the change shows.
 */
export const LOAD_CHANGE_REST_MS = 3_000;
/**
 * How long a window waits for filament changes in all: while the AMS changes filament the window's own limits stand
 * still (the 60 s of waiting, the 75 s hold, the fill level) and nothing is written. The longest change recorded took
 * 4.5 min (loading the external spool from the screen, which waits for the person: `print-external`, `ams_status`
 * 261 from 00:07:08 to 768 at 00:11:35; a load into an AMS slot took 2.5 min in `filament-change`, 23:28:55–23:31:28,
 * and 2 min at the start of a print), so 10 min leave room for two after one another. A change that goes on longer, or
 * never ends, ends the window.
 */
export const LOAD_CHANGE_WAIT_MAX_MS = 600_000;
/** How often the wait looks at the busy control again. */
export const LOAD_BUSY_POLL_MS = 1_000;
/**
 * For how long after the window's own tag left the reader a card that could not be read at all is taken for that
 * tag: the reader lost it and cannot connect to it again. The adapter reports such a card half a second after the
 * refused connect (`CONNECT_RETRY_MS` in src/adapters/nfc/pcsc.ts; seen with the MIFARE tags of Bambu spools just
 * placed), and a window cancelled after one honest scan helps nobody. A person who puts the spool away and holds
 * another one to the reader takes longer than this.
 */
export const LOAD_OWN_TAG_BACK_MS = 2_000;

export const slotKey = (amsId: number, trayId: number) => `${amsId}/${trayId}`;

export type ScanResult =
  | { opens: 'load'; uid: string; spool: Spool }
  | { opens: 'learn'; uid: string }
  | {
      opens: null;
      uid: string | null;
      reason: Exclude<SpoolLoadNoWindowReason, 'busy' | 'already_on_reader' | 'back_on_reader'>;
    };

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
export const isReading = (slot: SlotDetail): boolean =>
  slot.reading === true || (slot.state !== null && TRAY_READ_STATES.has(slot.state));

/** Present, `state` 11, no read bit, tag fields reported. */
const isReady = (slot: SlotDetail): boolean =>
  slot.present !== false && slot.state === TRAY_READY && slot.reading !== true && slot.bambu !== null;

/** The AMS has measured what is left on an original Bambu spool: `remain` from 0 (-1 while it measures). */
const isMeasured = (slot: SlotDetail): boolean => slot.remain !== null && slot.remain >= 0;

/** What the bridge remembers of the slot a window is set on while the AMS reads it. */
export type ReadWatch = {
  /** A report showed a read state since the slot was set. */
  sawRead: boolean;
  /** Since when (ms of the caller's clock) the slot has been ready without a read state before; `null` while not. */
  readySinceMs: number | null;
  /**
   * Since when (ms of the caller's clock) the AMS has read an original Bambu spool in the slot and still measures
   * what is left on it; `null` while it does not.
   */
  levelSinceMs: number | null;
};

export const NEW_READ_WATCH: ReadWatch = { sawRead: false, readySinceMs: null, levelSinceMs: null };
/** For a slot the AMS is known to have read already (the slot assignment recognised its Bambu spool). */
export const READ_WATCH_AFTER_READ: ReadWatch = { sawRead: true, readySinceMs: null, levelSinceMs: null };

/**
 * One fresh report while a window waits for the AMS to read its slot. `ready`: go on to set the slot up. `gone`: the
 * spool was pulled out again. The external holder has no reader and no state: ready at once. A watch that is
 * `ready` with `levelSinceMs` set gave up waiting for the fill level: the slot counts as last read, whatever its
 * `state`.
 */
export function advanceRead(
  watch: ReadWatch,
  slot: SlotDetail | undefined,
  nowMs: number,
  settleMs: number = LOAD_SETTLE_MS,
  levelTimeoutMs: number = LOAD_LEVEL_TIMEOUT_MS,
): { watch: ReadWatch; outcome: 'wait' | 'ready' | 'gone' } {
  // A report that does not name the slot (its AMS unit missing for a moment) says nothing.
  if (!slot) return { watch, outcome: 'wait' };
  if (slot.ams_id === EXTERNAL_AMS_ID) return { watch, outcome: 'ready' };
  if (slot.present === false) return { watch: NEW_READ_WATCH, outcome: 'gone' };
  if (isReading(slot)) return { watch: READ_WATCH_AFTER_READ, outcome: 'wait' };
  if (watch.sawRead && slot.bambu === true) {
    // Read as an original Bambu spool: the AMS is done only once it has measured what is left on it.
    if (isReady(slot) && isMeasured(slot)) return { watch: READ_WATCH_AFTER_READ, outcome: 'ready' };
    const since = watch.levelSinceMs ?? nowMs;
    return {
      watch: { sawRead: true, readySinceMs: null, levelSinceMs: since },
      outcome: nowMs - since >= levelTimeoutMs ? 'ready' : 'wait',
    };
  }
  if (!isReady(slot)) return { watch: { ...watch, readySinceMs: null, levelSinceMs: null }, outcome: 'wait' };
  if (watch.sawRead) return { watch: READ_WATCH_AFTER_READ, outcome: 'ready' };
  const since = watch.readySinceMs ?? nowMs;
  return {
    watch: { sawRead: false, readySinceMs: since, levelSinceMs: null },
    outcome: nowMs - since >= settleMs ? 'ready' : 'wait',
  };
}

/**
 * Whether a slot chosen by hand may be set up right now, without waiting for a read: it is ready as it stands (it
 * was not pushed in a moment ago as far as the bridge saw, so there is no read to wait for).
 */
export function readyAsItStands(slot: SlotDetail): boolean {
  return slot.ams_id === EXTERNAL_AMS_ID || isReady(slot);
}

/**
 * Whether the AMS has read an original Bambu spool in the slot and still measures what is left on it: no read
 * state, the Bambu fields there, `remain` not yet. `unverified` (the AMS did not read the slot since it was seen
 * empty) rules it out: such a slot shows the values of the spool before and `remain` -1 for good.
 */
export function measuringLevel(slot: SlotDetail, unverified: boolean): boolean {
  return (
    slot.ams_id !== EXTERNAL_AMS_ID &&
    slot.present !== false &&
    !unverified &&
    !isReading(slot) &&
    slot.bambu === true &&
    !isMeasured(slot)
  );
}

/** How a slot chosen by hand goes on: set up at once, after its read, or not at all. */
export type ManualChoice = 'set_up' | 'wait_for_read' | 'wait_for_level' | 'in_use' | 'not_ready';

/**
 * What a slot chosen by hand allows (the caller has checked that it holds a spool). A slot the window saw filled a
 * moment ago (`candidate`) and one that is being read are read first; one whose Bambu spool the AMS still measures
 * waits for that; one that stands ready is set up at once. Any other slot is neither ready nor on its way there –
 * the slot loaded in the extruder (`state` 27), which would never become ready: refused.
 */
export function manualChoice(slot: SlotDetail, candidate: boolean, unverified: boolean): ManualChoice {
  if (slot.ams_id === EXTERNAL_AMS_ID) return 'set_up';
  if (candidate || isReading(slot)) return 'wait_for_read';
  if (measuringLevel(slot, unverified)) return 'wait_for_level';
  if (slot.in_use) return 'in_use';
  return isReady(slot) ? 'set_up' : 'not_ready';
}

/**
 * Whether the AMS read the very tag that was scanned: `tag_uid` of a slot is the 4-byte UID of the tag facing the
 * AMS's reader followed by `00000100` (scope section 4 item 5). A Bambu spool has two tags, so `false` may be the
 * same spool's other tag – or another spool.
 */
export function sameTag(scannedUid: string, tagUid: string | null): boolean {
  return (
    tagUid !== null && scannedUid.length === 8 && tagUid.toUpperCase().startsWith(scannedUid.toUpperCase())
  );
}

export type LoadDecision =
  /** Write the slot for the spool and select its K profile (the slot assignment's `assign`). */
  | { action: 'write'; spoolId: number }
  /**
   * An original Bambu spool the AMS named: assign it by its spool ID, write nothing. `teach`: `link` stores the
   * scanned tag on it (the AMS read that very tag), `not_verified` does not (it read another one), `none`: the tag
   * is the spool's already. `verified`: the AMS read the scanned tag.
   */
  | {
      action: 'bambu';
      spoolId: number;
      trayUuid: string;
      teach: 'none' | 'link' | 'not_verified';
      verified: boolean;
    }
  /** `learn`: the AMS read an original Bambu spool the copy does not know; `verified` as above. */
  | { action: 'unknown_spool'; trayUuid: string; verified: boolean }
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
        teach: 'none',
        verified: sameTag(uid, slot.tag_uid),
      };
    }
    if (slot.bambu === true) return { action: 'fail', code: unverified ? 'not_read' : 'bambu_mismatch' };
    return { action: 'write', spoolId: spool.id };
  }

  // `learn`: only what the AMS read tells which spool this is.
  if (external || unverified) return { action: 'fail', code: 'not_read' };
  if (slot.bambu !== true || slot.tray_uuid === null) return { action: 'fail', code: 'bambu_not_recognised' };
  const verified = sameTag(uid, slot.tag_uid);
  if (!spoolOfSlot) return { action: 'unknown_spool', trayUuid: slot.tray_uuid, verified };
  return {
    action: 'bambu',
    spoolId: spoolOfSlot.id,
    trayUuid: slot.tray_uuid,
    // Only the tag the AMS itself read is stored: another one may be another spool's.
    teach: verified ? 'link' : 'not_verified',
    verified,
  };
}
