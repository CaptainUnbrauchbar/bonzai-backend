// The rules of the load window, without I/O or clock: what a scan opens, which slot took the spool, when the AMS
// has read it, and what happens with a read slot – also against what the real AMS reported when spools were pushed
// in (recording `slot-insert`).

import { describe, expect, it } from 'vitest';
import type { SlotDetail } from '../../src/services/printer/model.ts';
import {
  advanceRead,
  classifyScan,
  decideLoad,
  LOAD_LEVEL_TIMEOUT_MS,
  LOAD_SETTLE_MS,
  manualChoice,
  measuringLevel,
  NEW_READ_WATCH,
  READ_WATCH_AFTER_READ,
  readyAsItStands,
  sameTag,
  watchInsertion,
  type LoadDecisionInput,
  type ReadWatch,
} from '../../src/services/spool-load/rules.ts';
import type { NfcTag } from '../../src/shared/nfc.ts';
import type { SpoolLoadSlot } from '../../src/shared/spool-load.ts';
import { replay } from '../printer/recordings.ts';
import { slot, spool } from '../slots/fixtures.ts';

const tag = (change: Partial<NfcTag> = {}): NfcTag => ({
  uid: '04A1B2C3D4E5F6',
  kind: 'openspool',
  chip: 'ntag215',
  atr: null,
  data_area_bytes: 496,
  writable: true,
  refusal: null,
  openspool: null,
  placed_at: '2026-12-18T12:00:00Z',
  ...change,
});
const bambuTag = (uid = 'A1B2C3D4', change: Partial<NfcTag> = {}) =>
  tag({ uid, kind: 'foreign', chip: 'mifare_classic_1k', writable: false, refusal: 'foreign', ...change });

const UUID = '0123456789ABCDEF0123456789ABCDEF';
const OTHER_UUID = 'F0E1D2C3B4A5968778695A4B3C2D1E0F';
const empty = (amsId: number, trayId: number) =>
  slot(amsId, trayId, { state: 10, present: false, tray_type: null, bambu: null });

describe('what a scan opens', () => {
  const petg = spool({ id: 2, nfc_uid: '04A1B2C3D4E5F6' });
  const known = (uid: string) => (uid === '04A1B2C3D4E5F6' || uid === 'A1B2C3D4' ? petg : null);
  const nobody = () => null;

  it('opens a window for the spool that has the tag, whatever the chip', () => {
    expect(classifyScan(tag(), known)).toEqual({ opens: 'load', uid: '04A1B2C3D4E5F6', spool: petg });
    expect(classifyScan(tag({ kind: 'empty' }), known)).toMatchObject({ opens: 'load' });
    // The taught tag of an original Bambu spool.
    expect(classifyScan(bambuTag(), known)).toMatchObject({ opens: 'load', uid: 'A1B2C3D4' });
  });

  it('asks to push an unknown original Bambu spool into the AMS: MIFARE Classic 1K with a 4-byte UID', () => {
    expect(classifyScan(bambuTag(), nobody)).toEqual({ opens: 'learn', uid: 'A1B2C3D4' });
  });

  it('opens nothing for an unknown NTAG, another chip or a tag that could not be read', () => {
    for (const kind of ['openspool', 'empty', 'ntag_other_content'] as const) {
      expect(classifyScan(tag({ kind }), nobody)).toEqual({
        opens: null,
        uid: '04A1B2C3D4E5F6',
        reason: 'unknown_tag',
      });
    }
    expect(classifyScan(bambuTag('A1B2C3D4', { chip: 'mifare_classic_4k' }), nobody)).toMatchObject({
      opens: null,
      reason: 'unsupported',
    });
    expect(classifyScan(bambuTag('04A1B2C3D4E5F6'), nobody)).toMatchObject({ reason: 'unsupported' });
    expect(classifyScan(tag({ kind: 'foreign', chip: 'iso14443_4' }), nobody)).toMatchObject({
      reason: 'unsupported',
    });
    expect(classifyScan(tag({ kind: 'unreadable', uid: null }), known)).toEqual({
      opens: null,
      uid: null,
      reason: 'unreadable',
    });
    // Unreadable with a UID says nothing about the spool either.
    expect(classifyScan(tag({ kind: 'unreadable' }), known)).toMatchObject({ reason: 'unreadable' });
  });
});

describe('which slot took the spool', () => {
  const at = (amsId: number, trayId: number): SpoolLoadSlot => ({ ams_id: amsId, tray_id: trayId });

  it('counts a slot seen empty and then filled, and nothing else', () => {
    const first = watchInsertion(new Set(), [slot(0, 0), empty(0, 1), slot(0, 2), slot(255, 254)]);
    expect([...first.seenEmpty]).toEqual(['0/1']);
    expect(first.inserted).toEqual([]);

    // Slot 2 was full all along and is read again (a re-read): no insertion. Slot 1 is filled: that is one.
    const second = watchInsertion(first.seenEmpty, [
      slot(0, 0),
      slot(0, 1, { state: 1, tray_type: null, bambu: null }),
      slot(0, 2, { state: 5, reading: true }),
    ]);
    expect(second.inserted).toEqual([at(0, 1)]);
    expect([...second.seenEmpty]).toEqual([]);

    // Seen filled once: the next report with it is no second insertion.
    expect(watchInsertion(second.seenEmpty, [slot(0, 1)]).inserted).toEqual([]);
  });

  it('takes a slot emptied during the window as empty from then on', () => {
    const pulled = watchInsertion(new Set(), [empty(0, 0)]);
    expect(watchInsertion(pulled.seenEmpty, [slot(0, 0, { state: 1 })]).inserted).toEqual([at(0, 0)]);
  });

  it('never counts an unknown presence, a slot the report does not name, or the external holder', () => {
    const seen = new Set(['0/0', '0/1', '255/254']);
    const next = watchInsertion(seen, [
      slot(0, 0, { present: null }),
      slot(255, 254, { present: true }),
      slot(1, 0),
    ]);
    expect(next.inserted).toEqual([]);
    expect([...next.seenEmpty].sort()).toEqual(['0/0', '0/1', '255/254']);
    expect(watchInsertion(new Set(), [slot(255, 254, { present: false })]).seenEmpty.size).toBe(0);
  });

  it('names every slot filled in the same report', () => {
    const seen = watchInsertion(new Set(), [empty(0, 1), empty(0, 3)]).seenEmpty;
    expect(watchInsertion(seen, [slot(0, 1, { state: 1 }), slot(0, 3, { state: 1 })]).inserted).toEqual([
      at(0, 1),
      at(0, 3),
    ]);
  });
});

describe('when the AMS has read the slot', () => {
  const run = (states: Partial<SlotDetail>[], stepMs = 1000, settleMs = LOAD_SETTLE_MS) => {
    let watch: ReadWatch = NEW_READ_WATCH;
    return states.map((change, i) => {
      const step = advanceRead(watch, slot(0, 1, change), i * stepMs, settleMs);
      watch = step.watch;
      return step.outcome;
    });
  };
  const unread = { tray_type: null, bambu: null };

  it('waits through the read of a third-party spool: 1 → 17 → 5 → 21 → 11, ready with its tag fields', () => {
    expect(
      run([
        { state: 1, ...unread },
        { state: 17, hall_out: true, ...unread },
        { state: 5, reading: true, ...unread },
        { state: 21, reading: true, hall_out: true, ...unread },
        // Ready, but the tag fields are not reported yet: it may still turn out to be a Bambu spool.
        { state: 11, ...unread },
        { state: 11 },
      ]),
    ).toEqual(['wait', 'wait', 'wait', 'wait', 'wait', 'ready']);
  });

  it('waits until the AMS has measured a Bambu spool it has read: 27 and 11 with remain -1 are not it', () => {
    const bambu = { bambu: true, tray_uuid: UUID };
    expect(
      run([
        { state: 1, ...unread },
        { state: 21, reading: true, ...unread },
        { state: 27, hall_out: true, in_use: true, ...bambu, remain: -1 },
        // Ready for a moment between two turns of the spool: the AMS is not done.
        { state: 11, ...bambu, remain: -1 },
        { state: 27, hall_out: true, in_use: true, ...bambu, remain: -1 },
        { state: 27, hall_out: true, in_use: true, ...bambu, remain: 73 },
        { state: 11, ...bambu, remain: 73 },
      ]),
    ).toEqual(['wait', 'wait', 'wait', 'wait', 'wait', 'wait', 'ready']);
  });

  it('gives the AMS 45 s to measure the spool, then takes the slot as last read', () => {
    const turning = { state: 27, hall_out: true, in_use: true, bambu: true, tray_uuid: UUID, remain: -1 };
    let watch: ReadWatch = READ_WATCH_AFTER_READ;
    const at = (ms: number) => {
      const step = advanceRead(watch, slot(0, 1, turning), ms);
      watch = step.watch;
      return step.outcome;
    };

    expect(at(1_000)).toBe('wait');
    expect(watch.levelSinceMs).toBe(1_000);
    expect(at(1_000 + LOAD_LEVEL_TIMEOUT_MS - 1)).toBe('wait');
    expect(at(1_000 + LOAD_LEVEL_TIMEOUT_MS)).toBe('ready');
    // Still marked as not measured: whoever goes on knows the slot is taken as last read.
    expect(watch.levelSinceMs).toBe(1_000);
    expect(LOAD_LEVEL_TIMEOUT_MS).toBe(45_000);
    // A read that begins again starts everything anew.
    expect(advanceRead(watch, slot(0, 1, { state: 5, reading: true, ...unread }), 50_000).watch).toEqual(
      READ_WATCH_AFTER_READ,
    );
  });

  it('does not wait for a fill level where the AMS read nothing or no Bambu spool', () => {
    // No read state before (a print runs): the values of the Bambu spool before, `remain` -1 for good.
    const stale = { state: 11, bambu: true, tray_uuid: UUID, remain: -1 };
    expect(run([{ state: 3, ...unread }, stale, stale, stale, stale])).toEqual([
      'wait',
      'wait',
      'wait',
      'wait',
      'ready',
    ]);
    // A third-party spool after its read: `remain` -1 is all it ever reports.
    expect(
      run([
        { state: 5, reading: true, ...unread },
        { state: 11, remain: -1 },
      ]),
    ).toEqual(['wait', 'ready']);
  });

  it('lets a slot that shows no read state settle first: 3 → 11 during a print', () => {
    expect(
      run([{ state: 3, ...unread }, { state: 11 }, { state: 11 }, { state: 11 }, { state: 11 }]),
    ).toEqual(['wait', 'wait', 'wait', 'wait', 'ready']);
    // A read that starts late is still waited for.
    expect(run([{ state: 11 }, { state: 11 }, { state: 5, reading: true }, { state: 11 }])).toEqual([
      'wait',
      'wait',
      'wait',
      'ready',
    ]);
    // The read bit alone counts as a read state.
    expect(run([{ state: 11, reading: true }, { state: 11 }])).toEqual(['wait', 'ready']);
  });

  it('says so when the spool is pulled out again, and waits when the report does not name the slot', () => {
    expect(
      run([
        { state: 1, ...unread },
        { state: 10, present: false, ...unread },
      ]),
    ).toEqual(['wait', 'gone']);
    expect(advanceRead(READ_WATCH_AFTER_READ, undefined, 0)).toEqual({
      watch: { sawRead: true, readySinceMs: null, levelSinceMs: null },
      outcome: 'wait',
    });
  });

  it('takes the external holder, which has no reader, as ready at once', () => {
    expect(advanceRead(NEW_READ_WATCH, slot(255, 254), 0).outcome).toBe('ready');
    expect(readyAsItStands(slot(255, 254))).toBe(true);
    expect(readyAsItStands(slot(0, 0))).toBe(true);
    expect(readyAsItStands(slot(0, 0, { state: 5, reading: true }))).toBe(false);
    expect(readyAsItStands(slot(0, 0, { bambu: null }))).toBe(false);
    expect(readyAsItStands(empty(0, 0))).toBe(false);
  });
});

describe('the rules against what the real AMS reported (recording slot-insert)', () => {
  const steps = replay('slot-insert');
  const ms = (t: string) => Date.parse(t);
  const time = (t: string) => t.slice(11, 19);

  /** Opens a window at `from` and follows the reports: when a slot is detected, and when it is read. */
  function follow(from: string) {
    let seen = new Set<string>();
    let target: SpoolLoadSlot | null = null;
    let watch: ReadWatch = NEW_READ_WATCH;
    let detectedAt: string | null = null;
    for (const step of steps) {
      if (time(step.t) < from) continue;
      const slots = step.state.status?.slots ?? [];
      if (target === null) {
        const result = watchInsertion(seen, slots);
        seen = result.seenEmpty;
        if (result.inserted.length === 0) continue;
        expect(result.inserted).toHaveLength(1);
        target = result.inserted[0] as SpoolLoadSlot;
        detectedAt = time(step.t);
      }
      const found = slots.find((s) => s.ams_id === target?.ams_id && s.tray_id === target.tray_id);
      const read = advanceRead(watch, found, ms(step.t));
      watch = read.watch;
      if (read.outcome === 'ready') return { target, detectedAt, readyAt: time(step.t), slot: found, watch };
      expect(read.outcome).toBe('wait');
    }
    throw new Error('the slot never became ready');
  }

  it('a third-party spool pushed into slot 0 with an empty extruder: detected at once, read after 21 s', () => {
    const load = follow('23:42:40');
    expect(load.target).toEqual({ ams_id: 0, tray_id: 0 });
    expect(load.detectedAt).toBe('23:42:50');
    expect(load.readyAt).toBe('23:43:11');
    expect(load.watch.sawRead).toBe(true);
    expect(load.slot).toMatchObject({ state: 11, bambu: false, tray_uuid: null });
  });

  it('an original Bambu spool pushed into slot 3: done only once the AMS has measured it, after 37 s', () => {
    const load = follow('23:50:40');
    expect(load.target).toEqual({ ams_id: 0, tray_id: 3 });
    expect(load.detectedAt).toBe('23:50:48');
    // Not at 23:51:07, the first `state` 11 with its spool ID: the AMS turns the spool until 23:51:25.
    expect(load.readyAt).toBe('23:51:25');
    expect(load.slot).toMatchObject({ state: 11, bambu: true, remain: 73, in_use: false });
    expect(load.slot?.tray_uuid).not.toBeNull();
    expect(load.slot?.tag_uid).not.toBeNull();
    expect(load.watch).toEqual(READ_WATCH_AFTER_READ);
  });

  it('a spool pushed in while another slot is loaded: no read, ready once it has settled', () => {
    const load = follow('23:37:50');
    expect(load.target).toEqual({ ams_id: 0, tray_id: 0 });
    expect(load.detectedAt).toBe('23:37:59');
    // Back at 11 with the old values within a second; taken as ready 3 s later, no read having begun.
    expect(load.watch.sawRead).toBe(false);
    expect(load.readyAt >= '23:38:03' && load.readyAt <= '23:38:05').toBe(true);
  });

  it('a re-read of a slot that was full all along is no insertion', () => {
    // 23:43:19: `ams_get_rfid` from the screen reads slot 0 again; nothing was pushed in until 23:45:19 (slot 1).
    let seen = new Set<string>();
    for (const step of steps) {
      const t = time(step.t);
      if (t < '23:43:12' || t > '23:45:00') continue;
      const result = watchInsertion(seen, step.state.status?.slots ?? []);
      seen = result.seenEmpty;
      expect(result.inserted, t).toEqual([]);
    }
  });
});

describe('a slot chosen by hand', () => {
  const loaded = { state: 27, hall_out: true, in_use: true };

  it('is set up at once when it stands ready, and read first when it was just filled or is being read', () => {
    expect(manualChoice(slot(0, 1), false, false)).toBe('set_up');
    expect(manualChoice(slot(255, 254), false, false)).toBe('set_up');
    expect(manualChoice(slot(0, 1), true, false)).toBe('wait_for_read');
    expect(manualChoice(slot(0, 1, { state: 5, reading: true }), false, false)).toBe('wait_for_read');
    expect(manualChoice(slot(0, 1, { state: 3 }), true, false)).toBe('wait_for_read');
  });

  it('is refused when it is neither ready nor on its way there: the slot loaded in the extruder', () => {
    expect(manualChoice(slot(0, 1, loaded), false, false)).toBe('in_use');
    expect(
      manualChoice(slot(0, 1, { ...loaded, bambu: true, tray_uuid: UUID, remain: 74 }), false, false),
    ).toBe('in_use');
    expect(manualChoice(slot(0, 1, { state: 27, hall_out: true }), false, false)).toBe('not_ready');
    expect(manualChoice(slot(0, 1, { state: 3, bambu: null }), false, false)).toBe('not_ready');
    expect(manualChoice(slot(0, 1, { bambu: null }), false, false)).toBe('not_ready');
  });

  it('waits for the AMS to measure an original Bambu spool it has read, unless it never read the slot', () => {
    const turning = { ...loaded, bambu: true, tray_uuid: UUID, remain: -1 };
    expect(manualChoice(slot(0, 1, turning), false, false)).toBe('wait_for_level');
    expect(manualChoice(slot(0, 1, { ...turning, state: 11, in_use: false }), false, false)).toBe(
      'wait_for_level',
    );
    expect(measuringLevel(slot(0, 1, turning), false)).toBe(true);
    // Not read since it was seen empty: the values of the spool before, `remain` -1 for good – nothing to wait for.
    expect(measuringLevel(slot(0, 1, turning), true)).toBe(false);
    expect(manualChoice(slot(0, 1, { ...turning, state: 11, in_use: false }), false, true)).toBe('set_up');
    expect(measuringLevel(slot(0, 1, { ...turning, remain: 73 }), false)).toBe(false);
    expect(measuringLevel(slot(0, 1), false)).toBe(false);
    expect(measuringLevel(slot(255, 254, { bambu: true, remain: -1 }), false)).toBe(false);
  });
});

describe('whether the AMS read the scanned tag', () => {
  it('compares the 4-byte UID with the start of tag_uid', () => {
    expect(sameTag('A1B2C3D4', 'A1B2C3D400000100')).toBe(true);
    expect(sameTag('a1b2c3d4', 'A1B2C3D400000100')).toBe(true);
    expect(sameTag('A1B2C3D4', '11223344 00000100'.replace(' ', ''))).toBe(false);
    expect(sameTag('A1B2C3D4', null)).toBe(false);
    // An NTAG's 7-byte UID is never a Bambu tag.
    expect(sameTag('04A1B2C3D4E5F6', '04A1B2C3D4E5F600')).toBe(false);
  });
});

describe('what happens with a read slot', () => {
  const petg = spool({ id: 2 });
  const white = spool({ id: 1, name: 'PLA Basic White', bambu_tray_uuid: UUID, nfc_uid: 'A1B2C3D4' });
  const decide = (change: Partial<LoadDecisionInput>) =>
    decideLoad({
      mode: 'load',
      uid: '04A1B2C3D4E5F6',
      spool: petg,
      slot: slot(0, 1),
      unverified: false,
      spoolOfSlot: null,
      ...change,
    });
  const bambuSlot = (uuid = UUID, tagUid: string | null = 'A1B2C3D400000100') =>
    slot(0, 1, { bambu: true, tray_uuid: uuid, tag_uid: tagUid });

  it('writes the slot for a third-party spool, also when the AMS did not read it', () => {
    expect(decide({})).toEqual({ action: 'write', spoolId: 2 });
    expect(decide({ unverified: true })).toEqual({ action: 'write', spoolId: 2 });
  });

  it('writes the external holder for any spool', () => {
    expect(decide({ slot: slot(255, 254) })).toEqual({ action: 'write', spoolId: 2 });
    expect(decide({ slot: slot(255, 254), spool: white, uid: 'A1B2C3D4' })).toEqual({
      action: 'write',
      spoolId: 1,
    });
  });

  it('never writes a slot with an original Bambu spool', () => {
    expect(decide({ slot: bambuSlot() })).toEqual({ action: 'fail', code: 'bambu_mismatch' });
    // Not read: the Bambu values may be those of the spool before.
    expect(decide({ slot: bambuSlot(), unverified: true })).toEqual({ action: 'fail', code: 'not_read' });
  });

  it('assigns a scanned Bambu spool only where the AMS read its spool ID', () => {
    const scan = { spool: white, uid: 'A1B2C3D4' };
    expect(decide({ ...scan, slot: bambuSlot() })).toEqual({
      action: 'bambu',
      spoolId: 1,
      trayUuid: UUID,
      teach: 'none',
      verified: true,
    });
    expect(decide({ ...scan, slot: bambuSlot(OTHER_UUID) })).toEqual({
      action: 'fail',
      code: 'bambu_mismatch',
    });
    expect(decide({ ...scan, slot: slot(0, 1) })).toEqual({ action: 'fail', code: 'bambu_not_recognised' });
    expect(decide({ ...scan, slot: bambuSlot(), unverified: true })).toEqual({
      action: 'fail',
      code: 'not_read',
    });
    expect(decide({ ...scan, slot: slot(0, 1), unverified: true })).toEqual({
      action: 'fail',
      code: 'not_read',
    });
  });

  it('learns an unknown tag from the Bambu spool the AMS read', () => {
    const learn = { mode: 'learn' as const, uid: 'A1B2C3D4', spool: null };
    expect(decide({ ...learn, slot: bambuSlot(), spoolOfSlot: white })).toEqual({
      action: 'bambu',
      spoolId: 1,
      trayUuid: UUID,
      teach: 'link',
      verified: true,
    });
    // The AMS read another tag: the spool's other one, or another spool pushed in instead. Assigned by what the
    // AMS read, but the scanned tag is not stored on it.
    expect(decide({ ...learn, slot: bambuSlot(UUID, '1122334400000100'), spoolOfSlot: white })).toEqual({
      action: 'bambu',
      spoolId: 1,
      trayUuid: UUID,
      teach: 'not_verified',
      verified: false,
    });
    expect(decide({ ...learn, slot: bambuSlot(UUID, null), spoolOfSlot: white })).toMatchObject({
      teach: 'not_verified',
      verified: false,
    });
    expect(decide({ ...learn, slot: bambuSlot(OTHER_UUID), spoolOfSlot: null })).toEqual({
      action: 'unknown_spool',
      trayUuid: OTHER_UUID,
      verified: true,
    });
    expect(decide({ ...learn, slot: bambuSlot(OTHER_UUID, '1122334400000100'), spoolOfSlot: null })).toEqual({
      action: 'unknown_spool',
      trayUuid: OTHER_UUID,
      verified: false,
    });
    expect(decide({ ...learn, slot: slot(0, 1) })).toEqual({ action: 'fail', code: 'bambu_not_recognised' });
    expect(decide({ ...learn, slot: bambuSlot(), spoolOfSlot: white, unverified: true })).toEqual({
      action: 'fail',
      code: 'not_read',
    });
    expect(decide({ ...learn, slot: slot(255, 254) })).toEqual({ action: 'fail', code: 'not_read' });
  });

  it('fails a window of mode load that has no spool', () => {
    expect(decide({ spool: null })).toEqual({ action: 'fail', code: 'internal' });
  });
});
