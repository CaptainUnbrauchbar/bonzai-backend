// The load window over the fake app's spools, the real slot assignment, a slot source and an NFC reader fed by hand
// and a fake printer control: every rule and edge of a scan followed by an insertion. The clock is the test's.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp, FAKE_APP_SPOOLS } from '../../src/adapters/app/fake.ts';
import { emulatedMifareClassic, emulatedNtag } from '../../src/adapters/nfc/emulated-tag.ts';
import { createMockNfcHardware } from '../../src/adapters/nfc/mock.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError, conflict, gatewayTimeout } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { fromHex } from '../../src/services/nfc/ndef.ts';
import { createNfcService } from '../../src/services/nfc/service.ts';
import {
  createReadOnlyPrinterControl,
  DEFAULT_K_PROFILE_REPLY_TIMEOUT_MS,
  DEFAULT_K_PROFILE_SELECT_TIMEOUT_MS,
  DEFAULT_SLOT_WRITE_TIMEOUT_MS,
  type PrinterControlService,
  type SlotWriteResult,
  type WriteSlotInput,
} from '../../src/services/printer/control.ts';
import type { SlotDetail } from '../../src/services/printer/model.ts';
import { RUNNER_BUSY_LIMIT_MS } from '../../src/services/queue/runner.ts';
import { createSlotService } from '../../src/services/slots/service.ts';
import type { SlotObservation, SlotSource } from '../../src/services/slots/source.ts';
import {
  controlHeldByLoadWindow,
  createSpoolLoadService,
  offSpoolLoadState,
  type SpoolLoadNfcSource,
} from '../../src/services/spool-load/service.ts';
import {
  LOAD_CHANGE_REST_MS,
  LOAD_CHANGE_WAIT_MAX_MS,
  LOAD_HOLD_LIMIT_MS,
  LOAD_LEVEL_TIMEOUT_MS,
} from '../../src/services/spool-load/rules.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import type { NfcEvent, NfcTag } from '../../src/shared/nfc.ts';
import type { SlotEvent } from '../../src/shared/slots.ts';
import {
  SpoolLoadStateSchema,
  type SpoolLoadEvent,
  type SpoolLoadState,
} from '../../src/shared/spool-load.ts';
import { capturingLogger } from '../helpers.ts';
import { replay } from '../printer/recordings.ts';
import { slot } from '../slots/fixtures.ts';

/** The fake app's spools: 1 PLA Basic White (original Bambu spool), 2 PETG Black (tag), 3 PLA Matte Grey. */
const WHITE = 1;
const PETG = 2;
const GREY = 3;
const WHITE_UUID = '0123456789ABCDEF0123456789ABCDEF';
const OTHER_UUID = 'F0E1D2C3B4A5968778695A4B3C2D1E0F';
/** With `secondBambu`: a second original Bambu spool, whose spool ID is `OTHER_UUID`. */
const BLUE = 4;
const BLUE_SPOOL = {
  name: 'PETG Basic Blue',
  quantity: 1000,
  attributes: {
    material: 'PETG',
    hersteller: 'Bambu Lab',
    farbe_name: 'Blue',
    farbe_hex: '#0A2CA5',
    nenngewicht_g: 1000,
    bambu_tray_uuid: 'F0E1D2C3B4A5968778695A4B3C2D1E0F',
    tray_info_idx: 'GFG00',
  },
};
const PETG_TAG = '04A1B2C3D4E5F6';
const GREY_TAG = '04112233445566';
const BAMBU_TAG = 'A1B2C3D4';
const START = '2026-12-18T12:00:00Z';

const unread = { tray_type: null, tray_info_idx: null, tray_color: null, bambu: null, cali_idx: null };
const empty = (amsId: number, trayId: number) =>
  slot(amsId, trayId, { state: 10, present: false, ...unread });
const whiteSlot = (trayId: number, tagUid = `${BAMBU_TAG}00000100`) =>
  slot(0, trayId, { bambu: true, tray_uuid: WHITE_UUID, tag_uid: tagUid, remain: 80 });

/** AMS 0: slot 0 a third-party spool, 1 and 3 empty, 2 a third-party spool; the external holder. */
const BASE: SlotDetail[] = [slot(0, 0), empty(0, 1), slot(0, 2), empty(0, 3), slot(255, 254)];
/** `BASE` with other slots in place of those with the same address. */
const withSlots = (...changed: SlotDetail[]) =>
  BASE.map((s) => changed.find((c) => c.ams_id === s.ams_id && c.tray_id === s.tray_id) ?? s);

const tag = (uid: string, change: Partial<NfcTag> = {}): NfcTag => ({
  uid,
  kind: 'openspool',
  chip: 'ntag215',
  atr: null,
  data_area_bytes: 496,
  writable: true,
  refusal: null,
  openspool: null,
  placed_at: START,
  ...change,
});
const bambuTag = (uid = BAMBU_TAG) =>
  tag(uid, { kind: 'foreign', chip: 'mifare_classic_1k', writable: false, refusal: 'foreign' });

function fakeSource(initial: SlotObservation | null) {
  let current = initial;
  /** The AMS changes filament: every report says so (`ams_status` high byte 1). */
  let changing = false;
  const listeners = new Set<(observation: SlotObservation) => void>();
  const source: SlotSource = {
    current: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return {
    source,
    listeners,
    /** `staleReason`: why a report that is not fresh is none, as the real source names it. */
    report(slots: SlotDetail[], fresh = true, staleReason?: SlotObservation['staleReason']) {
      current = fresh || staleReason === undefined ? { slots, fresh } : { slots, fresh, staleReason };
      if (changing) current = { ...current, filamentChanging: true };
      for (const listener of [...listeners]) listener(current);
    },
    /** A report of the same slots that says whether the AMS changes filament, and every one after it. */
    change(on: boolean) {
      changing = on;
      this.report(current?.slots ?? []);
    },
    /** A report of the same slots, as the printer sends one every second or so. */
    again() {
      this.report(current?.slots ?? []);
    },
  };
}

function fakeNfc() {
  const listeners = new Set<(event: NfcEvent | null) => void>();
  let onReader: NfcTag | null = null;
  return {
    listeners,
    source: {
      state: () => ({ tag: onReader }),
      subscribe(listener: (event: NfcEvent | null) => void) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
    /** A person places a tag. */
    place(placed: NfcTag) {
      onReader = placed;
      for (const listener of [...listeners]) {
        listener({
          kind: 'tag_placed',
          at: START,
          tag: placed,
          already_on_reader: false,
          back_on_reader: false,
        });
      }
    },
    /** The reader comes up with a tag lying on it: a start of the bridge, the reader plugged in again. */
    comeUpWith(lying: NfcTag) {
      onReader = lying;
      for (const listener of [...listeners]) {
        listener({
          kind: 'tag_placed',
          at: START,
          tag: lying,
          already_on_reader: true,
          back_on_reader: false,
        });
      }
    },
    /** The reader lost the tag for a moment and found it again. */
    comeBackWith(back: NfcTag) {
      onReader = back;
      for (const listener of [...listeners]) {
        listener({
          kind: 'tag_placed',
          at: START,
          tag: back,
          already_on_reader: false,
          back_on_reader: true,
        });
      }
    },
    /** The card leaves the reader; `null` for one whose UID was not read. */
    remove(uid: string | null) {
      onReader = null;
      for (const listener of [...listeners]) listener({ kind: 'tag_removed', at: START, uid });
    },
  };
}

const written: SlotWriteResult = {
  confirmed_at: '2026-12-18T12:00:01Z',
  k_profile: { status: 'set', cali_idx: 1, name: 'Generic PETG', reason: 'matched' },
  nozzle_diameter: 0.4,
};

const dirs: string[] = [];
const stops: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(START));
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type SetupOptions = {
  db?: Database;
  slots?: SlotDetail[] | null;
  fresh?: boolean;
  /** Gives the White Bambu spool a tag UID in the app, as after it was learned. */
  whiteTag?: string;
  /** Gives the Grey third-party spool a tag UID in the app. */
  greyTag?: string;
  /** `false`: the slot assignment does not watch the reports (it would recognise a Bambu spool first). */
  watcher?: boolean;
  /** Adds a second original Bambu spool to the app: `BLUE`, with the spool ID `OTHER_UUID`. */
  secondBambu?: boolean;
  /** The reader the window listens to, in place of the one fed by hand. */
  reader?: SpoolLoadNfcSource;
  /** The clock the window counts its waits on, in place of the fake timers' `Date`. */
  monotonicMs?: () => number;
  log?: typeof silentLogger;
};

async function setup(options: SetupOptions = {}) {
  const db = options.db ?? openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp({
    now: () => new Date('2026-12-18T10:00:00Z'),
    items: options.secondBambu ? [...FAKE_APP_SPOOLS, BLUE_SPOOL] : undefined,
  });
  if (options.whiteTag) {
    fake.controls.edit(WHITE, {
      attributes: { ...FAKE_APP_SPOOLS[0]?.attributes, nfc_uid: options.whiteTag },
    });
  }
  if (options.greyTag) {
    fake.controls.edit(GREY, {
      attributes: { ...FAKE_APP_SPOOLS[2]?.attributes, nfc_uid: options.greyTag },
    });
  }
  const spools = createSpoolService({
    db,
    app: fake.inventory,
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
  });
  await spools.refresh();
  const feed = fakeSource(
    options.slots === null ? null : { slots: options.slots ?? BASE, fresh: options.fresh ?? true },
  );
  const writes: WriteSlotInput[] = [];
  const printer = {
    busy: false,
    write: (_input: WriteSlotInput): Promise<SlotWriteResult> => Promise.resolve(written),
  };
  const control: PrinterControlService = {
    ...createReadOnlyPrinterControl(silentLogger),
    writeSlot: (input) => {
      writes.push(input);
      return printer.write(input);
    },
    busy: () => printer.busy,
  };
  const slots = createSlotService({ db, source: feed.source, control, spools, log: silentLogger });
  const slotEvents: SlotEvent[] = [];
  slots.subscribe((event) => {
    if (event) slotEvents.push(event);
  });
  if (options.watcher !== false) slots.start();
  const nfc = fakeNfc();
  /** While set, the link of a tag to its spool waits for it: the app answers late. */
  let appAnswers: Promise<void> | null = null;
  const load = createSpoolLoadService({
    nfc: options.reader ?? nfc.source,
    source: feed.source,
    slots,
    spools: {
      find: spools.find,
      findByNfcUid: spools.findByNfcUid,
      findByTrayUuid: spools.findByTrayUuid,
      link: async (id, input, linkOptions) => {
        if (appAnswers) await appAnswers;
        return spools.link(id, input, linkOptions);
      },
    },
    control,
    log: options.log ?? silentLogger,
    // The fake timers move `Date`: it serves as the clock that never jumps, unless a test brings its own.
    monotonicMs: options.monotonicMs ?? (() => Date.now()),
  });
  /** Makes the app slow: every link waits until the returned function is called. */
  const holdLinks = (): (() => void) => {
    let release: () => void = () => undefined;
    appAnswers = new Promise<void>((resolve) => (release = resolve));
    return () => {
      appAnswers = null;
      release();
    };
  };
  const events: { event: SpoolLoadEvent; state: SpoolLoadState }[] = [];
  load.subscribe((event, state) => {
    if (event) events.push({ event, state: SpoolLoadStateSchema.parse(state) });
  });
  load.start();
  stops.push(() => {
    load.stop();
    slots.stop();
  });
  const kinds = () => events.map((e) => e.event.kind);
  const win = () => {
    const current = load.state().window;
    if (!current) throw new Error('no window');
    return current;
  };
  /** A spool pushed into an AMS slot with an empty extruder: 1 → 5 (read) → 11 with `after`. */
  const push = (trayId: number, after: SlotDetail = slot(0, trayId), others: SlotDetail[] = []) => {
    feed.report(withSlots(slot(0, trayId, { state: 1, ...unread }), ...others));
    feed.report(withSlots(slot(0, trayId, { state: 5, reading: true, ...unread }), ...others));
    feed.report(withSlots(after, ...others));
  };
  const assignments = () =>
    slots
      .list()
      .slots.filter((s) => s.assignment)
      .map((s) => [s.ams_id, s.tray_id, s.assignment?.spool_id, s.assignment?.source]);
  return {
    db,
    fake,
    spools,
    feed,
    slots,
    slotEvents,
    nfc,
    load,
    events,
    kinds,
    win,
    push,
    writes,
    printer,
    assignments,
    control,
    holdLinks,
  };
}

async function rejection(run: () => unknown): Promise<AppError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error('did not fail');
}

describe('a known tag on the reader', () => {
  it('opens a window for its spool that waits 60 s', async () => {
    const { nfc, load, events, win } = await setup();
    expect(load.state()).toEqual({ enabled: true, window_seconds: 60, window: null });

    nfc.place(tag(PETG_TAG));

    expect(events.map((e) => e.event)).toEqual([
      { kind: 'opened', at: START, window_id: 1, uid: PETG_TAG, reason: null },
    ]);
    expect(win()).toMatchObject({
      id: 1,
      mode: 'load',
      status: 'waiting',
      uid: PETG_TAG,
      spool: { id: PETG, name: 'PETG Black' },
      opened_at: START,
      expires_at: '2026-12-18T12:01:00Z',
      expires_in_seconds: 60,
      slot: null,
      detection: null,
      candidates: [],
      failure: null,
    });
    await vi.advanceTimersByTimeAsync(12_400);
    expect(win().expires_in_seconds).toBe(48);
    expect(load.inFlux()).toBe(false);
  });

  it('puts the spool into the slot it is pushed into: detected, read, written, K profile selected', async () => {
    const { nfc, load, kinds, win, push, writes, assignments, feed, events } = await setup();
    nfc.place(tag(PETG_TAG));

    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    expect(win()).toMatchObject({
      status: 'reading',
      slot: { ams_id: 0, tray_id: 3 },
      detection: 'automatic',
      expires_at: null,
      expires_in_seconds: null,
    });
    expect(load.inFlux()).toBe(true);
    expect(writes).toEqual([]);

    push(3);
    expect(win().status).toBe('writing');
    await load.idle();

    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
    expect(writes).toEqual([
      {
        amsId: 0,
        trayId: 3,
        setting: {
          tray_type: 'PETG',
          tray_info_idx: 'GFG99',
          tray_color: '1A1A1AFF',
          nozzle_temp_min: 230,
          nozzle_temp_max: 250,
        },
      },
    ]);
    expect(win()).toMatchObject({
      status: 'assigned',
      slot: { ams_id: 0, tray_id: 3 },
      source: 'scan',
      k_profile: { status: 'set', cali_idx: 1, name: 'Generic PETG', reason: 'matched' },
      teach: null,
      failure: null,
      finished_at: START,
    });
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
    expect(load.inFlux()).toBe(false);
    // The state of the last event is what `GET` answers.
    expect(events.at(-1)?.state).toEqual(load.state());
  });

  it('counts the spool as put aside after 60 s without an insertion', async () => {
    const { nfc, kinds, win, push, writes, assignments } = await setup();
    nfc.place(tag(PETG_TAG));

    await vi.advanceTimersByTimeAsync(59_999);
    expect(win().status).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(win()).toMatchObject({ status: 'expired', finished_at: '2026-12-18T12:01:00Z', slot: null });
    expect(kinds()).toEqual(['opened', 'expired']);

    // Pushed in afterwards: nobody is waiting.
    push(3);
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
    expect(kinds()).toEqual(['opened', 'expired']);
  });

  it('does not start the 60 s again while the AMS reads the slot', async () => {
    const { nfc, feed, win, push, load } = await setup();
    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(55_000);
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));

    // The read takes longer than what was left of the 60 s.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(win().status).toBe('reading');
    push(3);
    await load.idle();
    expect(win().status).toBe('assigned');
  });
});

describe('the tag that lies on the reader, taken as placed just now', () => {
  it('opens the window of a tag once a spool was linked to it, without lifting it off', async () => {
    const { nfc, load, spools, kinds, win, push, assignments } = await setup();
    const blank = tag('04FFFFFFFFFFFF', { kind: 'empty' });
    nfc.place(blank);
    expect(kinds()).toEqual(['no_window']);

    // The panel's dialog links the tag to a spool of the app; the tag still lies on the reader.
    await spools.link(GREY, { nfc_uid: '04FFFFFFFFFFFF', replace: false });
    const result = load.rescan();

    expect(result).toMatchObject({
      opened: true,
      reason: null,
      state: { window: { mode: 'load', status: 'waiting', spool: { id: GREY } } },
    });
    expect(kinds()).toEqual(['no_window', 'opened']);
    push(3);
    await load.idle();
    expect(win().status).toBe('assigned');
    expect(assignments()).toEqual([[0, 3, GREY, 'scan']]);
  });

  it('starts an expired window again, says why a tag opens none, and needs a tag on the reader', async () => {
    const { nfc, load, win, kinds } = await setup();
    const none = await rejection(() => load.rescan());
    expect(none.status).toBe(409);
    expect(none.message).toContain('No tag lies on the NFC reader');

    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(win().status).toBe('expired');
    expect(load.rescan().opened).toBe(true);
    expect(win()).toMatchObject({ id: 2, status: 'waiting', expires_in_seconds: 60 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load.rescan()).toMatchObject({
      opened: true,
      state: { window: { id: 2, expires_in_seconds: 60 } },
    });
    expect(kinds()).toEqual(['opened', 'expired', 'opened', 'extended']);

    nfc.place(tag('04FFFFFFFFFFFF'));
    expect(load.rescan()).toMatchObject({ opened: false, reason: 'unknown_tag' });
    nfc.remove('04FFFFFFFFFFFF');
    expect((await rejection(() => load.rescan())).status).toBe(409);
  });

  it('opens nothing while the slot of that very tag is being read or set up', async () => {
    const { nfc, feed, load, win, kinds, printer, push } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));

    expect(load.rescan()).toMatchObject({
      opened: false,
      reason: 'busy',
      state: { window: { id: 1, status: 'reading' } },
    });
    printer.busy = true;
    push(3);
    expect(load.rescan()).toMatchObject({
      opened: false,
      reason: 'busy',
      state: { window: { status: 'writing' } },
    });
    // The same tag: no event either, the window goes on as it was.
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing']);
    printer.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();
    expect(win().status).toBe('assigned');
  });
});

describe('a tag that lay on the reader when the reader came up', () => {
  it('opens no window: a start of the bridge or a reconnect of the reader is no scan', async () => {
    const { nfc, load, events, push, writes, assignments } = await setup();

    nfc.comeUpWith(tag(PETG_TAG));
    nfc.comeUpWith(tag(PETG_TAG));

    expect(load.state().window).toBeNull();
    expect(events.map((e) => e.event)).toEqual([
      { kind: 'no_window', at: START, window_id: null, uid: PETG_TAG, reason: 'already_on_reader' },
      { kind: 'no_window', at: START, window_id: null, uid: PETG_TAG, reason: 'already_on_reader' },
    ]);
    // A spool pushed in now without a scan gets nothing of the parked one.
    push(3);
    await vi.advanceTimersByTimeAsync(10_000);
    await load.idle();
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);

    // An unknown Bambu tag parked there teaches nothing either.
    nfc.comeUpWith(bambuTag());
    expect(load.state().window).toBeNull();
  });

  it('leaves an open window to its own tag, and ends it for another tag found there', async () => {
    const { nfc, load, win, kinds, events, push, writes, assignments } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(40_000);

    // The reader reconnects during the window with the window's own tag on it: no second scan.
    nfc.comeUpWith(tag(PETG_TAG));
    expect(kinds()).toEqual(['opened', 'no_window']);
    expect(win()).toMatchObject({ id: 1, status: 'waiting', uid: PETG_TAG, expires_in_seconds: 20 });

    // It reconnects with another spool's tag on it: nobody knows which spool goes in next.
    nfc.comeUpWith(bambuTag());
    expect(
      events.slice(2).map((e) => [e.event.kind, e.event.window_id, e.event.uid, e.event.reason]),
    ).toEqual([
      ['cancelled', 1, PETG_TAG, null],
      ['no_window', null, BAMBU_TAG, 'already_on_reader'],
    ]);
    expect(win()).toMatchObject({ id: 1, status: 'cancelled', cancel_reason: 'other_tag' });

    // Nothing opened for the tag that was found, and what is pushed in gets nothing.
    push(3);
    await vi.advanceTimersByTimeAsync(10_000);
    await load.idle();
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
  });

  it('opens nothing for a tag back on the reader, and ends the window of another tag', async () => {
    const { nfc, load, events, win, kinds } = await setup({ whiteTag: BAMBU_TAG });

    nfc.comeBackWith(tag(PETG_TAG));
    expect(load.state().window).toBeNull();
    expect(events.map((e) => e.event)).toEqual([
      { kind: 'no_window', at: START, window_id: null, uid: PETG_TAG, reason: 'back_on_reader' },
    ]);

    // The window's own tag back on the reader changes nothing, not even its time.
    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(40_000);
    nfc.comeBackWith(tag(PETG_TAG));
    expect(kinds()).toEqual(['no_window', 'opened', 'no_window']);
    expect(win()).toMatchObject({
      id: 1,
      status: 'waiting',
      uid: PETG_TAG,
      expires_in_seconds: 20,
      cancel_reason: null,
      cancel_message: null,
    });

    // Another tag back on it ends the window, with a text for the person in both languages.
    nfc.comeBackWith(bambuTag());
    expect(
      events.slice(3).map((e) => [e.event.kind, e.event.window_id, e.event.uid, e.event.reason]),
    ).toEqual([
      ['cancelled', 1, PETG_TAG, null],
      ['no_window', null, BAMBU_TAG, 'back_on_reader'],
    ]);
    expect(win()).toMatchObject({
      id: 1,
      status: 'cancelled',
      cancel_reason: 'other_tag',
      cancel_message: {
        en: API_MESSAGES.en.spoolLoad.otherTagShowed,
        de: API_MESSAGES.de.spoolLoad.otherTagShowed,
      },
    });
    expect(win().cancel_message?.en).toContain('scan the spool again');
    expect(win().cancel_message?.de).toContain('scanne die Spule noch einmal');

    // The time of the ended window never runs out, and the panel can still ask for the tag on the reader.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(kinds()).toHaveLength(5);
    expect(load.rescan()).toMatchObject({ opened: true, reason: null });
    expect(win()).toMatchObject({ id: 2, status: 'waiting', uid: BAMBU_TAG, spool: { id: WHITE } });
  });

  it('ends an open window for a card back on the reader or found there that could not be read', async () => {
    const nobody = () => tag(null as unknown as string, { kind: 'unreadable', uid: null });
    const { log, lines } = capturingLogger();
    const back = await setup({ log });
    back.nfc.place(tag(PETG_TAG));
    back.nfc.comeBackWith(nobody());
    expect(back.kinds()).toEqual(['opened', 'cancelled', 'no_window']);
    expect(back.win()).toMatchObject({ id: 1, status: 'cancelled', cancel_reason: 'other_tag' });
    expect(back.events.at(-1)?.event).toMatchObject({ uid: null, reason: 'back_on_reader' });
    // The log says why the window ended: at the reader this is what tells a tag that showed from a person.
    expect(lines.find((line) => line.msg === 'Load window ended')).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'other_tag',
    });

    const found = await setup();
    found.nfc.place(tag(PETG_TAG));
    found.nfc.comeUpWith(nobody());
    expect(found.kinds()).toEqual(['opened', 'cancelled', 'no_window']);
    expect(found.win()).toMatchObject({ id: 1, status: 'cancelled', cancel_reason: 'other_tag' });
    expect(found.events.at(-1)?.event).toMatchObject({ uid: null, reason: 'already_on_reader' });
  });

  it('gets its window when the panel asks for it on purpose', async () => {
    const { nfc, load, win } = await setup();
    nfc.comeUpWith(tag(PETG_TAG));

    expect(load.rescan()).toMatchObject({ opened: true, reason: null });
    expect(win()).toMatchObject({ id: 1, mode: 'load', status: 'waiting', spool: { id: PETG } });
  });
});

describe('cancelling', () => {
  it('ends a waiting window, and one whose slot is still being read', async () => {
    const waiting = await setup();
    expect(waiting.load.cancel()).toMatchObject({ cancelled: false, state: { window: null } });
    waiting.nfc.place(tag(PETG_TAG));
    expect(waiting.load.cancel()).toMatchObject({
      cancelled: true,
      state: { window: { status: 'cancelled', cancel_reason: 'user' } },
    });
    expect(waiting.kinds()).toEqual(['opened', 'cancelled']);
    expect(waiting.load.cancel().cancelled).toBe(false);
    // The expiry of the cancelled window never fires.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(waiting.kinds()).toEqual(['opened', 'cancelled']);

    const reading = await setup();
    reading.nfc.place(tag(PETG_TAG));
    reading.feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    expect(reading.load.cancel().cancelled).toBe(true);
    reading.push(3);
    await reading.load.idle();
    expect(reading.writes).toEqual([]);
    // The spool sits in the slot without an assignment.
    expect(reading.assignments()).toEqual([]);
    expect(reading.load.inFlux()).toBe(false);
  });

  it('is refused while the slot is being set up', async () => {
    const { nfc, load, push, printer, win } = await setup();
    let release: (result: SlotWriteResult) => void = () => undefined;
    printer.write = () => new Promise((resolve) => (release = resolve));
    nfc.place(tag(PETG_TAG));
    push(3);

    const error = await rejection(() => load.cancel());
    expect(error.status).toBe(409);
    expect(error.message).toContain('cannot be cancelled');
    expect(win().status).toBe('writing');

    release(written);
    await load.idle();
    expect(win().status).toBe('assigned');
  });
});

describe('another scan during a window', () => {
  it('starts the time anew for the same tag', async () => {
    const { nfc, kinds, win } = await setup();
    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(40_000);

    nfc.remove(PETG_TAG);
    nfc.place(tag(PETG_TAG));

    expect(kinds()).toEqual(['opened', 'extended']);
    expect(win()).toMatchObject({ id: 1, status: 'waiting', expires_in_seconds: 60 });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(win().status).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(win().status).toBe('expired');
  });

  it('ends the window for another tag and opens that tag’s own', async () => {
    const { nfc, events, win, push, load, assignments } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(tag(PETG_TAG));

    nfc.place(bambuTag());

    expect(events.map((e) => [e.event.kind, e.event.window_id, e.state.window?.status])).toEqual([
      ['opened', 1, 'waiting'],
      ['cancelled', 1, 'cancelled'],
      ['opened', 2, 'waiting'],
    ]);
    expect(events[1]?.state.window).toMatchObject({ id: 1, cancel_reason: 'replaced' });
    expect(win()).toMatchObject({ id: 2, mode: 'load', uid: BAMBU_TAG, spool: { id: WHITE } });

    // What is pushed in now is the second spool, not the first.
    push(3, whiteSlot(3));
    await load.idle();
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
  });

  it('ends the window for a tag that opens none, and for a card that could not be read', async () => {
    const { nfc, events, win, kinds } = await setup();
    nfc.place(tag(PETG_TAG));

    // The window's own tag, read by its UID and no further: it is that tag, and the window waits on.
    nfc.place(tag(PETG_TAG, { kind: 'unreadable' }));
    expect(win().status).toBe('waiting');
    expect(events.at(-1)?.event).toMatchObject({ kind: 'no_window', uid: PETG_TAG, reason: 'unreadable' });

    // A card nobody can name may be another spool's: nothing is written for what comes next.
    nfc.place(tag(null as unknown as string, { kind: 'unreadable', uid: null }));
    expect(kinds()).toEqual(['opened', 'no_window', 'cancelled', 'no_window']);
    expect(win()).toMatchObject({ id: 1, status: 'cancelled', cancel_reason: 'other_tag' });
    expect(win().cancel_message?.en).toBe(API_MESSAGES.en.spoolLoad.otherTagShowed);
    expect(events.at(-1)?.event).toMatchObject({ kind: 'no_window', uid: null, reason: 'unreadable' });

    // Another tag read by its UID only is another tag all the same.
    nfc.place(tag(PETG_TAG));
    nfc.place(tag('04FFFFFFFFFFFF', { kind: 'unreadable' }));
    expect(kinds().slice(4)).toEqual(['opened', 'cancelled', 'no_window']);
    expect(win()).toMatchObject({ id: 2, status: 'cancelled', cancel_reason: 'other_tag' });

    // A scanned tag that opens no window replaces it: that is a scan, and says so.
    nfc.place(tag(PETG_TAG));
    nfc.place(tag('04FFFFFFFFFFFF', { kind: 'empty' }));
    expect(kinds().slice(7)).toEqual(['opened', 'cancelled', 'no_window']);
    expect(win()).toMatchObject({
      id: 3,
      status: 'cancelled',
      cancel_reason: 'replaced',
      cancel_message: null,
    });
    expect(events.at(-1)?.event).toEqual({
      kind: 'no_window',
      at: START,
      window_id: null,
      uid: '04FFFFFFFFFFFF',
      reason: 'unknown_tag',
    });
  });

  it('changes nothing while a slot is being read or set up', async () => {
    const { nfc, feed, events, win, push, load, assignments } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(tag(PETG_TAG));
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));

    nfc.place(tag(PETG_TAG));
    nfc.place(bambuTag());

    expect(events.map((e) => [e.event.kind, e.event.reason])).toEqual([
      ['opened', null],
      ['slot_detected', null],
      ['no_window', 'busy'],
    ]);
    expect(win()).toMatchObject({ id: 1, status: 'reading', uid: PETG_TAG });
    push(3);
    await load.idle();
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
  });

  it('takes a card not read right after its own tag left for that tag, for 2 s and no longer', async () => {
    const nobody = () => tag(null as unknown as string, { kind: 'unreadable', uid: null });
    for (const show of ['comeBackWith', 'place', 'comeUpWith'] as const) {
      const soon = await setup();
      soon.nfc.place(tag(PETG_TAG));
      await vi.advanceTimersByTimeAsync(10_000);
      // The reader loses the tag and reports a card it cannot connect to, 1.999 s later.
      soon.nfc.remove(PETG_TAG);
      await vi.advanceTimersByTimeAsync(1_999);
      soon.nfc[show](nobody());
      expect(soon.kinds()).toEqual(['opened', 'no_window']);
      expect(soon.win()).toMatchObject({ id: 1, status: 'waiting', cancel_reason: null });
      // The window keeps the time it had, and its spool pushed in gets its values.
      expect(soon.win().expires_in_seconds).toBe(49);
      soon.push(3);
      await soon.load.idle();
      expect(soon.assignments()).toEqual([[0, 3, PETG, 'scan']]);

      const late = await setup();
      late.nfc.place(tag(PETG_TAG));
      late.nfc.remove(PETG_TAG);
      await vi.advanceTimersByTimeAsync(2_000);
      late.nfc[show](nobody());
      expect(late.kinds()).toEqual(['opened', 'cancelled', 'no_window']);
      expect(late.win()).toMatchObject({ id: 1, status: 'cancelled', cancel_reason: 'other_tag' });
    }
  });

  it('takes a card not read for its own tag only when that tag, read as such, was the last to leave', async () => {
    const nobody = () => tag(null as unknown as string, { kind: 'unreadable', uid: null });

    // The own tag never left: the card is on top of it, or the window was asked for on purpose.
    const never = await setup();
    never.nfc.place(tag(PETG_TAG));
    never.nfc.comeBackWith(nobody());
    expect(never.win()).toMatchObject({ status: 'cancelled', cancel_reason: 'other_tag' });

    // Another card left after it: a card not read that was taken for the own tag, then lifted.
    const twice = await setup();
    twice.nfc.place(tag(PETG_TAG));
    twice.nfc.remove(PETG_TAG);
    await vi.advanceTimersByTimeAsync(500);
    twice.nfc.comeBackWith(nobody());
    expect(twice.win().status).toBe('waiting');
    twice.nfc.remove(null);
    await vi.advanceTimersByTimeAsync(500);
    twice.nfc.comeBackWith(nobody());
    expect(twice.win()).toMatchObject({ status: 'cancelled', cancel_reason: 'other_tag' });

    // A card shown in between, though the window stayed: the own tag back on the reader and still there.
    const back = await setup();
    back.nfc.place(tag(PETG_TAG));
    back.nfc.remove(PETG_TAG);
    await vi.advanceTimersByTimeAsync(500);
    back.nfc.comeBackWith(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(500);
    back.nfc.comeBackWith(nobody());
    expect(back.win()).toMatchObject({ status: 'cancelled', cancel_reason: 'other_tag' });

    // Another tag's leaving says nothing about the own one, however short ago.
    const other = await setup();
    other.nfc.place(tag(PETG_TAG));
    other.nfc.remove(PETG_TAG);
    other.nfc.remove('04FFFFFFFFFFFF');
    other.nfc.comeBackWith(nobody());
    expect(other.win()).toMatchObject({ status: 'cancelled', cancel_reason: 'other_tag' });

    // And a card read by its UID as another tag is another tag, also within the 2 s.
    const named = await setup();
    named.nfc.place(tag(PETG_TAG));
    named.nfc.remove(PETG_TAG);
    named.nfc.comeBackWith(tag('04FFFFFFFFFFFF', { kind: 'unreadable' }));
    expect(named.win()).toMatchObject({ status: 'cancelled', cancel_reason: 'other_tag' });
  });

  it('lets no tag that shows without a scan end a window whose slot is being read', async () => {
    const { nfc, feed, events, win, push, load, assignments } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(tag(PETG_TAG));
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));

    nfc.comeBackWith(bambuTag());
    nfc.comeUpWith(bambuTag());
    nfc.place(tag(null as unknown as string, { kind: 'unreadable', uid: null }));

    expect(events.map((e) => [e.event.kind, e.event.reason])).toEqual([
      ['opened', null],
      ['slot_detected', null],
      ['no_window', 'back_on_reader'],
      ['no_window', 'already_on_reader'],
      ['no_window', 'busy'],
    ]);
    expect(win()).toMatchObject({ id: 1, status: 'reading', uid: PETG_TAG });
    push(3);
    await load.idle();
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
  });

  it('opens nothing for an unknown NTAG, another chip or without a window before', async () => {
    const { nfc, events, load } = await setup();

    nfc.place(tag('04FFFFFFFFFFFF'));
    nfc.place(bambuTag('04A1B2C3D4E5FF'));
    nfc.remove('04A1B2C3D4E5FF');

    expect(events.map((e) => [e.event.kind, e.event.reason])).toEqual([
      ['no_window', 'unknown_tag'],
      ['no_window', 'unsupported'],
    ]);
    expect(load.state().window).toBeNull();
  });
});

describe('which slot is taken', () => {
  it('only a slot this window saw empty: a re-read of a full slot or one that was full all along is none', async () => {
    const { nfc, feed, win, kinds } = await setup();
    nfc.place(tag(PETG_TAG));

    // A re-read of slot 0: read states, but it was never empty.
    feed.report(withSlots(slot(0, 0, { state: 1 })));
    feed.report(withSlots(slot(0, 0, { state: 5, reading: true })));
    feed.report(withSlots(slot(0, 0)));
    // An unknown presence, and the external holder.
    feed.report(withSlots(slot(0, 1, { present: null, state: null }), slot(255, 254, { present: true })));

    expect(win().status).toBe('waiting');
    expect(kinds()).toEqual(['opened']);
  });

  it('a slot emptied during the window and filled again', async () => {
    const { nfc, feed, load, win, slotEvents, assignments } = await setup({
      slots: [slot(0, 0), slot(0, 1), slot(255, 254)],
    });
    nfc.place(tag(PETG_TAG));

    // The spool before is pulled out of slot 0, the scanned one pushed in.
    feed.report([empty(0, 0), slot(0, 1), slot(255, 254)]);
    feed.report([slot(0, 0, { state: 1, ...unread }), slot(0, 1), slot(255, 254)]);
    expect(win()).toMatchObject({ status: 'reading', slot: { ams_id: 0, tray_id: 0 } });
    feed.report([slot(0, 0, { state: 21, reading: true, ...unread }), slot(0, 1), slot(255, 254)]);
    feed.report([slot(0, 0), slot(0, 1), slot(255, 254)]);
    await load.idle();

    expect(assignments()).toEqual([[0, 0, PETG, 'scan']]);
    expect(slotEvents.map((e) => e.kind)).toEqual(['assigned']);
  });

  it('the first one filled; a second one filled later is not looked at', async () => {
    const { nfc, feed, load, win, assignments, kinds } = await setup();
    nfc.place(tag(PETG_TAG));

    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    feed.report(
      withSlots(slot(0, 3, { state: 5, reading: true, ...unread }), slot(0, 1, { state: 1, ...unread })),
    );
    feed.report(withSlots(slot(0, 3), slot(0, 1, { state: 5, reading: true, ...unread })));
    await load.idle();
    feed.report(withSlots(slot(0, 3), slot(0, 1)));

    expect(win()).toMatchObject({ status: 'assigned', slot: { ams_id: 0, tray_id: 3 } });
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
  });

  it('none by itself when two are filled at once: a person chooses among the candidates', async () => {
    const { nfc, feed, load, win, kinds, assignments, writes } = await setup();
    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(50_000);

    const both = [slot(0, 1, { state: 1, ...unread }), slot(0, 3, { state: 1, ...unread })];
    feed.report(withSlots(...both));

    expect(win()).toMatchObject({
      status: 'waiting',
      slot: null,
      candidates: [
        { ams_id: 0, tray_id: 1 },
        { ams_id: 0, tray_id: 3 },
      ],
      // Time to choose: the 60 s start anew.
      expires_in_seconds: 60,
    });
    expect(kinds()).toEqual(['opened', 'ambiguous']);
    // Both are read meanwhile; nothing happens by itself.
    feed.report(withSlots(slot(0, 1, { state: 5, reading: true, ...unread }), slot(0, 3)));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes).toEqual([]);

    // Slot 1 is still being read when it is chosen: the window waits for it.
    expect(load.chooseSlot({ ams_id: 0, tray_id: 1 }).window).toMatchObject({
      status: 'reading',
      slot: { ams_id: 0, tray_id: 1 },
      detection: 'manual',
      candidates: [],
    });
    feed.report(withSlots(slot(0, 1), slot(0, 3)));
    await load.idle();

    expect(assignments()).toEqual([[0, 1, PETG, 'scan']]);
    expect(kinds()).toEqual(['opened', 'ambiguous', 'slot_detected', 'writing', 'assigned']);
  });

  it('needs no choice for a scanned Bambu spool, which the AMS names in one of the candidates', async () => {
    const { nfc, feed, load, win, assignments, kinds } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(bambuTag());
    feed.report(withSlots(slot(0, 1, { state: 1, ...unread }), slot(0, 3, { state: 1, ...unread })));
    expect(win().candidates).toHaveLength(2);

    const reading = { state: 5, reading: true, ...unread };
    feed.report(withSlots(slot(0, 1, reading), slot(0, 3, reading)));
    feed.report(withSlots(slot(0, 1), whiteSlot(3)));
    await load.idle();

    expect(win()).toMatchObject({
      status: 'assigned',
      slot: { ams_id: 0, tray_id: 3 },
      detection: 'automatic',
      source: 'bambu',
      tray_uuid: WHITE_UUID,
      candidates: [],
    });
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    // The slot assignment named the slot; the window went on there until the AMS was done with the spool.
    expect(kinds()).toEqual(['opened', 'ambiguous', 'slot_detected', 'writing', 'assigned']);
  });

  it('drops a candidate that is pulled out again and expires without a choice', async () => {
    const { nfc, feed, win, kinds } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.report(withSlots(slot(0, 1, { state: 1, ...unread }), slot(0, 3, { state: 1, ...unread })));

    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    expect(win().candidates).toEqual([{ ams_id: 0, tray_id: 3 }]);
    feed.report(withSlots());
    expect(win().candidates).toEqual([]);
    expect(kinds()).toEqual(['opened', 'ambiguous', 'ambiguous', 'slot_lost']);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(win().status).toBe('expired');
  });

  it('waits anew when the spool is pulled out again before the slot was set up', async () => {
    const { nfc, feed, load, win, kinds, push, assignments } = await setup();
    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(30_000);
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));

    feed.report(withSlots());
    expect(win()).toMatchObject({ status: 'waiting', slot: null, detection: null, expires_in_seconds: 60 });
    expect(load.inFlux()).toBe(false);

    push(1);
    await load.idle();
    expect(kinds()).toEqual(['opened', 'slot_detected', 'slot_lost', 'slot_detected', 'writing', 'assigned']);
    expect(assignments()).toEqual([[0, 1, PETG, 'scan']]);
  });
});

describe('a slot the bridge must not write', () => {
  it('holds an original Bambu spool after the read: nothing is written or assigned', async () => {
    const { nfc, load, win, push, writes, assignments, kinds } = await setup();
    nfc.place(tag(PETG_TAG));

    push(3, slot(0, 3, { bambu: true, tray_uuid: OTHER_UUID, tag_uid: '1122334400000100', remain: 90 }));
    await load.idle();

    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'failed']);
    expect(win()).toMatchObject({
      status: 'failed',
      slot: { ams_id: 0, tray_id: 3 },
      failure: { code: 'bambu_mismatch', error_code: null },
    });
    expect(win().failure?.message.en).toContain('not the scanned spool');
    expect(win().failure?.message.de).toContain('nicht die gescannte');
  });

  it('was not read by the AMS and shows the Bambu spool before (a print, filament loaded)', async () => {
    const { nfc, feed, load, win, writes, assignments } = await setup();
    nfc.place(tag(PETG_TAG));

    // 10 → 3 → 11 within a second, with the values of the spool before and no read state.
    const stale = slot(0, 3, { bambu: true, tray_uuid: OTHER_UUID });
    feed.report(withSlots(slot(0, 3, { state: 3, ...unread })));
    feed.report(withSlots(stale));
    expect(win().status).toBe('reading');
    await vi.advanceTimersByTimeAsync(3_000);
    feed.report(withSlots(stale));
    await load.idle();

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'not_read' } });
    expect(win().failure?.message.en).toContain('Read the tag of the slot again');
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
  });
});

describe('an insertion the AMS does not read', () => {
  it('still writes the slot for a third-party spool, once the slot has settled', async () => {
    const { nfc, feed, load, win, writes, assignments, slots } = await setup();
    nfc.place(tag(PETG_TAG));

    feed.report(withSlots(slot(0, 3, { state: 3, ...unread })));
    feed.report(withSlots(slot(0, 3)));
    await vi.advanceTimersByTimeAsync(2_000);
    feed.report(withSlots(slot(0, 3)));
    // Not yet: a read might still begin.
    expect(win().status).toBe('reading');
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    feed.report(withSlots(slot(0, 3)));
    await load.idle();

    expect(win()).toMatchObject({ status: 'assigned', source: 'scan' });
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
    // The AMS has not read it: the slot stays marked, and a re-read is the way to find a Bambu tag after all.
    expect(slots.list().slots[3]).toMatchObject({ unverified: true, assignment: { spool_id: PETG } });
  });
});

describe('a slot with an assignment', () => {
  it('chosen by hand takes the scanned spool: the spool before is released as replaced', async () => {
    const { nfc, load, slots, slotEvents, win, writes } = await setup();
    await slots.assign({ ams_id: 0, tray_id: 2 }, GREY);
    slotEvents.length = 0;
    writes.length = 0;
    nfc.place(tag(PETG_TAG));

    // Slot 2 stands ready and was not pushed in a moment ago: set up at once.
    expect(load.chooseSlot({ ams_id: 0, tray_id: 2 }).window).toMatchObject({
      status: 'writing',
      slot: { ams_id: 0, tray_id: 2 },
      detection: 'manual',
    });
    await load.idle();

    expect(win()).toMatchObject({ status: 'assigned', source: 'scan' });
    expect(writes).toHaveLength(1);
    expect(slotEvents.map((e) => [e.kind, e.spool_id, e.source, e.reason])).toEqual([
      ['released', GREY, null, 'replaced'],
      ['assigned', PETG, 'scan', null],
    ]);
  });

  it('emptied and filled with the scanned spool: released as removed, then assigned', async () => {
    const { nfc, feed, load, slots, slotEvents } = await setup();
    await slots.assign({ ams_id: 0, tray_id: 2 }, GREY);
    slotEvents.length = 0;
    nfc.place(tag(PETG_TAG));

    feed.report(withSlots(empty(0, 2)));
    feed.report(withSlots(slot(0, 2, { state: 1, ...unread })));
    feed.report(withSlots(slot(0, 2, { state: 5, reading: true, ...unread })));
    feed.report(withSlots(slot(0, 2)));
    await load.idle();

    expect(slotEvents.map((e) => [e.kind, e.tray_id, e.spool_id, e.source ?? e.reason])).toEqual([
      ['released', 2, GREY, 'removed'],
      ['assigned', 2, PETG, 'scan'],
    ]);
  });

  it('moves the scanned spool out of the slot it sat in', async () => {
    const { nfc, load, slots, slotEvents, push } = await setup();
    await slots.assign({ ams_id: 255, tray_id: 254 }, PETG);
    slotEvents.length = 0;
    nfc.place(tag(PETG_TAG));

    push(3);
    await load.idle();

    expect(slotEvents.map((e) => [e.kind, e.ams_id, e.tray_id, e.source ?? e.reason])).toEqual([
      ['released', 255, 254, 'moved'],
      ['assigned', 0, 3, 'scan'],
    ]);
  });
});

describe('a slot chosen by hand', () => {
  it('writes the external holder, which reports no insertion', async () => {
    const { nfc, load, win, writes, assignments, kinds } = await setup();
    nfc.place(tag(PETG_TAG));

    load.chooseSlot({ ams_id: 255, tray_id: 254 });
    await load.idle();

    expect(writes).toMatchObject([{ amsId: 255, trayId: 254, setting: { tray_type: 'PETG' } }]);
    expect(win()).toMatchObject({
      status: 'assigned',
      slot: { ams_id: 255, tray_id: 254 },
      detection: 'manual',
      source: 'scan',
      k_profile: { status: 'set' },
    });
    expect(assignments()).toEqual([[255, 254, PETG, 'scan']]);
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
  });

  it('is refused without a waiting window, for an empty or unknown slot and without a fresh report', async () => {
    const { nfc, feed, load, push } = await setup();
    const choose = (amsId: number, trayId: number) => () =>
      load.chooseSlot({ ams_id: amsId, tray_id: trayId });

    const none = await rejection(choose(0, 0));
    expect(none.status).toBe(409);
    expect(none.message).toContain('Scan the spool first');

    nfc.place(tag(PETG_TAG));
    expect((await rejection(choose(0, 3))).message).toContain('no spool in this slot');
    expect((await rejection(choose(1, 0))).status).toBe(404);
    expect((await rejection(choose(9, 0))).status).toBe(400);
    feed.report(BASE, false);
    const unknown = await rejection(choose(0, 0));
    expect(unknown.status).toBe(503);
    expect(unknown.text(API_MESSAGES.en)).toBe(API_MESSAGES.en.slots.printerUnknown);
    feed.report(BASE, false, 'printer_unreachable');
    expect((await rejection(choose(0, 0))).text(API_MESSAGES.en)).toBe(API_MESSAGES.en.slots.printerUnknown);
    // Connected, but the slots not reported again since: the refusal of the slot assignment, with its own reason.
    feed.report(BASE, false, 'awaiting_slots');
    const awaited = await rejection(choose(0, 0));
    expect(awaited.status).toBe(503);
    expect(awaited.code).toBe('unavailable');
    expect(awaited.details?.[0]?.path).toBe('slots.awaiting_slots');
    expect(awaited.text(API_MESSAGES.de)).toBe(API_MESSAGES.de.slots.awaitingSlots);
    feed.report(BASE);

    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    const set = await rejection(choose(0, 0));
    expect(set.status).toBe(409);
    expect(set.message).toContain('already set');
    push(3);
    await load.idle();
  });

  it('refuses at once a slot that is neither ready nor being read: the slot loaded in the extruder', async () => {
    const { nfc, load, win, kinds, control } = await setup({
      slots: withSlots(
        slot(0, 0, { state: 27, hall_out: true, in_use: true }),
        slot(0, 2, { state: 3, bambu: null }),
      ),
    });
    nfc.place(tag(PETG_TAG));

    const loaded = await rejection(() => load.chooseSlot({ ams_id: 0, tray_id: 0 }));
    expect(loaded.status).toBe(409);
    expect(loaded.message).toContain('feeding filament from this slot');
    const between = await rejection(() => load.chooseSlot({ ams_id: 0, tray_id: 2 }));
    expect(between.status).toBe(409);
    expect(between.message).toContain('neither ready nor being read');
    expect(between.text(API_MESSAGES.de)).toContain('weder bereit noch wird es vom AMS gelesen');

    // Nothing was set and nothing is held: the window still waits.
    expect(win()).toMatchObject({ status: 'waiting', slot: null });
    expect(kinds()).toEqual(['opened']);
    expect(load.inFlux()).toBe(false);
    expect(controlHeldByLoadWindow(control, load).busy()).toBe(false);
  });

  it('waits for the AMS when the chosen slot holds a Bambu spool it still measures', async () => {
    const turning = { bambu: true, tray_uuid: WHITE_UUID, tag_uid: `${BAMBU_TAG}00000100`, remain: -1 };
    const { nfc, feed, load, win, assignments } = await setup({
      whiteTag: BAMBU_TAG,
      slots: withSlots(slot(0, 2, { state: 27, hall_out: true, in_use: true, ...turning })),
    });
    nfc.place(bambuTag());

    expect(load.chooseSlot({ ams_id: 0, tray_id: 2 }).window).toMatchObject({
      status: 'reading',
      detection: 'manual',
    });
    feed.report(withSlots(slot(0, 2, { ...turning })));
    expect(win().status).toBe('reading');
    feed.report(withSlots(slot(0, 2, { ...turning, remain: 73 })));
    await load.idle();

    expect(win()).toMatchObject({ status: 'assigned', source: 'bambu' });
    expect(assignments()).toEqual([[0, 2, WHITE, 'bambu']]);
  });

  it('waits for a slot that is being read when it is chosen', async () => {
    const { nfc, feed, load, win, assignments } = await setup({
      slots: withSlots(slot(0, 0, { state: 5, reading: true })),
    });
    nfc.place(tag(PETG_TAG));

    expect(load.chooseSlot({ ams_id: 0, tray_id: 0 }).window?.status).toBe('reading');
    feed.report(BASE);
    await load.idle();

    expect(win().status).toBe('assigned');
    expect(assignments()).toEqual([[0, 0, PETG, 'scan']]);
  });
});

describe('the spool assigned by another way meanwhile', () => {
  it('ends the window as assigned', async () => {
    const { nfc, slots, win, kinds, load } = await setup();
    nfc.place(tag(PETG_TAG));

    await slots.assign({ ams_id: 0, tray_id: 0 }, PETG);

    expect(win()).toMatchObject({
      status: 'assigned',
      slot: { ams_id: 0, tray_id: 0 },
      detection: 'elsewhere',
      source: 'manual',
      k_profile: null,
    });
    expect(kinds()).toEqual(['opened', 'assigned']);
    // Another spool's assignment is nobody's business.
    nfc.place(tag(PETG_TAG));
    await slots.assign({ ams_id: 0, tray_id: 2 }, GREY);
    expect(win().status).toBe('waiting');
    load.cancel();
  });
});

describe('the read that does not end', () => {
  it('fails after the time limit, naming the printer when it went out of sight', async () => {
    const stuck = await setup();
    stuck.nfc.place(tag(PETG_TAG));
    stuck.feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    await vi.advanceTimersByTimeAsync(74_999);
    expect(stuck.win().status).toBe('reading');
    await vi.advanceTimersByTimeAsync(1);
    expect(stuck.win()).toMatchObject({ status: 'failed', failure: { code: 'read_timeout' } });
    expect(stuck.load.inFlux()).toBe(false);

    const gone = await setup();
    gone.nfc.place(tag(PETG_TAG));
    const reading = withSlots(slot(0, 3, { state: 1, ...unread }));
    gone.feed.report(reading);
    gone.feed.report(reading, false);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(gone.win()).toMatchObject({ status: 'failed', failure: { code: 'printer_unreachable' } });
    expect(gone.win().failure?.message.de).toContain('aus dem Blick verloren');
    expect(gone.writes).toEqual([]);
  });

  it('names the slots that are awaited when the printer is connected but has not reported them again', async () => {
    const awaited = await setup();
    awaited.nfc.place(tag(PETG_TAG));
    const reading = withSlots(slot(0, 3, { state: 1, ...unread }));
    awaited.feed.report(reading);
    awaited.feed.report(reading, false, 'awaiting_slots');
    await vi.advanceTimersByTimeAsync(75_000);

    expect(awaited.win()).toMatchObject({
      status: 'failed',
      failure: {
        code: 'awaiting_slots',
        error_code: null,
        message: {
          en: API_MESSAGES.en.spoolLoad.failures.awaiting_slots,
          de: API_MESSAGES.de.spoolLoad.failures.awaiting_slots,
        },
      },
    });
    expect(awaited.win().failure?.message.en).toContain('has not yet reported');
    expect(awaited.win().failure?.message.de).toContain('noch nicht gemeldet');
    expect(awaited.writes).toEqual([]);

    // Any other reason the source gives is the printer out of sight, as before.
    for (const reason of ['printer_unreachable', 'printer_silent', 'no_report', null] as const) {
      const gone = await setup();
      gone.nfc.place(tag(PETG_TAG));
      gone.feed.report(reading);
      gone.feed.report(reading, false, reason);
      await vi.advanceTimersByTimeAsync(75_000);
      expect(gone.win().failure?.code).toBe('printer_unreachable');
    }
  });
});

describe('the printer out of sight', () => {
  it('detects nothing from reports that are not fresh, and the insertion once they are fresh again', async () => {
    const { nfc, feed, load, win, push, assignments } = await setup();
    nfc.place(tag(PETG_TAG));

    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })), false);
    feed.report(withSlots(slot(0, 3)), false);
    expect(win().status).toBe('waiting');

    // Slot 3 was seen empty when the window opened: filled in the first fresh report, it is the slot.
    push(3);
    await load.idle();
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
  });

  it('takes the first fresh report of a window opened out of sight as where it starts from', async () => {
    const { nfc, feed, win, push, load, assignments } = await setup({ fresh: false });
    nfc.place(tag(PETG_TAG));

    // Slot 1 is full in the first fresh report: nobody saw it empty, so it is not the slot.
    feed.report(withSlots(slot(0, 1)));
    expect(win().status).toBe('waiting');
    push(3, slot(0, 3), [slot(0, 1)]);
    await load.idle();
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
  });

  it('fails the set-up when the reports stopped before it', async () => {
    const { nfc, feed, load, win, printer, writes } = await setup();
    nfc.place(tag(PETG_TAG));
    printer.busy = true;
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    feed.report(withSlots(slot(0, 3)));
    expect(win().status).toBe('writing');

    feed.report(withSlots(slot(0, 3)), false);
    printer.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'printer_unreachable' } });
    expect(writes).toEqual([]);
  });

  it('fails the set-up with the slots awaited when that is why the reports are none', async () => {
    const { nfc, feed, load, win, printer, writes } = await setup();
    nfc.place(tag(PETG_TAG));
    printer.busy = true;
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    feed.report(withSlots(slot(0, 3)));
    expect(win().status).toBe('writing');

    feed.report(withSlots(slot(0, 3)), false, 'awaiting_slots');
    printer.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'awaiting_slots' } });
    expect(writes).toEqual([]);
  });
});

describe('a busy printer control', () => {
  it('is waited for: the slot is written once the other command is done', async () => {
    const { nfc, load, win, push, printer, writes, kinds } = await setup();
    nfc.place(tag(PETG_TAG));
    printer.busy = true;

    push(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(win().status).toBe('writing');
    expect(writes).toEqual([]);
    expect(load.inFlux()).toBe(true);

    printer.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();
    expect(writes).toHaveLength(1);
    expect(win().status).toBe('assigned');
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
  });

  it('that stays busy fails the window when its 75 s are up, with nothing written', async () => {
    const { nfc, load, win, push, printer, writes, assignments } = await setup();
    nfc.place(tag(PETG_TAG));
    printer.busy = true;

    push(3);
    await vi.advanceTimersByTimeAsync(74_000);
    expect(win().status).toBe('writing');
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'control_busy' } });
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
  });

  it('shares the 75 s with the read before it: a slow read leaves the wait for the control less', async () => {
    const { nfc, feed, load, win, printer, control, writes } = await setup();
    const runnerSees = controlHeldByLoadWindow(control, load);
    nfc.place(tag(PETG_TAG));
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    // The AMS takes 50 s over the read, and then another command holds the control.
    await vi.advanceTimersByTimeAsync(50_000);
    printer.busy = true;
    feed.report(withSlots(slot(0, 3)));
    expect(win().status).toBe('writing');

    await vi.advanceTimersByTimeAsync(24_000);
    expect(runnerSees.busy()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'control_busy' } });
    expect(writes).toEqual([]);
    printer.busy = false;
    expect(runnerSees.busy()).toBe(false);
  });

  it('holds the queue runner for 100 s at the very most: a set-up sent as the 75 s end, with its limits', async () => {
    // The slot assignment's write takes as long as the control lets it: 10 s for the values, 5 s and 10 s for the
    // K profile.
    const { nfc, feed, load, win, printer, control } = await setup();
    let confirm: () => void = () => undefined;
    printer.write = () =>
      new Promise((resolve) => {
        confirm = () => resolve(written);
        setTimeout(confirm, 25_000);
      });
    const runnerSees = controlHeldByLoadWindow(control, load);
    nfc.place(tag(PETG_TAG));
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    const boundAt = Date.now();
    await vi.advanceTimersByTimeAsync(74_999);
    expect(win().status).toBe('reading');
    feed.report(withSlots(slot(0, 3)));
    expect(win().status).toBe('writing');

    let heldUntil = 0;
    for (let second = 0; second < 60 && runnerSees.busy(); second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      heldUntil = Date.now();
    }

    expect(win().status).toBe('assigned');
    expect(heldUntil - boundAt).toBeLessThanOrEqual(100_000);
    expect(heldUntil - boundAt).toBeGreaterThan(99_000);
  });

  it('keeps the whole hold 20 s below the time the runner waits with a job that is ready to start', () => {
    const setUp =
      DEFAULT_SLOT_WRITE_TIMEOUT_MS +
      DEFAULT_K_PROFILE_REPLY_TIMEOUT_MS +
      DEFAULT_K_PROFILE_SELECT_TIMEOUT_MS;

    expect(LOAD_HOLD_LIMIT_MS).toBe(75_000);
    expect(setUp).toBe(25_000);
    expect(LOAD_HOLD_LIMIT_MS + setUp).toBeLessThanOrEqual(RUNNER_BUSY_LIMIT_MS - 20_000);
    // The AMS measuring a Bambu spool fits into the hold after the longest read seen (21 s).
    expect(21_000 + LOAD_LEVEL_TIMEOUT_MS).toBeLessThan(LOAD_HOLD_LIMIT_MS);
  });

  it('that takes the control in the same moment is waited for too', async () => {
    const { nfc, load, win, push, printer, writes } = await setup();
    nfc.place(tag(PETG_TAG));
    // The first write loses the race against another command (a start of the queue runner).
    printer.write = () => {
      printer.busy = true;
      printer.write = () => Promise.resolve(written);
      return Promise.reject(conflict((m) => m.control.commandInProgress));
    };

    push(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(win().status).toBe('writing');
    printer.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();

    expect(writes).toHaveLength(2);
    expect(win().status).toBe('assigned');
  });

  it('fails at once when the slot was loaded into the extruder while the window waited for the control', async () => {
    const { nfc, feed, load, win, printer, push, writes, assignments } = await setup();
    nfc.place(tag(PETG_TAG));
    printer.busy = true;
    push(3);
    expect(win().status).toBe('writing');

    // A start went first and feeds from this very slot: it will not become ready, and must not be written.
    feed.report(withSlots(slot(0, 3, { state: 27, hall_out: true, in_use: true })));
    printer.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'write_failed' } });
    expect(win().failure?.message.en).toContain('feeding filament from this slot');
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
    expect(load.inFlux()).toBe(false);
  });

  it('goes back to reading when the slot is read again meanwhile, and to waiting when it is pulled out', async () => {
    const reread = await setup();
    reread.nfc.place(tag(PETG_TAG));
    reread.printer.busy = true;
    reread.push(3);
    reread.feed.report(withSlots(slot(0, 3, { state: 5, reading: true })));
    reread.printer.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await reread.load.idle();
    expect(reread.win().status).toBe('reading');
    reread.feed.report(withSlots(slot(0, 3)));
    await reread.load.idle();
    expect(reread.win().status).toBe('assigned');

    const pulled = await setup();
    pulled.nfc.place(tag(PETG_TAG));
    pulled.printer.busy = true;
    pulled.push(3);
    pulled.feed.report(BASE);
    pulled.printer.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await pulled.load.idle();
    expect(pulled.win()).toMatchObject({ status: 'waiting', slot: null });
    expect(pulled.kinds()).toEqual(['opened', 'slot_detected', 'writing', 'slot_lost']);
    expect(pulled.writes).toEqual([]);
  });

  it('counts as busy for the queue runner while a window has its slot', async () => {
    const { nfc, load, push, printer, feed } = await setup();
    const control: PrinterControlService = {
      ...createReadOnlyPrinterControl(silentLogger),
      busy: () => printer.busy,
    };
    const held = controlHeldByLoadWindow(control, load);
    expect(held.busy()).toBe(false);

    nfc.place(tag(PETG_TAG));
    // Waiting for an insertion holds nothing up.
    expect(held.busy()).toBe(false);
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    expect(held.busy()).toBe(true);
    push(3);
    await load.idle();
    expect(held.busy()).toBe(false);
    printer.busy = true;
    expect(held.busy()).toBe(true);
  });
});

describe('a filament change of the AMS', () => {
  // `ams_status` high byte 1 (258–263 in the recordings `print-ams`, `filament-change`, `print-external`) is a
  // load, an unload or a purge: the AMS moves and the control refuses every write. The window's own time stands
  // still meanwhile and nothing is written until the AMS has been at rest for 3 s. The printer reports every second.
  type Feed = { again(): void; change(on: boolean): void };
  /** The printer reports for `seconds`, once a second. */
  const tick = async (feed: Feed, seconds: number) => {
    for (let second = 0; second < seconds; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      feed.again();
    }
  };
  /** The change is over: the report says so, and the AMS stays at rest for the 3 s. */
  const endChange = async (feed: Feed) => {
    feed.change(false);
    await tick(feed, LOAD_CHANGE_REST_MS / 1_000);
  };

  it('is waited for by a spool pushed in during it: no failure, no write, then the slot is set up as usual', async () => {
    const { nfc, feed, load, win, push, writes, kinds } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.change(true);

    push(3);
    expect(win().status).toBe('reading');
    // Far past the 75 s hold and the 60 s of waiting: the change takes 3 min.
    await tick(feed, 180);
    expect(win()).toMatchObject({ status: 'reading', slot: { ams_id: 0, tray_id: 3 } });
    expect(writes).toEqual([]);
    expect(load.inFlux()).toBe(true);

    // The AMS has not been at rest for 3 s yet.
    feed.change(false);
    await tick(feed, 2);
    expect(win().status).toBe('reading');
    expect(writes).toEqual([]);

    await tick(feed, 1);
    expect(win().status).toBe('writing');
    await load.idle();

    expect(writes).toHaveLength(1);
    expect(win()).toMatchObject({ status: 'assigned', source: 'scan' });
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
  });

  it('that begins while the window waits stops its 60 s: what was left is left after the change', async () => {
    const { nfc, feed, win, push, writes, load } = await setup();
    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(50_000);
    expect(win().expires_in_seconds).toBe(10);

    feed.change(true);
    await tick(feed, 180);
    expect(win()).toMatchObject({ status: 'waiting', expires_in_seconds: 10 });

    await endChange(feed);
    expect(win()).toMatchObject({ status: 'waiting', expires_in_seconds: 10 });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(win().status).toBe('waiting');

    push(3);
    await load.idle();
    expect(win().status).toBe('assigned');
    expect(writes).toHaveLength(1);
  });

  it('that begins while the window waits still lets it expire once the AMS is at rest and nobody pushes a spool in', async () => {
    const { nfc, feed, win, writes } = await setup();
    nfc.place(tag(PETG_TAG));
    await vi.advanceTimersByTimeAsync(50_000);
    feed.change(true);
    await tick(feed, 120);
    await endChange(feed);

    await vi.advanceTimersByTimeAsync(9_000);
    expect(win().status).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(win().status).toBe('expired');
    expect(writes).toEqual([]);
  });

  it('is under way when the tag is scanned: the 60 s begin when it is over', async () => {
    const { nfc, feed, win } = await setup();
    feed.change(true);
    nfc.place(tag(PETG_TAG));
    await tick(feed, 90);
    expect(win()).toMatchObject({ status: 'waiting', expires_in_seconds: 60 });

    await endChange(feed);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(win()).toMatchObject({ status: 'waiting', expires_in_seconds: 30 });
  });

  it('that begins during the read gives the hold limit back as it stood: what was left of the 75 s is left', async () => {
    const { nfc, feed, load, win, writes } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    await vi.advanceTimersByTimeAsync(40_000);

    feed.change(true);
    await tick(feed, 100);
    expect(win().status).toBe('reading');
    await endChange(feed);
    // 35 s of the 75 s are left: the read that never ends fails when they are up, not before.
    await vi.advanceTimersByTimeAsync(34_000);
    expect(win().status).toBe('reading');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'read_timeout' } });
    expect(writes).toEqual([]);
    expect(load.inFlux()).toBe(false);
  });

  it('that begins during the read ends with the read that finishes after it: written once, after the rest', async () => {
    const { nfc, feed, win, writes, load } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    await vi.advanceTimersByTimeAsync(10_000);
    feed.change(true);
    await tick(feed, 90);
    feed.report(withSlots(slot(0, 3)));
    expect(writes).toEqual([]);

    await endChange(feed);
    await load.idle();

    expect(writes).toHaveLength(1);
    expect(win().status).toBe('assigned');
  });

  it('that stops for a second between two changes does not count as over: nothing is written in the gap', async () => {
    // `ams_status` 0 for one report between an unload and the load after it (recording `print-ams`, 22:43:28).
    const { nfc, feed, win, push, writes, load } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.change(true);
    push(3);

    feed.change(false);
    await tick(feed, 1);
    expect(writes).toEqual([]);
    feed.change(true);
    await tick(feed, 30);
    expect(win().status).toBe('reading');
    expect(writes).toEqual([]);

    await endChange(feed);
    await load.idle();
    expect(writes).toHaveLength(1);
    expect(win().status).toBe('assigned');
  });

  it('that begins while the window waits for the control is waited for with the control: no write meanwhile', async () => {
    const { nfc, feed, win, push, printer, writes, load } = await setup();
    nfc.place(tag(PETG_TAG));
    printer.busy = true;
    push(3);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(win().status).toBe('writing');
    feed.change(true);
    await tick(feed, 200);
    expect(win().status).toBe('writing');

    printer.busy = false;
    await tick(feed, 5);
    expect(writes).toEqual([]);
    await endChange(feed);
    await tick(feed, 1);
    await load.idle();

    expect(writes).toHaveLength(1);
    expect(win().status).toBe('assigned');
  });

  it('that the control refused a write for in the same moment is waited for like a busy control', async () => {
    const { nfc, feed, win, push, printer, writes, load } = await setup();
    nfc.place(tag(PETG_TAG));
    // The change begins after the window looked and before the control did.
    printer.write = () => {
      feed.change(true);
      printer.write = () => Promise.resolve(written);
      return Promise.reject(conflict((m) => m.control.filamentChanging));
    };

    push(3);
    await tick(feed, 1);
    expect(win().status).toBe('writing');
    expect(writes).toHaveLength(1);

    await tick(feed, 120);
    expect(writes).toHaveLength(1);
    await endChange(feed);
    await tick(feed, 1);
    await load.idle();

    expect(writes).toHaveLength(2);
    expect(win().status).toBe('assigned');
  });

  it('that never ends ends a waiting window as expired after 10 min', async () => {
    const { nfc, feed, win, writes, load } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.change(true);

    await vi.advanceTimersByTimeAsync(LOAD_CHANGE_WAIT_MAX_MS - 1_000);
    expect(win().status).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(win().status).toBe('expired');
    expect(writes).toEqual([]);
    expect(load.inFlux()).toBe(false);
  });

  it('that never ends fails a reading window after 10 min with filament_change, nothing written', async () => {
    const { nfc, feed, win, push, writes, load, assignments } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.change(true);
    push(3);

    await vi.advanceTimersByTimeAsync(LOAD_CHANGE_WAIT_MAX_MS - 1_000);
    expect(win().status).toBe('reading');
    expect(load.inFlux()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'filament_change' } });
    expect(win().failure?.message.en).toContain('filament change');
    expect(win().failure?.message.de).toContain('Filamentwechsel');
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
    expect(load.inFlux()).toBe(false);
  });

  it('that never ends fails a window that is set up as well, cleanly and with nothing written', async () => {
    const { nfc, feed, win, push, printer, writes, load } = await setup();
    nfc.place(tag(PETG_TAG));
    printer.busy = true;
    push(3);
    expect(win().status).toBe('writing');
    feed.change(true);

    await tick(feed, LOAD_CHANGE_WAIT_MAX_MS / 1_000 + 2);
    await load.idle();

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'filament_change' } });
    expect(writes).toEqual([]);
    expect(load.inFlux()).toBe(false);
  });

  it('that goes silent with the printer ends the window with what is true: out of sight', async () => {
    const { nfc, feed, win, push, writes } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.change(true);
    push(3);
    feed.report(withSlots(), false);

    await vi.advanceTimersByTimeAsync(LOAD_CHANGE_WAIT_MAX_MS);

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'printer_unreachable' } });
    expect(writes).toEqual([]);
  });

  it('counts all the changes of a window together against the 10 min', async () => {
    const { nfc, feed, win } = await setup();
    nfc.place(tag(PETG_TAG));
    // Two changes of 4 min with a rest between them: 8 min, the window still waits with its whole 60 s.
    for (let round = 0; round < 2; round++) {
      feed.change(true);
      await tick(feed, 240);
      await endChange(feed);
    }
    expect(win()).toMatchObject({ status: 'waiting', expires_in_seconds: 60 });

    // A third one runs into what is left of the 10 min.
    feed.change(true);
    await tick(feed, 100);
    expect(win().status).toBe('waiting');
    await tick(feed, 30);
    expect(win().status).toBe('expired');
  });

  it('keeps the slot chosen by hand waiting too: a spool that stands ready is not set up during it', async () => {
    const { nfc, feed, load, win, writes } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.change(true);

    load.chooseSlot({ ams_id: 0, tray_id: 0 });
    await tick(feed, 60);
    expect(win()).toMatchObject({ status: 'reading', detection: 'manual' });
    expect(writes).toEqual([]);

    await endChange(feed);
    // A slot not seen filling is set up after it has stood ready for 3 s.
    await tick(feed, 4);
    await load.idle();
    expect(writes).toHaveLength(1);
    expect(win().status).toBe('assigned');
  });

  it('is no reason to wait when the source does not tell: a window of a source without the flag behaves as before', async () => {
    const { nfc, load, win, push, writes } = await setup();
    nfc.place(tag(PETG_TAG));

    push(3);
    await load.idle();

    expect(writes).toHaveLength(1);
    expect(win().status).toBe('assigned');
  });

  it('a cancelled window drops its wait: nothing of it is left to end it later', async () => {
    const { nfc, feed, load, win } = await setup();
    nfc.place(tag(PETG_TAG));
    feed.change(true);
    load.cancel();
    expect(win().status).toBe('cancelled');

    await vi.advanceTimersByTimeAsync(LOAD_CHANGE_WAIT_MAX_MS + 1_000);

    expect(win().status).toBe('cancelled');
  });
});

describe('a write that fails', () => {
  it('ends the window with the refusal of the slot assignment, in both languages, and assigns nothing', async () => {
    const { nfc, load, win, push, printer, assignments } = await setup();
    printer.write = () => Promise.reject(gatewayTimeout((m) => m.slots.timeoutWrite));
    nfc.place(tag(PETG_TAG));

    push(3);
    await load.idle();

    expect(win()).toMatchObject({
      status: 'failed',
      failure: {
        code: 'write_failed',
        error_code: 'timeout',
        message: {
          en: 'The printer did not confirm the new values of the slot in time.',
          de: 'Der Drucker hat die neuen Werte des Fachs nicht rechtzeitig bestätigt.',
        },
      },
    });
    expect(assignments()).toEqual([]);
  });

  it('names a spool that lacks a value', async () => {
    const { nfc, load, win, push, fake, spools, writes } = await setup();
    fake.controls.edit(PETG, { attributes: { material: 'PETG', nfc_uid: PETG_TAG } });
    await spools.refresh();
    nfc.place(tag(PETG_TAG));

    push(3);
    await load.idle();

    expect(win().failure).toMatchObject({ code: 'write_failed', error_code: 'conflict' });
    expect(win().failure?.message.en).toContain('has no colour');
    expect(writes).toEqual([]);
  });

  it('ends as an internal failure when the slot assignment throws something else', async () => {
    const { log, lines } = capturingLogger();
    const { nfc, load, win, push, printer } = await setup({ log });
    printer.write = () => Promise.reject(new Error('boom'));
    nfc.place(tag(PETG_TAG));

    push(3);
    await load.idle();

    expect(win().failure).toMatchObject({ code: 'internal', error_code: null });
    expect(lines.some((line) => line.level === 'error')).toBe(true);
  });
});

describe('an original Bambu spool known by its tag', () => {
  it('is assigned by the spool ID the AMS reads, never written', async () => {
    const { nfc, load, win, push, writes, assignments, kinds } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(bambuTag());
    expect(win()).toMatchObject({ mode: 'load', spool: { id: WHITE } });

    push(3, whiteSlot(3));
    await load.idle();

    expect(writes).toEqual([]);
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    // The slot assignment recognised it with the report that showed its spool ID; the window ends once the AMS
    // is done with the spool.
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
    expect(win()).toMatchObject({
      status: 'assigned',
      slot: { ams_id: 0, tray_id: 3 },
      detection: 'automatic',
      source: 'bambu',
      k_profile: null,
      tray_uuid: WHITE_UUID,
      tag_verified: true,
      teach: null,
    });
  });

  it('is assigned by the window itself when the slot assignment did not recognise it first', async () => {
    const { nfc, load, win, push, writes, assignments, kinds } = await setup({
      whiteTag: BAMBU_TAG,
      watcher: false,
    });
    nfc.place(bambuTag());

    push(3, whiteSlot(3));
    await load.idle();

    expect(writes).toEqual([]);
    expect(win()).toMatchObject({ status: 'assigned', source: 'bambu', tray_uuid: WHITE_UUID, teach: null });
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
  });

  it('fails where the AMS read another Bambu spool or none', async () => {
    const other = await setup({ whiteTag: BAMBU_TAG });
    other.nfc.place(bambuTag());
    other.push(3, slot(0, 3, { bambu: true, tray_uuid: OTHER_UUID, remain: 90 }));
    await other.load.idle();
    expect(other.win().failure?.code).toBe('bambu_mismatch');
    expect(other.assignments()).toEqual([]);

    const none = await setup({ whiteTag: BAMBU_TAG });
    none.nfc.place(bambuTag());
    none.push(3);
    await none.load.idle();
    expect(none.win().failure?.code).toBe('bambu_not_recognised');
    expect(none.writes).toEqual([]);
  });

  it('goes onto the external holder by hand, where it is written', async () => {
    const { nfc, load, win, writes } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(bambuTag());

    load.chooseSlot({ ams_id: 255, tray_id: 254 });
    await load.idle();

    expect(writes).toMatchObject([{ amsId: 255, trayId: 254, setting: { tray_type: 'PLA' } }]);
    expect(win()).toMatchObject({ status: 'assigned', source: 'scan' });
  });
});

describe('an unknown tag of an original Bambu spool', () => {
  it('asks for the spool to be pushed in and learns the tag from what the AMS reads', async () => {
    const { nfc, load, win, push, writes, assignments, kinds, fake, spools } = await setup();
    nfc.place(bambuTag());
    expect(win()).toMatchObject({ mode: 'learn', status: 'waiting', uid: BAMBU_TAG, spool: null });

    push(3, whiteSlot(3));
    await load.settled();

    expect(writes).toEqual([]);
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned', 'taught']);
    expect(win()).toMatchObject({
      status: 'assigned',
      source: 'bambu',
      tray_uuid: WHITE_UUID,
      spool: { id: WHITE, nfc_uid: BAMBU_TAG },
      teach: { status: 'linked', verified: true, message: null },
    });
    // In the app and in the copy: the next scan of this tag shows the spool.
    expect(fake.controls.items().find((item) => item.id === WHITE)?.attributes.nfc_uid).toBe(BAMBU_TAG);
    expect(spools.findByNfcUid(BAMBU_TAG)?.id).toBe(WHITE);
    nfc.place(bambuTag());
    expect(win()).toMatchObject({ id: 2, mode: 'load', spool: { id: WHITE } });
  });

  it('stores only the tag the AMS itself read: the spool’s other side is assigned, but not learned', async () => {
    // The side facing the AMS's reader: its UID is what the slot reports.
    const facing = await setup();
    facing.nfc.place(bambuTag());
    facing.push(3, whiteSlot(3));
    await facing.load.settled();
    expect(facing.win()).toMatchObject({ tag_verified: true, teach: { status: 'linked', verified: true } });
    expect(facing.spools.findByNfcUid(BAMBU_TAG)?.id).toBe(WHITE);

    // The other side of the same spool: another UID than the AMS read.
    const other = await setup();
    other.nfc.place(bambuTag('0A0B0C0D'));
    other.push(3, whiteSlot(3));
    await other.load.settled();

    expect(other.assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(other.kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
    expect(other.win()).toMatchObject({
      status: 'assigned',
      source: 'bambu',
      spool: { id: WHITE, nfc_uid: null },
      tag_verified: false,
      teach: { status: 'not_verified', verified: false },
      failure: null,
    });
    expect(other.win().teach?.message?.en).toContain('The AMS read another tag than the scanned one');
    expect(other.win().teach?.message?.en).toContain('the scanned tag was not stored');
    expect(other.win().teach?.message?.de).toContain('den zweiten Tag dieser Spule oder eine andere Spule');
    // Nothing reached the app.
    expect(other.fake.controls.items().find((item) => item.id === WHITE)?.attributes.nfc_uid).toBeUndefined();
    expect(other.spools.findByNfcUid('0A0B0C0D')).toBeNull();
  });

  it('never puts the tag of one Bambu spool onto another one that was pushed in instead', async () => {
    // Two original Bambu spools at hand: the White one is scanned, the Blue one pushed in first.
    const { nfc, load, win, push, fake, spools, assignments } = await setup({ secondBambu: true });
    nfc.place(bambuTag());
    expect(win()).toMatchObject({ mode: 'learn', uid: BAMBU_TAG });

    push(3, slot(0, 3, { bambu: true, tray_uuid: OTHER_UUID, tag_uid: '5566778800000100', remain: 90 }));
    await load.settled();

    // The Blue spool sits in the slot and is assigned by what the AMS read – without the White spool's tag.
    expect(assignments()).toEqual([[0, 3, BLUE, 'bambu']]);
    expect(win()).toMatchObject({
      status: 'assigned',
      spool: { id: BLUE, nfc_uid: null },
      tag_verified: false,
      teach: { status: 'not_verified', verified: false },
    });
    for (const id of [WHITE, BLUE]) {
      expect(fake.controls.items().find((item) => item.id === id)?.attributes.nfc_uid).toBeUndefined();
    }
    expect(spools.findByNfcUid(BAMBU_TAG)).toBeNull();
    // The tag is still unknown: scanned again and the right spool pushed in, it is learned.
    nfc.place(bambuTag());
    expect(win()).toMatchObject({ id: 2, mode: 'learn' });
  });

  it('keeps the tag the spool already has in the app', async () => {
    const { nfc, load, win, push, fake, assignments } = await setup({ whiteTag: '0A0B0C0D' });
    nfc.place(bambuTag());

    push(3, whiteSlot(3));
    await load.settled();

    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(win()).toMatchObject({ status: 'assigned', teach: { status: 'already_linked', verified: true } });
    expect(win().teach?.message?.en).toContain('“PLA Basic White” already has another tag');
    expect(win().teach?.message?.de).toContain('hat in der App schon einen anderen Tag');
    expect(fake.controls.items().find((item) => item.id === WHITE)?.attributes.nfc_uid).toBe('0A0B0C0D');
  });

  it('assigns the spool without the app and says that the tag was not stored', async () => {
    const { nfc, load, win, push, fake, assignments, spools } = await setup();
    fake.controls.setFailure('network');
    nfc.place(bambuTag());

    push(3, whiteSlot(3));
    // The client of the fake does not wait; the real one gives up after its tries.
    await load.settled();

    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(win()).toMatchObject({ status: 'assigned', source: 'bambu', teach: { status: 'failed' } });
    expect(win().teach?.message?.en).toContain('The bridge cannot reach the app.');
    expect(win().teach?.message?.en).toContain('scan the spool and push it in again');
    expect(win().teach?.message?.de).toContain('Die Bridge erreicht die App nicht.');
    // Nothing is queued: the tag is unknown at the next scan, which asks for the insertion again.
    fake.controls.setFailure(null);
    expect(spools.findByNfcUid(BAMBU_TAG)).toBeNull();
    nfc.place(bambuTag());
    expect(win()).toMatchObject({ id: 2, mode: 'learn' });
  });

  it('assigns the spool with an app too old to take the tag, and says that the app needs an update', async () => {
    // The link goes through the app's key-only route for spool fields, which an app before v1.8.1 does not have.
    const { nfc, load, win, push, fake, assignments, spools } = await setup();
    fake.controls.setSpoolFieldsRoute(false);
    nfc.place(bambuTag());

    push(3, whiteSlot(3));
    await load.settled();

    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(win()).toMatchObject({ status: 'assigned', source: 'bambu', teach: { status: 'failed' } });
    expect(win().teach?.message?.en).toContain('The app is too old to link spools: it needs version 1.8.1');
    expect(win().teach?.message?.en).toContain('The spool is assigned all the same.');
    expect(win().teach?.message?.de).toContain('Die App ist zu alt, um Spulen zu verknüpfen');
    // Nothing reached the app, and the tag stays unknown.
    expect(fake.controls.items().find((item) => item.id === WHITE)?.attributes.nfc_uid).toBeUndefined();
    expect(spools.findByNfcUid(BAMBU_TAG)).toBeNull();
  });

  it('hands a Bambu spool the copy does not know to the panel, with its spool ID and the tag', async () => {
    const { nfc, load, win, push, assignments, kinds } = await setup();
    nfc.place(bambuTag());

    push(3, slot(0, 3, { bambu: true, tray_uuid: OTHER_UUID, tag_uid: `${BAMBU_TAG}00000100`, remain: 90 }));
    await load.idle();

    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'unknown_spool']);
    expect(win()).toMatchObject({
      status: 'unknown_spool',
      uid: BAMBU_TAG,
      slot: { ams_id: 0, tray_id: 3 },
      tray_uuid: OTHER_UUID,
      tag_verified: true,
      spool: null,
      teach: null,
      failure: null,
    });
    expect(assignments()).toEqual([]);
  });

  it('tells the panel when that unknown Bambu spool was read by another tag than the scanned one', async () => {
    const { nfc, load, win, push } = await setup();
    nfc.place(bambuTag());

    push(3, slot(0, 3, { bambu: true, tray_uuid: OTHER_UUID, tag_uid: '5566778800000100', remain: 90 }));
    await load.idle();

    // The panel must not store the scanned tag on the spool it creates: it may be another spool's.
    expect(win()).toMatchObject({ status: 'unknown_spool', uid: BAMBU_TAG, tag_verified: false });
  });

  it('fails where the AMS found no Bambu spool or did not read the slot', async () => {
    const third = await setup();
    third.nfc.place(bambuTag());
    third.push(3);
    await third.load.idle();
    expect(third.win().failure?.code).toBe('bambu_not_recognised');
    expect(third.writes).toEqual([]);

    const unreadSlot = await setup();
    unreadSlot.nfc.place(bambuTag());
    unreadSlot.feed.report(withSlots(whiteSlot(3)));
    await vi.advanceTimersByTimeAsync(3_000);
    unreadSlot.feed.report(withSlots(whiteSlot(3)));
    await unreadSlot.load.idle();
    expect(unreadSlot.win().failure?.code).toBe('not_read');
    expect(unreadSlot.assignments()).toEqual([]);
  });

  it('takes no slot chosen by hand, except one of its candidates', async () => {
    const { nfc, load, feed, win, assignments } = await setup();
    nfc.place(bambuTag());

    for (const [amsId, trayId] of [
      [0, 0],
      [255, 254],
    ] as const) {
      const error = await rejection(() => load.chooseSlot({ ams_id: amsId, tray_id: trayId }));
      expect(error.status).toBe(409);
      expect(error.message).toContain('Push the spool into an AMS slot');
    }

    feed.report(withSlots(slot(0, 1, { state: 1, ...unread }), slot(0, 3, { state: 1, ...unread })));
    feed.report(
      withSlots(
        slot(0, 1, { state: 5, reading: true, ...unread }),
        slot(0, 3, { state: 5, reading: true, ...unread }),
      ),
    );
    load.chooseSlot({ ams_id: 0, tray_id: 3 });
    feed.report(withSlots(slot(0, 1), whiteSlot(3)));
    await load.settled();

    expect(win()).toMatchObject({ status: 'assigned', detection: 'manual', teach: { status: 'linked' } });
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
  });
});

describe('storing a learned tag in the app', () => {
  it('happens after the window has ended: assigned at once, nothing held up while the app is slow', async () => {
    const { nfc, load, win, push, events, kinds, control, holdLinks, assignments, spools } = await setup();
    const appAnswers = holdLinks();
    nfc.place(bambuTag());

    push(3, whiteSlot(3));
    await load.idle();

    // The spool is assigned and the window over, while the link still waits for the app.
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
    expect(win()).toMatchObject({
      status: 'assigned',
      source: 'bambu',
      finished_at: START,
      spool: { id: WHITE, nfc_uid: null },
      teach: { status: 'pending', verified: true, message: null },
    });
    expect(events.at(-1)?.state.window?.teach?.status).toBe('pending');
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(load.inFlux()).toBe(false);
    expect(controlHeldByLoadWindow(control, load).busy()).toBe(false);
    // However long the app takes.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(win().teach?.status).toBe('pending');
    expect(load.inFlux()).toBe(false);

    appAnswers();
    await load.settled();

    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned', 'taught']);
    expect(events.at(-1)).toMatchObject({
      event: { kind: 'taught', window_id: 1, uid: BAMBU_TAG, reason: null },
      state: { window: { id: 1, status: 'assigned', teach: { status: 'linked', verified: true } } },
    });
    expect(win()).toMatchObject({
      status: 'assigned',
      finished_at: START,
      spool: { id: WHITE, nfc_uid: BAMBU_TAG },
      teach: { status: 'linked', verified: true, message: null },
    });
    expect(events.at(-1)?.state).toEqual(load.state());
    expect(spools.findByNfcUid(BAMBU_TAG)?.id).toBe(WHITE);
  });

  it('never undoes the assignment or fails the window when it fails late', async () => {
    const { nfc, load, win, push, kinds, fake, holdLinks, assignments, slotEvents } = await setup();
    const appAnswers = holdLinks();
    nfc.place(bambuTag());
    push(3, whiteSlot(3));
    await load.idle();
    slotEvents.length = 0;

    fake.controls.setFailure('timeout');
    appAnswers();
    await load.settled();

    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned', 'taught']);
    expect(win()).toMatchObject({ status: 'assigned', failure: null, teach: { status: 'failed' } });
    expect(win().teach?.message?.en).toContain('The app did not answer in time.');
    expect(win().teach?.message?.de).toContain('Die App hat nicht rechtzeitig geantwortet.');
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(slotEvents).toEqual([]);
  });

  it('finishes in the background after another scan and changes no window: only the log knows', async () => {
    const { log, lines } = capturingLogger();
    const { nfc, load, win, push, kinds, events, holdLinks, spools } = await setup({ log });
    const appAnswers = holdLinks();
    nfc.place(bambuTag());
    push(3, whiteSlot(3));
    await load.idle();
    expect(win()).toMatchObject({ id: 1, teach: { status: 'pending' } });

    // The next spool is scanned while the app still has not answered.
    nfc.place(tag(PETG_TAG));
    const second = structuredClone(win());
    expect(second).toMatchObject({
      id: 2,
      mode: 'load',
      status: 'waiting',
      spool: { id: PETG },
      teach: null,
    });
    appAnswers();
    await load.settled();

    // The tag is stored, but no window says so: the first one is gone, the second one is another spool's.
    expect(spools.findByNfcUid(BAMBU_TAG)?.id).toBe(WHITE);
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned', 'opened']);
    expect(win()).toEqual(second);
    expect(events.every((e) => e.event.kind !== 'taught')).toBe(true);
    expect(lines).toContainEqual(
      expect.objectContaining({
        msg: 'The link of a scanned tag ended after another scan took its window',
        id: 1,
        spool_id: WHITE,
        teach: 'linked',
      }),
    );
  });

  it('runs one link after the other, so two tags learned for the same spool do not cross', async () => {
    const { nfc, load, win, push, feed, fake, holdLinks } = await setup();
    const appAnswers = holdLinks();
    nfc.place(bambuTag());
    push(3, whiteSlot(3));
    await load.idle();

    // The spool is pulled out, scanned again with another tag the AMS then reads, all before the app has answered.
    feed.report(BASE);
    nfc.place(bambuTag('0A0B0C0D'));
    expect(win()).toMatchObject({ id: 2, mode: 'learn' });
    push(3, whiteSlot(3, '0A0B0C0D00000100'));
    await load.idle();
    expect(win()).toMatchObject({ id: 2, status: 'assigned', teach: { status: 'pending', verified: true } });

    appAnswers();
    await load.settled();

    // The first link stored its tag; the second one saw it and replaced nothing.
    expect(fake.controls.items().find((item) => item.id === WHITE)?.attributes.nfc_uid).toBe(BAMBU_TAG);
    expect(win()).toMatchObject({ id: 2, status: 'assigned', teach: { status: 'already_linked' } });
  });

  it('is not waited for at the stop, and its result is dropped then', async () => {
    const { nfc, load, win, push, kinds, holdLinks, assignments } = await setup();
    const appAnswers = holdLinks();
    nfc.place(bambuTag());
    push(3, whiteSlot(3));
    await load.idle();

    // Resolves at once, with the link still under way.
    await load.close();
    appAnswers();
    await load.settled();

    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
    expect(win().teach?.status).toBe('pending');
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
  });
});

describe('with the real NFC service on the mock reader', () => {
  const petgNtag = () => emulatedNtag({ uid: fromHex(PETG_TAG) });

  /** A start of the bridge: the load window listens, then the NFC service finds its reader and what lies on it. */
  async function bridge(lying: ReturnType<typeof emulatedNtag> | null, options: SetupOptions = {}) {
    const { hardware, controls } = createMockNfcHardware();
    if (lying) controls.placeTag(lying);
    // The fake timers move `Date`: it serves as the clock that never jumps.
    const reader = createNfcService({
      hardware,
      readerMatch: 'PICC',
      log: silentLogger,
      monotonicMs: () => Date.now(),
    });
    const rig = await setup({ ...options, reader });
    reader.start();
    stops.push(() => void reader.close());
    await reader.idle();
    return { ...rig, reader, mock: controls };
  }

  it('opens no window for a tag found at a start or at a reconnect of the reader, one for a tag placed', async () => {
    const { reader, mock, load, events, win, push, assignments } = await bridge(petgNtag());
    expect(reader.state().tag?.uid).toBe(PETG_TAG);
    expect(load.state().window).toBeNull();

    // Ten minutes later the reader drops off the USB bus and comes back, twice; the spool never moved.
    for (let i = 0; i < 2; i++) {
      await vi.advanceTimersByTimeAsync(600_000);
      mock.disconnectReader();
      mock.connectReader();
      await reader.idle();
      expect(reader.state().tag?.uid).toBe(PETG_TAG);
      expect(load.state().window).toBeNull();
    }
    expect(events.map((e) => [e.event.kind, e.event.uid, e.event.reason])).toEqual([
      ['no_window', PETG_TAG, 'already_on_reader'],
      ['no_window', PETG_TAG, 'already_on_reader'],
      ['no_window', PETG_TAG, 'already_on_reader'],
    ]);
    // Whatever is pushed in now gets nothing of the spool parked on the reader.
    push(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(assignments()).toEqual([]);

    // A person takes the spool off the reader and holds it there again after 15 s: that is a scan.
    mock.removeTag();
    await vi.advanceTimersByTimeAsync(15_000);
    mock.placeTag(petgNtag());
    await reader.idle();
    expect(win()).toMatchObject({ id: 1, mode: 'load', status: 'waiting', spool: { id: PETG } });
  });

  it('opens no window when the reader loses a parked tag for a moment, in each of the three ways seen', async () => {
    const { reader, mock, load, events, push, assignments } = await bridge(petgNtag());

    // Ten minutes after the start the reader reports the card off and, 200 ms later, on again.
    await vi.advanceTimersByTimeAsync(600_000);
    mock.removeTag();
    await vi.advanceTimersByTimeAsync(200);
    mock.placeTag(petgNtag());
    await reader.idle();
    // Later it reports the card it holds once more, without a removal that anyone could see.
    await vi.advanceTimersByTimeAsync(600_000);
    mock.placeTag(petgNtag());
    await reader.idle();

    expect(load.state().window).toBeNull();
    expect(events.map((e) => [e.event.kind, e.event.uid, e.event.reason])).toEqual([
      ['no_window', PETG_TAG, 'already_on_reader'],
      ['no_window', PETG_TAG, 'back_on_reader'],
      ['no_window', PETG_TAG, 'back_on_reader'],
    ]);
    push(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(assignments()).toEqual([]);

    // A card that answered nothing at the start and is found readable later.
    const silent = petgNtag();
    silent.remove();
    const later = await bridge(silent);
    expect(later.reader.state().tag).toMatchObject({ kind: 'unreadable', uid: null });
    await vi.advanceTimersByTimeAsync(600_000);
    later.mock.placeTag(petgNtag());
    await later.reader.idle();

    expect(later.reader.state().tag?.uid).toBe(PETG_TAG);
    expect(later.load.state().window).toBeNull();
    expect(later.events.map((e) => [e.event.kind, e.event.uid, e.event.reason])).toEqual([
      ['no_window', null, 'already_on_reader'],
      ['no_window', PETG_TAG, 'back_on_reader'],
    ]);
  });

  it('ends the window of a scanned spool when it is taken away and the reader finds a tag under it', async () => {
    // The White Bambu spool's tag lies parked on the reader since the start: no window.
    const parked = () => emulatedMifareClassic({ uid: fromHex(BAMBU_TAG) });
    const { reader, mock, load, win, kinds, events, push, writes, assignments } = await bridge(parked(), {
      whiteTag: BAMBU_TAG,
    });
    expect(load.state().window).toBeNull();

    // Ten minutes later a person holds the PETG spool on the reader, on top of it: that is a scan.
    await vi.advanceTimersByTimeAsync(600_000);
    mock.placeTag(petgNtag());
    await reader.idle();
    expect(win()).toMatchObject({ id: 1, mode: 'load', status: 'waiting', spool: { id: PETG } });

    // Twenty seconds later the PETG spool is taken away, and the reader finds the parked tag again. It cannot tell
    // that from a person who picked the white spool up again: the window ends, and nothing opens for the white one.
    await vi.advanceTimersByTimeAsync(20_000);
    mock.removeTag();
    await vi.advanceTimersByTimeAsync(300);
    mock.placeTag(parked());
    await reader.idle();

    expect(reader.state().tag?.uid).toBe(BAMBU_TAG);
    expect(kinds()).toEqual(['no_window', 'opened', 'cancelled', 'no_window']);
    expect(win()).toMatchObject({ id: 1, status: 'cancelled', uid: PETG_TAG, cancel_reason: 'other_tag' });
    expect(events.at(-1)?.event).toMatchObject({
      kind: 'no_window',
      uid: BAMBU_TAG,
      reason: 'back_on_reader',
    });

    // Pushed into slot 3, the spool gets nothing: neither the parked spool's values nor an assignment.
    push(3);
    await vi.advanceTimersByTimeAsync(10_000);
    await load.idle();
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
    expect(win()).toMatchObject({ id: 1, status: 'cancelled', slot: null });
  });

  it('keeps the window when the reader loses the scanned tag and cannot connect to it again', async () => {
    const silent = () => {
      const card = petgNtag();
      card.remove();
      return card;
    };
    const { reader, mock, load, win, kinds, events, push, writes, assignments } = await bridge(null);
    await vi.advanceTimersByTimeAsync(30_000);
    mock.placeTag(petgNtag());
    await reader.idle();
    await vi.advanceTimersByTimeAsync(5_000);

    // The reader reports the card off; half a second later the adapter reports one that answers no command, as
    // after two refused connects.
    mock.removeTag();
    await vi.advanceTimersByTimeAsync(500);
    mock.placeTag(silent());
    await reader.idle();

    expect(reader.state().tag).toMatchObject({ uid: null, kind: 'unreadable' });
    expect(kinds()).toEqual(['opened', 'no_window']);
    expect(events.at(-1)?.event).toMatchObject({ uid: null, reason: 'back_on_reader' });
    expect(win()).toMatchObject({ id: 1, status: 'waiting', uid: PETG_TAG, cancel_reason: null });

    // The person carries the spool to the AMS and pushes it in: its values.
    mock.removeTag();
    push(3);
    await load.idle();
    expect(win()).toMatchObject({ id: 1, status: 'assigned', spool: { id: PETG }, source: 'scan' });
    expect(writes.map((write) => write.setting.tray_type)).toEqual(['PETG']);
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
  });

  it('ends the window for a card not read later than 2 s after its tag left, or after another card left', async () => {
    const silent = () => {
      const card = petgNtag();
      card.remove();
      return card;
    };
    const late = await bridge(null);
    await vi.advanceTimersByTimeAsync(30_000);
    late.mock.placeTag(petgNtag());
    await late.reader.idle();
    late.mock.removeTag();
    await vi.advanceTimersByTimeAsync(2_000);
    late.mock.placeTag(silent());
    await late.reader.idle();
    expect(late.kinds()).toEqual(['opened', 'cancelled', 'no_window']);
    expect(late.win()).toMatchObject({ id: 1, status: 'cancelled', cancel_reason: 'other_tag' });
    late.mock.removeTag();
    late.push(3);
    await vi.advanceTimersByTimeAsync(10_000);
    await late.load.idle();
    expect(late.writes).toEqual([]);
    expect(late.assignments()).toEqual([]);

    // Taken for the own tag once; lifted and reported unread again, it is a card nobody can name.
    const twice = await bridge(null);
    await vi.advanceTimersByTimeAsync(30_000);
    twice.mock.placeTag(petgNtag());
    await twice.reader.idle();
    twice.mock.removeTag();
    await vi.advanceTimersByTimeAsync(500);
    twice.mock.placeTag(silent());
    await twice.reader.idle();
    expect(twice.win().status).toBe('waiting');
    twice.mock.removeTag();
    await vi.advanceTimersByTimeAsync(500);
    twice.mock.placeTag(silent());
    await twice.reader.idle();
    expect(twice.kinds()).toEqual(['opened', 'no_window', 'cancelled', 'no_window']);
    expect(twice.win()).toMatchObject({ id: 1, status: 'cancelled', cancel_reason: 'other_tag' });
  });

  it('writes nothing when a spool scanned before is picked up again within seconds: grey, PETG, grey', async () => {
    const greyNtag = () => emulatedNtag({ uid: fromHex(GREY_TAG) });
    const { reader, mock, load, slots, win, events, push, writes, assignments } = await bridge(null, {
      greyTag: GREY_TAG,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    /** The spool on the reader is taken away, and `ms` later another one is held to it. */
    const swap = async (ms: number, next: ReturnType<typeof emulatedNtag>) => {
      mock.removeTag();
      await vi.advanceTimersByTimeAsync(ms);
      mock.placeTag(next);
      await reader.idle();
    };

    // A person takes the grey PLA spool, then the PETG spool after all, each scanned with two seconds between.
    mock.placeTag(greyNtag());
    await reader.idle();
    expect(win()).toMatchObject({ id: 1, status: 'waiting', uid: GREY_TAG, spool: { id: GREY } });
    await swap(2_000, petgNtag());
    expect(win()).toMatchObject({ id: 2, status: 'waiting', uid: PETG_TAG, spool: { id: PETG } });

    // Then the grey one again. The reader has held its tag: it may as well have lain under the PETG spool all
    // along, so this is no scan – and the PETG spool's window is no longer sure of its spool.
    await swap(2_000, greyNtag());
    expect(
      events.slice(-2).map((e) => [e.event.kind, e.event.window_id, e.event.uid, e.event.reason]),
    ).toEqual([
      ['cancelled', 2, PETG_TAG, null],
      ['no_window', null, GREY_TAG, 'back_on_reader'],
    ]);
    expect(win()).toMatchObject({ id: 2, status: 'cancelled', cancel_reason: 'other_tag' });

    // The grey spool pushed into slot 3 gets nothing of the PETG spool: the slot stays as the AMS reports it.
    mock.removeTag();
    push(3);
    await vi.advanceTimersByTimeAsync(10_000);
    await load.idle();
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
    expect(slots.list().slots.find((s) => s.tray_id === 3)).toMatchObject({
      present: true,
      assignment: null,
      spool: null,
      reported: { tray_type: 'PLA', tray_info_idx: 'GFL99' },
    });

    // The reader was empty for 10 s meanwhile: the grey spool held to it now is a scan, and what is pushed in
    // next gets the grey spool's values.
    mock.placeTag(greyNtag());
    await reader.idle();
    expect(win()).toMatchObject({ id: 3, status: 'waiting', uid: GREY_TAG, spool: { id: GREY } });
    push(1, slot(0, 1), [slot(0, 3)]);
    await load.idle();
    expect(win()).toMatchObject({ id: 3, status: 'assigned', spool: { id: GREY }, source: 'scan' });
    expect(writes.map((write) => [write.trayId, write.setting.tray_type])).toEqual([[1, 'PLA']]);
    expect(assignments()).toEqual([[0, 1, GREY, 'scan']]);
  });

  it('holds for three spools: each one scanned for the first time replaces, any of them shown again ends', async () => {
    const greyNtag = () => emulatedNtag({ uid: fromHex(GREY_TAG) });
    const white = () => emulatedMifareClassic({ uid: fromHex(BAMBU_TAG) });
    const { reader, mock, load, win, kinds, events, push, writes, assignments } = await bridge(null, {
      greyTag: GREY_TAG,
      whiteTag: BAMBU_TAG,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const swap = async (ms: number, next: ReturnType<typeof emulatedNtag>) => {
      mock.removeTag();
      await vi.advanceTimersByTimeAsync(ms);
      mock.placeTag(next);
      await reader.idle();
    };

    mock.placeTag(greyNtag());
    await reader.idle();
    await swap(2_000, petgNtag());
    await swap(2_000, white());
    expect(kinds()).toEqual(['opened', 'cancelled', 'opened', 'cancelled', 'opened']);
    expect(win()).toMatchObject({ id: 3, status: 'waiting', uid: BAMBU_TAG, spool: { id: WHITE } });

    // The second spool once more: the white spool's window ends, and nothing opens.
    await swap(2_000, petgNtag());
    expect(win()).toMatchObject({ id: 3, status: 'cancelled', cancel_reason: 'other_tag' });
    // With no window open, the others shown again are only named.
    await swap(2_000, greyNtag());
    await swap(2_000, white());
    expect(events.slice(5).map((e) => [e.event.kind, e.event.uid, e.event.reason])).toEqual([
      ['cancelled', BAMBU_TAG, null],
      ['no_window', PETG_TAG, 'back_on_reader'],
      ['no_window', GREY_TAG, 'back_on_reader'],
      ['no_window', BAMBU_TAG, 'back_on_reader'],
    ]);

    push(3);
    await vi.advanceTimersByTimeAsync(10_000);
    await load.idle();
    expect(writes).toEqual([]);
    expect(assignments()).toEqual([]);
  });

  it('opens the window at once for a spool held to the reader again after a read that failed', async () => {
    const { reader, mock, win, kinds } = await bridge(null);
    await vi.advanceTimersByTimeAsync(600_000);
    const silent = petgNtag();
    silent.remove();
    mock.placeTag(silent);
    await reader.idle();
    expect(kinds()).toEqual(['no_window']);

    mock.removeTag();
    await vi.advanceTimersByTimeAsync(2_000);
    mock.placeTag(petgNtag());
    await reader.idle();

    expect(win()).toMatchObject({ id: 1, mode: 'load', status: 'waiting', spool: { id: PETG } });
  });

  it('keeps an open window, with the time it had, when the reader loses its own tag for a moment', async () => {
    const { reader, mock, load, win, kinds, push, writes, assignments } = await bridge(null);
    await vi.advanceTimersByTimeAsync(30_000);
    mock.placeTag(petgNtag());
    await reader.idle();
    await vi.advanceTimersByTimeAsync(40_000);

    // Off and on again 200 ms later, and once more reported without a removal anyone could see.
    mock.removeTag();
    await vi.advanceTimersByTimeAsync(200);
    mock.placeTag(petgNtag());
    await reader.idle();
    mock.placeTag(petgNtag());
    await reader.idle();

    expect(win()).toMatchObject({ id: 1, status: 'waiting', cancel_reason: null });
    expect(win().expires_in_seconds).toBe(20);
    expect(kinds()).toEqual(['opened', 'no_window', 'no_window']);

    // It is still the PETG spool's window: pushed in, the spool gets its values.
    push(3);
    await load.idle();
    expect(win()).toMatchObject({ id: 1, status: 'assigned', spool: { id: PETG }, source: 'scan' });
    expect(writes.map((write) => write.setting.tray_type)).toEqual(['PETG']);
    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
  });

  it('leaves an open window as it is when the reader reconnects with the tag still on it', async () => {
    const { reader, mock, win, kinds } = await bridge(null);
    await vi.advanceTimersByTimeAsync(30_000);
    mock.placeTag(petgNtag());
    await reader.idle();
    expect(win()).toMatchObject({ id: 1, status: 'waiting', expires_in_seconds: 60 });

    await vi.advanceTimersByTimeAsync(40_000);
    mock.disconnectReader();
    mock.connectReader();
    await reader.idle();

    // No second scan: the 60 s did not start anew.
    expect(win()).toMatchObject({ id: 1, status: 'waiting', expires_in_seconds: 20 });
    expect(kinds()).toEqual(['opened', 'no_window']);
  });

  it('opens the window of a tag found at the start when the panel asks for it', async () => {
    const { load, win } = await bridge(petgNtag());

    expect(load.rescan()).toMatchObject({ opened: true, reason: null });
    expect(win()).toMatchObject({ id: 1, mode: 'load', spool: { id: PETG } });
  });
});

describe('an original Bambu spool the AMS still measures', () => {
  const turning = slot(0, 3, {
    state: 27,
    hall_out: true,
    in_use: true,
    bambu: true,
    tray_uuid: WHITE_UUID,
    tag_uid: `${BAMBU_TAG}00000100`,
    remain: -1,
  });

  it('holds the queue runner until the AMS is done with it (recording slot-insert, 23:50:48–23:51:25)', async () => {
    // What the AMS reported when a Bambu spool was pulled out of slot 3 and pushed in again, with a spool ID and a
    // tag UID in place of the scrubbed ones.
    const time = (t: string) => t.slice(11, 19);
    const steps = replay('slot-insert').filter(
      (step) => time(step.t) >= '23:50:30' && time(step.t) <= '23:51:30',
    );
    const slotsOf = (step: (typeof steps)[number]): SlotDetail[] =>
      (step.state.status?.slots ?? []).map((s) => ({
        ...s,
        tray_uuid: s.tray_uuid === null ? null : WHITE_UUID,
        tag_uid: s.tag_uid === null ? null : `${BAMBU_TAG}00000100`,
      }));
    const [first, ...rest] = steps;
    if (!first) throw new Error('the recording has no reports in that minute');
    vi.setSystemTime(new Date(first.t));
    const { nfc, feed, load, control, assignments, kinds } = await setup({
      whiteTag: BAMBU_TAG,
      slots: slotsOf(first),
    });
    const runnerSees = controlHeldByLoadWindow(control, load);

    const seen: { t: string; status: string | null; held: boolean; assigned: boolean }[] = [];
    let scanned = false;
    for (const step of rest) {
      await vi.advanceTimersByTimeAsync(Math.max(0, Date.parse(step.t) - Date.now()));
      // Pulled out at 23:50:36, the spool is scanned at the reader and pushed in again at 23:50:48.
      if (!scanned && time(step.t) >= '23:50:40') {
        nfc.place(bambuTag());
        scanned = true;
      }
      feed.report(slotsOf(step));
      await load.idle();
      seen.push({
        t: time(step.t),
        status: load.state().window?.status ?? null,
        held: runnerSees.busy(),
        assigned: assignments().length > 0,
      });
    }

    const firstWhere = (check: (entry: (typeof seen)[number]) => boolean) => seen.find(check)?.t;
    expect(firstWhere((e) => e.held)).toBe('23:50:48');
    // The slot assignment knows the spool from the report that shows its spool ID …
    expect(firstWhere((e) => e.assigned && e.t > '23:50:48')).toBe('23:51:05');
    // … and the AMS goes on turning it: `state` 11 at 23:51:07 is not the end. Held until what is left is known.
    const during = seen.filter((e) => e.t >= '23:50:48' && e.t < '23:51:25');
    expect(during.length).toBeGreaterThan(20);
    expect(during.every((e) => e.held && e.status === 'reading')).toBe(true);
    expect(seen.find((e) => e.t === '23:51:08')).toMatchObject({
      held: true,
      status: 'reading',
      assigned: true,
    });
    expect(firstWhere((e) => e.t > '23:50:48' && !e.held)).toBe('23:51:25');
    expect(seen.at(-1)).toMatchObject({ status: 'assigned', held: false, assigned: true });
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing', 'assigned']);
  });

  it('lets go 45 s after the read when the AMS never says what is left, also without any further report', async () => {
    const { nfc, feed, load, win, control, assignments } = await setup({ whiteTag: BAMBU_TAG });
    const runnerSees = controlHeldByLoadWindow(control, load);
    nfc.place(bambuTag());
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    feed.report(withSlots(turning));

    await vi.advanceTimersByTimeAsync(44_999);
    expect(win().status).toBe('reading');
    expect(runnerSees.busy()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await load.idle();

    // The slot as last read: the spool the AMS named is assigned, whatever the AMS still does.
    expect(win()).toMatchObject({ status: 'assigned', source: 'bambu', tray_uuid: WHITE_UUID });
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(runnerSees.busy()).toBe(false);
  });

  it('lets go at the same moment when the reports go on and never show what is left', async () => {
    const { nfc, feed, load, win, control } = await setup({ whiteTag: BAMBU_TAG });
    const runnerSees = controlHeldByLoadWindow(control, load);
    nfc.place(bambuTag());
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    feed.report(withSlots(turning));

    for (let second = 1; second < 45; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      feed.report(
        withSlots(second % 2 === 0 ? turning : { ...turning, state: 11, hall_out: false, in_use: false }),
      );
      expect(runnerSees.busy(), `after ${second} s`).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    await load.idle();

    expect(win().status).toBe('assigned');
    expect(runnerSees.busy()).toBe(false);
  });

  it('holds no longer than its 75 s when the AMS goes back to reading the slot', async () => {
    const { nfc, feed, load, win, control } = await setup({ whiteTag: BAMBU_TAG });
    const reading = slot(0, 3, { state: 5, reading: true, ...unread });
    nfc.place(bambuTag());
    feed.report(withSlots(reading));
    await vi.advanceTimersByTimeAsync(20_000);
    feed.report(withSlots(turning));
    await vi.advanceTimersByTimeAsync(40_000);
    // The AMS reads the slot again: what is left of the 75 s counts, no time anew.
    feed.report(withSlots(reading));

    await vi.advanceTimersByTimeAsync(14_999);
    expect(win().status).toBe('reading');
    await vi.advanceTimersByTimeAsync(1);

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'read_timeout' } });
    expect(controlHeldByLoadWindow(control, load).busy()).toBe(false);
  });

  it('gives the AMS what is left of the 75 s when it measures late, then takes the slot as last read', async () => {
    const { nfc, feed, load, win, control, assignments } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(bambuTag());
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    // A read of 50 s leaves the AMS 25 s to measure, not its 45 s.
    await vi.advanceTimersByTimeAsync(50_000);
    feed.report(withSlots(turning));

    await vi.advanceTimersByTimeAsync(24_999);
    expect(win().status).toBe('reading');
    await vi.advanceTimersByTimeAsync(1);
    await load.idle();

    expect(win()).toMatchObject({ status: 'assigned', source: 'bambu' });
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(controlHeldByLoadWindow(control, load).busy()).toBe(false);
  });

  it('keeps its 75 s when the scanned Bambu spool turns up in another slot than the one first filled', async () => {
    const { nfc, feed, load, win, control, assignments } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(bambuTag());
    // Something is pushed into slot 1 first, and the window takes that slot.
    const other = slot(0, 1, { state: 5, reading: true, ...unread });
    feed.report(withSlots(slot(0, 1, { state: 1, ...unread })));
    feed.report(withSlots(other));
    expect(win()).toMatchObject({ status: 'reading', slot: { ams_id: 0, tray_id: 1 } });

    // 40 s later the AMS has read the scanned spool in slot 3: the window follows it there, with the time it has.
    await vi.advanceTimersByTimeAsync(40_000);
    feed.report(withSlots(other, slot(0, 3, { state: 5, reading: true, ...unread })));
    feed.report(withSlots(other, turning));
    expect(win()).toMatchObject({ status: 'reading', slot: { ams_id: 0, tray_id: 3 } });

    await vi.advanceTimersByTimeAsync(34_999);
    expect(win().status).toBe('reading');
    await vi.advanceTimersByTimeAsync(1);
    await load.idle();

    expect(win()).toMatchObject({ status: 'assigned', source: 'bambu' });
    expect(assignments()).toEqual([[0, 3, WHITE, 'bambu']]);
    expect(controlHeldByLoadWindow(control, load).busy()).toBe(false);
  });

  it('counts its limits on the monotonic clock: a wall clock set forward or back changes neither', async () => {
    let mono = 1_000_000;
    const { nfc, feed, load, win } = await setup({ monotonicMs: () => mono });
    /** Time passes on both clocks. */
    const pass = async (ms: number) => {
      mono += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };
    nfc.place(tag(PETG_TAG));
    // A push during a print: no read state, so the slot must stay ready for 3 s before it is taken as not read.
    feed.report(withSlots(slot(0, 3, { state: 3, ...unread })));
    feed.report(withSlots(slot(0, 3)));
    // NTP sets the wall clock an hour ahead: the 3 s have not passed.
    vi.setSystemTime(Date.now() + 3_600_000);
    await pass(1_000);
    feed.report(withSlots(slot(0, 3)));
    expect(win().status).toBe('reading');
    await pass(2_000);
    feed.report(withSlots(slot(0, 3)));
    await load.idle();
    expect(win().status).toBe('assigned');

    // And the hold limit: with the wall clock set an hour back, the read still ends after its 75 s.
    nfc.place(tag(PETG_TAG));
    feed.report(BASE);
    feed.report(withSlots(slot(0, 3, { state: 1, ...unread })));
    expect(win()).toMatchObject({ id: 2, status: 'reading' });
    vi.setSystemTime(Date.now() - 3_600_000);
    await pass(74_999);
    expect(win().status).toBe('reading');
    await pass(1);
    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'read_timeout' } });
  });

  it('shows the time a waiting window has left from the monotonic clock, as a time of the wall clock', async () => {
    let mono = 0;
    const { nfc, win } = await setup({ monotonicMs: () => mono });
    nfc.place(tag(PETG_TAG));
    mono += 20_000;
    await vi.advanceTimersByTimeAsync(20_000);
    // The wall clock jumps; the window still has its 40 s, and says when that is by the clock people see.
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));

    expect(win().expires_in_seconds).toBe(40);
    expect(win().expires_at).toBe('2027-01-01T00:00:40Z');
  });

  it('begins a hold of its own after the spool was pulled out and pushed in again', async () => {
    const { nfc, feed, win } = await setup();
    nfc.place(tag(PETG_TAG));
    const inserted = withSlots(slot(0, 3, { state: 1, ...unread }));
    feed.report(inserted);
    await vi.advanceTimersByTimeAsync(70_000);
    // Pulled out: the window waits again and holds nothing. Pushed in again: 75 s anew.
    feed.report(BASE);
    expect(win().status).toBe('waiting');
    feed.report(inserted);

    await vi.advanceTimersByTimeAsync(74_999);
    expect(win().status).toBe('reading');
    await vi.advanceTimersByTimeAsync(1);
    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'read_timeout' } });
  });

  it('ends as unreachable when the time is up and the printer has gone out of sight', async () => {
    const { nfc, feed, load, win, control } = await setup({ whiteTag: BAMBU_TAG });
    nfc.place(bambuTag());
    feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    feed.report(withSlots(turning));
    feed.report(withSlots(turning), false);

    await vi.advanceTimersByTimeAsync(45_000);
    await load.idle();

    expect(win()).toMatchObject({ status: 'failed', failure: { code: 'printer_unreachable' } });
    expect(controlHeldByLoadWindow(control, load).busy()).toBe(false);
  });
});

describe('a restart of the bridge during a window', () => {
  it('leaves no window and no assignment behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-spool-load-'));
    dirs.push(dir);
    const file = join(dir, 'bridge.sqlite');
    const first = await setup({ db: openDatabase(file) });
    first.nfc.place(tag(PETG_TAG));
    first.feed.report(withSlots(slot(0, 3, { state: 5, reading: true, ...unread })));
    expect(first.win().status).toBe('reading');
    first.load.stop();
    first.slots.stop();
    first.db.close();

    const second = await setup({ db: openDatabase(file), slots: withSlots(slot(0, 3)) });
    expect(second.load.state().window).toBeNull();
    expect(second.assignments()).toEqual([]);
    // The spool sits in slot 3 unassigned; scanned again, the slot is chosen by hand.
    second.nfc.place(tag(PETG_TAG));
    second.load.chooseSlot({ ams_id: 0, tray_id: 3 });
    await second.load.idle();
    expect(second.assignments()).toEqual([[0, 3, PETG, 'scan']]);
    second.db.close();
  });
});

describe('stopping', () => {
  it('drops an open window without a word and listens no more', async () => {
    const { nfc, load, feed, kinds, push, writes } = await setup();
    nfc.place(tag(PETG_TAG));

    load.stop();
    push(3);
    await vi.advanceTimersByTimeAsync(120_000);
    nfc.place(tag(PETG_TAG));

    expect(kinds()).toEqual(['opened']);
    expect(writes).toEqual([]);
    expect(nfc.listeners.size).toBe(0);
    // The slot assignment still listens; the window does not.
    expect(feed.listeners.size).toBe(1);
  });

  it('ends the wait for a busy control', async () => {
    const { nfc, load, push, printer, writes, win } = await setup();
    nfc.place(tag(PETG_TAG));
    printer.busy = true;
    push(3);
    expect(win().status).toBe('writing');

    load.stop();
    printer.busy = false;
    await load.idle();
    expect(writes).toEqual([]);
  });

  it('waits at the close for a slot that is being written, so that its assignment is kept', async () => {
    const { nfc, load, push, printer, assignments, kinds } = await setup();
    let release: (result: SlotWriteResult) => void = () => undefined;
    printer.write = () => new Promise((resolve) => (release = resolve));
    nfc.place(tag(PETG_TAG));
    push(3);

    const closed = load.close();
    release(written);
    await closed;

    expect(assignments()).toEqual([[0, 3, PETG, 'scan']]);
    // Stopped: no more events.
    expect(kinds()).toEqual(['opened', 'slot_detected', 'writing']);
  });

  it('gives up waiting at the close after a moment', async () => {
    const { nfc, load, push, printer, assignments } = await setup();
    printer.write = () => new Promise(() => undefined);
    nfc.place(tag(PETG_TAG));
    push(3);

    const closed = load.close();
    await vi.advanceTimersByTimeAsync(3_000);
    await closed;
    expect(assignments()).toEqual([]);
  });
});

describe('a bridge without the load window', () => {
  it('says so in its state', () => {
    expect(SpoolLoadStateSchema.parse(offSpoolLoadState())).toEqual({
      enabled: false,
      window_seconds: 60,
      window: null,
    });
  });
});
