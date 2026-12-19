// The slot source over the state store: when the slot list counts as fresh. After a (re)connect only once the
// reports of the new connection have carried the slot values themselves – shown with made-up partial reports, with
// the replay of a recording (which loses and makes its connection at the end of every round), and with the slot
// assignment's watcher on top, which must not act on the slot list of before an outage.

import { afterEach, describe, expect, it } from 'vitest';
import { createFakeApp, FAKE_APP_SPOOLS } from '../../src/adapters/app/fake.ts';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { createPrinterReplay, LOOP_PAUSE_MS } from '../../src/adapters/printer/replay.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import {
  createReadOnlyPrinterControl,
  REPORT_STALE_MS,
  type WriteSlotInput,
} from '../../src/services/printer/control.ts';
import type { JsonObject } from '../../src/services/printer/report.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import { createSlotService } from '../../src/services/slots/service.ts';
import { slotSourceFromStore, type SlotObservation } from '../../src/services/slots/source.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { SlotListSchema, type SlotEvent } from '../../src/shared/slots.ts';
import { as, testApp } from '../helpers.ts';
import { readRecording, recordingFile } from '../printer/recordings.ts';

const ZEROS_UUID = '00000000000000000000000000000000';
/** The spool ID of an original Bambu spool no spool of the fake app has at first. */
const BAMBU_UUID = 'F0E1D2C3B4A5968778695A4B3C2D1E0F';
/** The fake app's PLA Matte Grey. */
const GREY = 3;

type Tray = JsonObject;
const thirdParty = (id: number): Tray => ({
  id: String(id),
  state: 11,
  tray_type: 'PLA',
  tray_info_idx: 'GFL99',
  tray_color: '161616FF',
  nozzle_temp_min: '190',
  nozzle_temp_max: '230',
  tray_uuid: ZEROS_UUID,
  tag_uid: '0000000000000000',
  cali_idx: -1,
  remain: -1,
});
const bambu = (id: number): Tray => ({
  ...thirdParty(id),
  tray_color: '7C7C7CFF',
  tray_uuid: BAMBU_UUID,
  tag_uid: '1122334455667788',
  remain: 80,
});
const empty = (id: number): Tray => ({ id: String(id), state: 10 });

/** A full status report: the trays of AMS 0 with their presence bits, the feed, the external holder. */
const full = (trays: Tray[]): JsonObject => ({
  command: 'push_status',
  gcode_state: 'IDLE',
  device: { extruder: { info: [{ snow: 0xffff }] } },
  ams: {
    tray_exist_bits: trays
      .reduce((bits, tray, index) => bits | (tray.state === 10 ? 0 : 1 << index), 0)
      .toString(16),
    tray_reading_bits: '0',
    tray_hall_out_bits: '0',
    tray_now: '255',
    ams: [{ id: '0', tray: trays }],
  },
  vir_slot: [{ id: '255', tray_type: 'PLA', tray_info_idx: 'GFL99', tray_color: 'FFFFFFFF', cali_idx: -1 }],
});
/** A partial report: something changed, nothing of the AMS. */
const temperatureOnly: JsonObject = { command: 'push_status', nozzle_temper: 31 };

const START = Date.parse('2026-12-18T10:00:00Z');

/** The store with a clock of the test's, its slot source, and everything the source's listeners heard. */
function rig() {
  const store = createPrinterStateStore({ kind: 'printer', startedAt: new Date(START).toISOString() });
  let nowMs = START;
  const source = slotSourceFromStore(store, () => nowMs);
  const heard: SlotObservation[] = [];
  const at = () => new Date(nowMs).toISOString();
  return {
    store,
    source,
    heard,
    listen: () => source.subscribe((observation) => heard.push(observation)),
    /** A second passes, then the event. */
    connect() {
      nowMs += 1000;
      store.handle({ type: 'connected', at: at() });
    },
    disconnect() {
      nowMs += 1000;
      store.handle({ type: 'disconnected', at: at() });
    },
    report(print: JsonObject) {
      nowMs += 1000;
      store.handle({ type: 'message', at: at(), payload: { print } });
    },
    advance(ms: number) {
      nowMs += ms;
    },
    presence: () => source.current()?.slots.map((slot) => `${slot.ams_id}/${slot.tray_id}:${slot.present}`),
  };
}

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('the slot source of the state store', () => {
  it('knows nothing before the first report, and is fresh with a full one', () => {
    const r = rig();
    r.listen();
    expect(r.source.current()).toBeNull();
    r.connect();
    expect(r.source.current()).toBeNull();

    r.report(full([thirdParty(0), empty(1)]));

    expect(r.source.current()).toMatchObject({ fresh: true });
    expect(r.presence()).toEqual(['0/0:true', '0/1:false', '255/254:null']);
    expect(r.heard).toHaveLength(1);
    expect(r.heard[0]).toMatchObject({ fresh: true });
  });

  it('says whether the AMS changes filament: ams_status 258–263 (recordings print-ams, filament-change) do, 0 and 768 do not', () => {
    const r = rig();
    const heard: (boolean | undefined)[] = [];
    r.source.subscribe((observation) => heard.push(observation.filamentChanging));
    r.connect();
    r.report({ ...full([thirdParty(0), empty(1)]), ams_status: 0 });
    expect(r.source.current()?.filamentChanging).toBe(false);

    for (const [status, changing] of [
      [258, true], // unload
      [259, true],
      [260, true],
      [0, false],
      [261, true], // load
      [262, true],
      [263, true],
      [768, false], // the load is over: high byte 3
    ] as const) {
      r.report({ command: 'push_status', ams_status: status });
      expect(r.source.current()?.filamentChanging, String(status)).toBe(changing);
    }
    // A partial report without `ams_status` keeps the value of the merge.
    r.report({ command: 'push_status', ams_status: 263 });
    r.report(temperatureOnly);
    expect(r.source.current()?.filamentChanging).toBe(true);
    expect(heard.at(-1)).toBe(true);
  });

  it('is not fresh after a reconnect while the first report is partial: the slot list is the one of before', () => {
    const r = rig();
    r.listen();
    r.connect();
    r.report(full([thirdParty(0), empty(1)]));
    r.disconnect();
    expect(r.source.current()).toMatchObject({ fresh: false });

    // Meanwhile a spool was pushed into slot 1. The printer is back, and its first report says nothing of the AMS.
    r.connect();
    expect(r.source.current()).toMatchObject({ fresh: false });
    r.report(temperatureOnly);
    r.report(temperatureOnly);

    expect(r.source.current()).toMatchObject({ fresh: false });
    expect(r.presence()).toEqual(['0/0:true', '0/1:false', '255/254:null']);
    expect(r.heard).toHaveLength(1);

    // The full report: now the list is the printer's, and the listeners hear of it.
    r.report(full([thirdParty(0), thirdParty(1)]));

    expect(r.source.current()).toMatchObject({ fresh: true });
    expect(r.presence()).toEqual(['0/0:true', '0/1:true', '255/254:null']);
    expect(r.heard).toHaveLength(2);
    // And every report after it, partial or not.
    r.report(temperatureOnly);
    expect(r.source.current()).toMatchObject({ fresh: true });
    expect(r.heard).toHaveLength(3);
  });

  it('is not fresh from a partial report that carries one tray', () => {
    const r = rig();
    r.listen();
    r.connect();
    r.report(full([thirdParty(0), empty(1)]));
    r.disconnect();
    r.connect();

    r.report({ command: 'push_status', ams: { ams: [{ id: '0', tray: [thirdParty(1)] }] } });

    // The tray is new; whether it is there, read or feeding is still what the bits and the feed of before say.
    expect(r.source.current()).toMatchObject({ fresh: false });
    expect(r.presence()).toEqual(['0/1:false', '255/254:null']);
    expect(r.heard).toHaveLength(1);
  });

  it('is not fresh once the last report is older than a command would accept, as before', () => {
    const r = rig();
    r.connect();
    r.report(full([thirdParty(0)]));

    r.advance(REPORT_STALE_MS);
    expect(r.source.current()).toMatchObject({ fresh: true });
    r.advance(1);
    expect(r.source.current()).toMatchObject({ fresh: false });
  });

  it('says why its list is not fresh, and as of when it was', () => {
    const r = rig();
    const said = () => {
      const current = r.source.current();
      return current && [current.fresh, current.staleReason, current.staleSince];
    };
    expect(said()).toBeNull();
    r.connect();
    expect(said()).toBeNull();
    r.report(full([thirdParty(0), empty(1)]));
    expect(said()).toEqual([true, null, null]);
    const asOf = '2026-12-18T10:00:02.000Z';

    // The printer goes quiet: connected, but no report for more than 10 s.
    r.advance(REPORT_STALE_MS + 1);
    expect(said()).toEqual([false, 'printer_silent', asOf]);
    r.disconnect();
    expect(said()).toEqual([false, 'printer_unreachable', asOf]);
    // Connected again, nothing heard yet.
    r.connect();
    expect(said()).toEqual([false, 'printer_silent', asOf]);
    // Reports arrive, but none has carried the slots: the list is still the one as of before the outage.
    r.report(temperatureOnly);
    r.report(temperatureOnly);
    expect(said()).toEqual([false, 'awaiting_slots', asOf]);
    r.report(full([thirdParty(0), thirdParty(1)]));
    expect(said()).toEqual([true, null, null]);
  });

  it('stops telling a listener that unsubscribed', () => {
    const r = rig();
    const off = r.listen();
    r.connect();
    r.report(full([thirdParty(0)]));
    off();
    r.report(full([thirdParty(0)]));

    expect(r.heard).toHaveLength(1);
  });
});

describe('the replay of a recording, which reconnects at the end of every round', () => {
  it('is fresh again with the first report of the next round, which is a full one', () => {
    const messages = readRecording(recordingFile('slot-insert')).slice(0, 40);
    let pending: { run: () => void; ms: number } | null = null;
    const timers: Timers = {
      setTimeout: (run, ms) => (pending = { run, ms }),
      clearTimeout: () => {
        pending = null;
      },
    };
    let nowMs = START;
    const store = createPrinterStateStore({ kind: 'replay', startedAt: new Date(START).toISOString() });
    const source = slotSourceFromStore(store, () => nowMs);
    /** What the source said right after each event of the replay. */
    const seen: { event: string; fresh: boolean | null }[] = [];
    store.subscribe((update) =>
      seen.push({ event: update.event.type, fresh: source.current()?.fresh ?? null }),
    );
    const replay = createPrinterReplay({
      messages,
      onEvent: store.handle,
      now: () => new Date(nowMs),
      timers,
    });
    stops.push(() => replay.stop());

    replay.start();
    // Through the first round, its end, the pause and the first reports of the second round.
    for (let waits = 0; waits < 400 && seen.filter((s) => s.event === 'connected').length < 2; waits++) {
      const next = pending as { run: () => void; ms: number } | null;
      if (!next) throw new Error('the replay waits for nothing');
      pending = null;
      nowMs += next.ms;
      next.run();
    }

    const kinds = seen.map((s) => s.event);
    const lost = kinds.indexOf('disconnected');
    const back = kinds.indexOf('connected', lost);
    expect(lost).toBeGreaterThan(1);
    expect(back).toBe(lost + 1);
    // Fresh during the round, from its first status report on.
    expect(seen.slice(1, lost).filter((s) => s.event === 'message' && s.fresh === false)).toEqual([]);
    expect(seen[lost]).toEqual({ event: 'disconnected', fresh: false });
    expect(seen[back]).toEqual({ event: 'connected', fresh: false });
    // The replay delivers the first report of a round with its connect: a full one, so the slots are known at once.
    expect(seen[back + 1]).toEqual({ event: 'message', fresh: true });
    expect(LOOP_PAUSE_MS).toBe(5000);
  });
});

describe('the slot assignment on the store’s source', () => {
  async function assignment() {
    const r = rig();
    const db = openDatabase(':memory:');
    migrate(db);
    const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
    const spools = createSpoolService({
      db,
      app: fake.inventory,
      source: 'fake',
      syncIntervalMinutes: 10,
      log: silentLogger,
    });
    await spools.refresh();
    const writes: WriteSlotInput[] = [];
    const service = createSlotService({
      db,
      source: r.source,
      control: {
        ...createReadOnlyPrinterControl(silentLogger),
        writeSlot: async (input) => {
          writes.push(input);
          return {
            confirmed_at: '2026-12-18T10:00:30Z',
            k_profile: { status: 'set', cali_idx: 1, name: 'Generic PETG', reason: 'matched' },
            nozzle_diameter: 0.4,
          };
        },
      },
      spools,
      log: silentLogger,
    });
    const events: SlotEvent[] = [];
    service.subscribe((event) => {
      if (event) events.push(event);
    });
    service.start();
    stops.push(() => service.stop());
    /** The app learns that its grey spool is the original Bambu spool with `BAMBU_UUID`. */
    const learn = async () => {
      fake.controls.edit(GREY, {
        attributes: { ...FAKE_APP_SPOOLS[GREY - 1]?.attributes, bambu_tray_uuid: BAMBU_UUID },
      });
      await spools.refresh();
    };
    const assigned = () =>
      service
        .list()
        .slots.filter((slot) => slot.assignment)
        .map((slot) => [slot.ams_id, slot.tray_id, slot.assignment?.spool_id]);
    return { ...r, service, spools, events, writes, learn, assigned };
  }

  /** The routes over that slot assignment, as the panel asks them. */
  function routes(a: Awaited<ReturnType<typeof assignment>>) {
    const printer = createPrinterService({
      source: a.store,
      plate: () => ({ state: 'unknown', since: '2026-12-18T10:00:00Z', type: null }),
      now: () => '2026-12-18T10:00:00Z',
    });
    return testApp({}, silentLogger, printer, { spools: a.spools, slots: a.service });
  }

  it('assigns nothing from the slot list of before an outage', async () => {
    const a = await assignment();
    a.connect();
    // Slot 1 holds an original Bambu spool no spool of the copy has: nothing to assign.
    a.report(full([thirdParty(0), bambu(1)]));
    expect(a.service.list().slots[1]).toMatchObject({ unknown_bambu_spool: true, assignment: null });

    // During the outage the spool is taken out, and the app learns of it.
    a.disconnect();
    await a.learn();
    a.connect();
    a.report(temperatureOnly);

    // The list still shows the spool in slot 1 – the watcher must not take that for the printer's word.
    expect(a.service.list().slots[1]).toMatchObject({ present: true, reported: { tray_uuid: BAMBU_UUID } });
    expect(a.events).toEqual([]);
    expect(a.assigned()).toEqual([]);

    a.report(full([thirdParty(0), empty(1)]));

    expect(a.events).toEqual([]);
    expect(a.assigned()).toEqual([]);
  });

  it('assigns the spool once a full report of the new connection shows it', async () => {
    const a = await assignment();
    a.connect();
    a.report(full([thirdParty(0), bambu(1)]));
    a.disconnect();
    await a.learn();
    a.connect();
    a.report(temperatureOnly);
    expect(a.assigned()).toEqual([]);

    a.report(full([thirdParty(0), bambu(1)]));

    expect(a.assigned()).toEqual([[0, 1, GREY]]);
    expect(a.events).toMatchObject([{ kind: 'assigned', ams_id: 0, tray_id: 1, source: 'bambu' }]);
  });

  it('refuses to put a spool into a slot while the slot list is the one of before an outage', async () => {
    const a = await assignment();
    a.connect();
    a.report(full([thirdParty(0), empty(1)]));
    a.disconnect();
    a.connect();
    a.report(temperatureOnly);

    const refused = await a.service.assign({ ams_id: 0, tray_id: 0 }, 2).then(
      () => null,
      (error: unknown) => error,
    );

    expect(refused).toBeInstanceOf(AppError);
    expect((refused as AppError).status).toBe(503);
    expect(a.writes).toEqual([]);

    a.report(full([thirdParty(0), empty(1)]));
    await a.service.assign({ ams_id: 0, tray_id: 0 }, 2);
    expect(a.writes).toHaveLength(1);
  });

  it('says in its list whether the slots are the printer’s now, and if not why and as of when', async () => {
    const a = await assignment();
    const said = () => {
      const { slots: _slots, ...freshness } = a.service.list();
      expect(a.service.freshness()).toEqual(freshness);
      return freshness;
    };
    expect(said()).toEqual({ fresh: false, stale_since: null, stale_reason: 'no_report' });

    a.connect();
    a.report(full([thirdParty(0), empty(1)]));
    expect(said()).toEqual({ fresh: true, stale_since: null, stale_reason: null });

    a.disconnect();
    expect(said()).toEqual({
      fresh: false,
      stale_since: '2026-12-18T10:00:02.000Z',
      stale_reason: 'printer_unreachable',
    });
    a.connect();
    a.report(temperatureOnly);
    expect(said()).toEqual({
      fresh: false,
      stale_since: '2026-12-18T10:00:02.000Z',
      stale_reason: 'awaiting_slots',
    });
    // The list still shows what was there, for whoever marks it as old.
    expect(a.service.list().slots.map((slot) => slot.present)).toEqual([true, false, null]);
    a.report(full([thirdParty(0), thirdParty(1)]));
    expect(said()).toEqual({ fresh: true, stale_since: null, stale_reason: null });
  });

  it('answers the panel with the mark in `GET /api/slots`, and a 503 with a code and a text of its own', async () => {
    const a = await assignment();
    const app = routes(a);
    const list = async () =>
      SlotListSchema.parse(await (await app.request('/api/slots', { headers: as('panel') })).json());
    const put = (language: string) =>
      app.request('/api/slots/0/0', {
        method: 'PUT',
        headers: as('panel', { 'Content-Type': 'application/json', 'Accept-Language': language }),
        body: JSON.stringify({ spool_id: 2 }),
      });
    a.connect();
    a.report(full([thirdParty(0), empty(1)]));
    expect(await list()).toMatchObject({ fresh: true, stale_since: null, stale_reason: null });

    a.disconnect();
    a.connect();
    a.report(temperatureOnly);

    expect(await list()).toMatchObject({
      fresh: false,
      stale_since: '2026-12-18T10:00:02.000Z',
      stale_reason: 'awaiting_slots',
      slots: [{ ams_id: 0, tray_id: 0, present: true }, { tray_id: 1 }, { external: true }],
    });
    const refused = await put('en');
    expect(refused.status).toBe(503);
    const body = (await refused.json()) as ErrorResponse;
    expect(body.error.code).toBe('unavailable');
    expect(body.error.message).toBe(
      'The printer is connected, but since the connection was made it has not yet reported what is in the AMS and ' +
        'on the external holder. The bridge does nothing with the slots until it has. Try again in a moment.',
    );
    expect(body.error.details).toEqual([{ path: 'slots.awaiting_slots', message: body.error.message }]);
    const german = ((await (await put('de')).json()) as ErrorResponse).error;
    expect(german.message).toContain('hat aber seit dem Verbindungsaufbau noch nicht gemeldet, was im AMS');
    expect(german.details?.[0]?.path).toBe('slots.awaiting_slots');
    expect(a.writes).toEqual([]);

    // A printer out of reach keeps the text it had, without that code.
    a.disconnect();
    const away = (await (await put('en')).json()) as ErrorResponse;
    expect(away.error.message).toContain('has no recent report of the printer');
    expect(away.error.details).toBeUndefined();
  });
});
