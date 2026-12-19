// Which slot values are the printer's of this connection: the pieces of a report the slot details are decoded from,
// which of them a report carries whole, and the tracker that notes them per connection. With made-up partial
// reports – the P2S on firmware 01.03 never sent one – and with every recording.

import { describe, expect, it } from 'vitest';
import {
  SLOT_PARTS,
  slotPartsCarried,
  slotPartsHeld,
  type SlotPart,
} from '../../src/services/printer/model.ts';
import { classifyMessage, mergeReport, type JsonObject } from '../../src/services/printer/report.ts';
import { DETECT_PLATE_PARTS, START_PARTS } from '../../src/services/printer/control.ts';
import {
  initialPrinterState,
  reducePrinterState,
  reportPartSeen,
  reportPartsMissing,
  slotPartsMissing,
  type PrinterEvent,
  type PrinterState,
} from '../../src/services/printer/state.ts';
import { readRecording, recordingFiles } from './recordings.ts';

const tray = (id: number, change: JsonObject = {}): JsonObject => ({
  id: String(id),
  state: 11,
  tray_type: 'PLA',
  tray_info_idx: 'GFL99',
  tray_color: '161616FF',
  tray_uuid: '00000000000000000000000000000000',
  tag_uid: '0000000000000000',
  cali_idx: -1,
  remain: -1,
  ...change,
});
const emptyTray = (id: number): JsonObject => ({ id: String(id), state: 10 });
const holder: JsonObject = { id: '255', tray_type: 'PETG', tray_info_idx: 'GFG99', tray_color: 'FFFFFFFF' };

/** A full status report as the P2S sends it, cut down to what the bridge acts on the slots by. */
const full = (change: { trays?: JsonObject[]; bits?: string; snow?: number } = {}): JsonObject => ({
  command: 'push_status',
  gcode_state: 'IDLE',
  nozzle_temper: 25,
  ams_status: 0,
  nozzle_diameter: '0.4',
  device: { extruder: { info: [{ snow: change.snow ?? 0xffff }] }, nozzle: { info: [{ diameter: 0.4 }] } },
  ams: {
    tray_exist_bits: change.bits ?? '7',
    tray_reading_bits: '0',
    tray_hall_out_bits: '0',
    tray_now: '255',
    ams: [{ id: '0', tray: change.trays ?? [tray(0), tray(1), tray(2), emptyTray(3)] }],
  },
  vir_slot: [holder],
});

/** Everything the P2S's reports hold of the slots and of what the slot commands' guards read. */
const P2S_PARTS: SlotPart[] = [
  'units',
  'tray_exist_bits',
  'tray_reading_bits',
  'tray_hall_out_bits',
  'snow',
  'tray_now',
  'gcode_state',
  'vir_slot',
  'ams_status',
  'nozzle_diameter',
  'nozzle_info',
];

const t = (s: number) => `2026-12-18T10:00:${String(s).padStart(2, '0')}.000Z`;
const connected = (s: number): PrinterEvent => ({ type: 'connected', at: t(s) });
const disconnected = (s: number): PrinterEvent => ({ type: 'disconnected', at: t(s) });
const report = (print: JsonObject, s: number): PrinterEvent => ({
  type: 'message',
  at: t(s),
  payload: { print },
});
const run = (...events: PrinterEvent[]): PrinterState =>
  events.reduce(reducePrinterState, initialPrinterState(null));
const slotsOf = (state: PrinterState) =>
  (state.status?.slots ?? []).map((slot) => `${slot.ams_id}/${slot.tray_id}:${slot.present}`);

describe('the pieces of a report the slots are decoded from', () => {
  it('are all in a full report of the P2S, and none in a report of something else', () => {
    expect(slotPartsHeld(full())).toEqual(P2S_PARTS);
    expect(slotPartsHeld({ command: 'push_status', nozzle_temper: 25, bed_temper: 55 })).toEqual([]);
    // An older printer names the external holder `vt_tray`.
    expect(slotPartsHeld({ vt_tray: holder })).toEqual(['vt_tray']);
    expect(SLOT_PARTS.filter((part) => part !== 'vt_tray')).toEqual(P2S_PARTS);
    expect(SLOT_PARTS).toContain('vt_tray');
  });

  it('count only in the form the decoder reads: units and the feed as arrays', () => {
    expect(slotPartsHeld({ ams: { ams: { id: '0' } }, device: { extruder: { info: { snow: 1 } } } })).toEqual(
      [],
    );
    expect(slotPartsHeld({ ams: { ams: [] }, device: { extruder: { info: [] } } })).toEqual([
      'units',
      'snow',
    ]);
    expect(slotPartsHeld({ ams: { humidity: '3' } })).toEqual([]);
  });

  it('are carried whole by a report that holds them as an array or a value', () => {
    const before = full();
    const partial: JsonObject = { ams: { tray_exist_bits: 'f', ams: [{ id: '0', tray: [tray(3)] }] } };

    expect(slotPartsCarried(partial, mergeReport(before, partial))).toEqual(['units', 'tray_exist_bits']);
    expect(slotPartsCarried(full(), mergeReport(before, full()))).toEqual(P2S_PARTS);
    expect(slotPartsCarried({ nozzle_temper: 30 }, mergeReport(before, { nozzle_temper: 30 }))).toEqual([]);
  });

  it('are carried whole by an object only if it leaves out none of the keys the merged one has', () => {
    const before: JsonObject = { vt_tray: { ...holder, remain: 40 } };
    const change: JsonObject = { vt_tray: { remain: 35 } };
    const whole: JsonObject = { vt_tray: { ...holder, remain: 35 } };

    // The merge keeps the material and the colour of before: the report proves nothing about them.
    expect(slotPartsCarried(change, mergeReport(before, change))).toEqual([]);
    expect(slotPartsCarried(whole, mergeReport(before, whole))).toEqual(['vt_tray']);
    // The first report ever: nothing of before to keep.
    expect(slotPartsCarried(change, mergeReport({}, change))).toEqual(['vt_tray']);
    // An object replaces an array whole, as any value replaces another kind.
    const object: JsonObject = { vir_slot: { id: '255' } };
    expect(slotPartsCarried(object, mergeReport({ vir_slot: [holder] }, object))).toEqual(['vir_slot']);
  });
});

describe('the slot values of the current connection', () => {
  it('are known from the first full report on', () => {
    const state = run(connected(1), report(full(), 2));

    expect(state.slot_parts).toEqual(P2S_PARTS);
    expect(slotPartsMissing(state)).toEqual([]);
  });

  it('are those of before after a reconnect, until a report of the new connection carries them', () => {
    const before = run(connected(1), report(full(), 2));
    const lost = reducePrinterState(before, disconnected(3));
    expect(slotPartsMissing(lost)).toEqual(P2S_PARTS);
    // The values stay, for whoever only shows them.
    expect(slotsOf(lost)).toEqual(slotsOf(before));

    const back = reducePrinterState(lost, connected(10));
    expect(slotPartsMissing(back)).toEqual(P2S_PARTS);

    // A partial first report without the AMS: the slot list is still the one of before the outage.
    const partial = reducePrinterState(back, report({ command: 'push_status', nozzle_temper: 30 }, 11));
    expect(partial.connection.last_report_at).toBe(t(11));
    expect(slotPartsMissing(partial)).toEqual(P2S_PARTS);
    expect(slotsOf(partial)).toEqual(slotsOf(before));

    // The full report says what happened meanwhile: slot 3 was filled.
    const now = reducePrinterState(
      partial,
      report(full({ trays: [tray(0), tray(1), tray(2), tray(3)], bits: 'f' }), 12),
    );
    expect(slotPartsMissing(now)).toEqual([]);
    expect(slotsOf(now)).toContain('0/3:true');
    expect(slotsOf(before)).toContain('0/3:false');
  });

  it('are not known from a partial report that carries one tray', () => {
    const state = run(
      connected(1),
      report(full(), 2),
      disconnected(3),
      connected(10),
      report({ command: 'push_status', ams: { ams: [{ id: '0', tray: [emptyTray(2)] }] } }, 11),
    );

    // The tray list is new – arrays replace – but whether a spool is there, is being read or feeds is of before.
    expect(state.slot_parts).toEqual(['units']);
    expect(slotPartsMissing(state)).toEqual(P2S_PARTS.filter((part) => part !== 'units'));
    // What the report left out is gone from the list, not kept from before.
    expect(slotsOf(state)).toEqual(['0/2:true', '255/254:null']);
  });

  it('leave no unit of before behind when a report carries one AMS unit and not the other', () => {
    const two: JsonObject = {
      ...full(),
      ams: {
        tray_exist_bits: '11',
        ams: [
          { id: '0', tray: [tray(0)] },
          { id: '1', tray: [tray(0)] },
        ],
      },
    };
    const before = run(connected(1), report(two, 2));
    expect(slotsOf(before)).toEqual(['0/0:true', '1/0:true', '255/254:null']);

    const after = [disconnected(3), connected(10), report({ ...full({ trays: [tray(0)] }) }, 11)].reduce(
      reducePrinterState,
      before,
    );

    expect(slotPartsMissing(after)).toEqual([]);
    expect(slotsOf(after)).toEqual(['0/0:true', '255/254:null']);
  });

  it('add up over several partial reports of one connection', () => {
    const steps: JsonObject[] = [
      { command: 'push_status', ams: { ams: [{ id: '0', tray: [tray(0)] }], tray_exist_bits: '1' } },
      { command: 'push_status', ams: { tray_reading_bits: '0', tray_hall_out_bits: '0', tray_now: '255' } },
      {
        command: 'push_status',
        gcode_state: 'IDLE',
        ams_status: 0,
        nozzle_diameter: '0.4',
        device: { extruder: { info: [{ snow: 0xffff }] }, nozzle: { info: [{ diameter: 0.4 }] } },
      },
      { command: 'push_status', vir_slot: [holder] },
    ];
    let state = run(connected(1), report(full(), 2), disconnected(3), connected(10));
    const missing: number[] = [];
    steps.forEach((print, index) => {
      state = reducePrinterState(state, report(print, 11 + index));
      missing.push(slotPartsMissing(state).length);
    });

    expect(missing).toEqual([9, 6, 1, 0]);
  });

  it('need nothing the merged report does not hold: a printer without an AMS, the first report ever', () => {
    const noAms: JsonObject = { command: 'push_status', gcode_state: 'IDLE', vir_slot: [holder] };
    const state = run(connected(1), report(noAms, 2), disconnected(3), connected(10), report(noAms, 11));
    expect(slotPartsMissing(state)).toEqual([]);

    // Nothing of before: the first report of the bridge's life is partial, and what it carries is all there is.
    const first = run(connected(1), report({ command: 'push_status', nozzle_temper: 25 }, 2));
    expect(first.status?.slots).toEqual([]);
    expect(slotPartsMissing(first)).toEqual([]);
  });

  it('are forgotten at every connect, also one that follows no disconnect', () => {
    const state = run(connected(1), report(full(), 2), connected(3));

    expect(state.slot_parts).toEqual([]);
    expect(slotPartsMissing(state)).toEqual(P2S_PARTS);
    // The connection itself did not change.
    expect(state.connection).toEqual({ reachable: true, since: t(1), last_report_at: t(2) });
  });

  it('wait for the filament-change state and the nozzle too, which the guards of the slot commands read', () => {
    // The slots themselves, new – but whether the AMS is loading, and which nozzle the K profile is for, of before.
    const { ams_status: _status, nozzle_diameter: _diameter, device, ...slotsOnly } = full();
    const feed = { extruder: (device as JsonObject).extruder as JsonObject };
    let state = run(connected(1), report(full(), 2), disconnected(3), connected(10));
    state = reducePrinterState(state, report({ ...slotsOnly, device: feed }, 11));
    expect(slotPartsMissing(state)).toEqual(['ams_status', 'nozzle_diameter', 'nozzle_info']);
    expect(state.slots_as_of).toBe(t(2));

    state = reducePrinterState(state, report({ command: 'push_status', ams_status: 256 }, 12));
    expect(slotPartsMissing(state)).toEqual(['nozzle_diameter', 'nozzle_info']);
    state = reducePrinterState(
      state,
      report(
        { command: 'push_status', nozzle_diameter: '0.6', device: { nozzle: { info: [{ diameter: 0.6 }] } } },
        13,
      ),
    );
    expect(slotPartsMissing(state)).toEqual([]);
    expect(state.slots_as_of).toBe(t(13));
    // A printer whose reports never held them asks for neither.
    expect(slotPartsHeld({ ams_status: 0 })).toEqual(['ams_status']);
    expect(slotPartsHeld({ device: { nozzle: { info: { diameter: 0.4 } } } })).toEqual([]);
  });

  it('keep the time of the last report that left nothing missing: the slot list is as of then', () => {
    const fresh = run(
      connected(1),
      report(full(), 2),
      report({ command: 'push_status', nozzle_temper: 30 }, 3),
    );
    expect(fresh.slots_as_of).toBe(t(3));

    const lost = [
      disconnected(4),
      connected(10),
      report({ command: 'push_status', nozzle_temper: 31 }, 11),
    ].reduce(reducePrinterState, fresh);
    expect(lost.connection.last_report_at).toBe(t(11));
    expect(lost.slots_as_of).toBe(t(3));
    expect(reducePrinterState(lost, report(full(), 12)).slots_as_of).toBe(t(12));
    expect(initialPrinterState(null).slots_as_of).toBeNull();
  });

  it('are never taken from the answer to a command, which is no status report', () => {
    const answer: JsonObject = {
      command: 'ams_filament_setting',
      result: 'success',
      ams_id: 0,
      tray_id: 0,
      tray_type: 'PETG',
      gcode_state: 'IDLE',
      ams: { ams: [{ id: '0', tray: [tray(0)] }] },
    };
    const state = run(connected(1), report(full(), 2), disconnected(3), connected(10), report(answer, 11));

    expect(state.slot_parts).toEqual([]);
    expect(slotPartsMissing(state)).toEqual(P2S_PARTS);
  });
});

describe('the recordings of the P2S', () => {
  it('hold all slot parts in every status report, so the first one after a connect makes the slots known', () => {
    let reports = 0;
    const firsts: string[][] = [];
    const short: string[] = [];
    for (const file of recordingFiles()) {
      let first = true;
      for (const line of readRecording(file)) {
        if (!line.topic.endsWith('/report')) continue;
        const message = classifyMessage(line.payload);
        if (message.kind !== 'status') continue;
        reports += 1;
        const held = slotPartsHeld(message.report);
        if (held.length !== P2S_PARTS.length) short.push(`${file} ${line.t}`);
        if (first) firsts.push(held);
        first = false;
      }
    }

    expect(firsts).toHaveLength(25);
    expect(firsts.every((held) => held.join() === P2S_PARTS.join())).toBe(true);
    expect(reports).toBe(5512);
    expect(short).toEqual([]);
  });

  it('make the slots known with the first status report of each, also on top of another recording’s end', () => {
    // As the replay does at the end of a round: the connection is lost and made again, the state stays.
    let state = initialPrinterState(null);
    const afterFirst: number[] = [];
    for (const file of recordingFiles()) {
      const lines = readRecording(file).filter((line) => line.topic.endsWith('/report'));
      state = reducePrinterState(state, { type: 'connected', at: lines[0]?.t ?? '' });
      if (state.status) expect(slotPartsMissing(state)).toEqual(P2S_PARTS);
      let seen = false;
      for (const line of lines) {
        state = reducePrinterState(state, { type: 'message', at: line.t, payload: line.payload });
        if (!seen && classifyMessage(line.payload).kind === 'status') {
          seen = true;
          afterFirst.push(slotPartsMissing(state).length);
        }
      }
      state = reducePrinterState(state, { type: 'disconnected', at: lines.at(-1)?.t ?? '' });
    }

    expect(afterFirst).toHaveLength(25);
    expect(afterFirst.every((missing) => missing === 0)).toBe(true);
  });

  it('carry what a start and a plate scan read with the first status report after a connect (control.ts)', () => {
    const parts = [...START_PARTS, ...DETECT_PLATE_PARTS];
    let state = initialPrinterState(null);
    const afterFirst: string[][] = [];
    let carriedEverything = 0;
    for (const file of recordingFiles()) {
      const lines = readRecording(file).filter((line) => line.topic.endsWith('/report'));
      state = reducePrinterState(state, { type: 'connected', at: lines[0]?.t ?? '' });
      if (state.status) expect(reportPartsMissing(state, parts)).not.toEqual([]);
      let seen = false;
      for (const line of lines) {
        state = reducePrinterState(state, { type: 'message', at: line.t, payload: line.payload });
        if (!seen && classifyMessage(line.payload).kind === 'status') {
          seen = true;
          afterFirst.push(reportPartsMissing(state, parts));
          if (parts.every((part) => reportPartSeen(state, part) || part === 'vt_tray'))
            carriedEverything += 1;
        }
      }
      state = reducePrinterState(state, { type: 'disconnected', at: lines.at(-1)?.t ?? '' });
    }

    expect(afterFirst).toHaveLength(25);
    expect(afterFirst.every((missing) => missing.length === 0)).toBe(true);
    // Not merely held back: the stick and the plate marker are in every first report of the P2S (`vt_tray` is not).
    expect(carriedEverything).toBe(25);
  });
});
