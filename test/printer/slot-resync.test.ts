// What the bridge does when the reports of a connection do not carry the slot values: one warning per connection
// and `pushall` again, with a growing pause and a bound. On fake timers with made-up reports; and that none of it
// happens on any recording of the P2S.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPushAllPayload } from '../../src/services/printer/commands.ts';
import type { JsonObject } from '../../src/services/printer/report.ts';
import { SLOT_RESYNC, watchSlotValues } from '../../src/services/printer/slot-resync.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import { capturingLogger } from '../helpers.ts';
import { readRecording, recordingFiles } from './recordings.ts';

const WARNING = 'The printer has not reported the slot values since the connection was made';
const ASKED = 'Asked the printer for a full report again';
const BACK = 'The printer reports the slot values again';

/** A full status report, cut down to what the bridge acts on the slots by. */
const full: JsonObject = {
  command: 'push_status',
  gcode_state: 'IDLE',
  ams_status: 0,
  nozzle_diameter: '0.4',
  device: { extruder: { info: [{ snow: 0xffff }] }, nozzle: { info: [{ diameter: 0.4 }] } },
  ams: {
    tray_exist_bits: '1',
    tray_reading_bits: '0',
    tray_hall_out_bits: '0',
    tray_now: '255',
    ams: [{ id: '0', tray: [{ id: '0', state: 11, tray_type: 'PLA' }] }],
  },
  vir_slot: [{ id: '255', tray_type: 'PLA' }],
};
/** A partial status report: something changed, nothing of the slots. */
const partial: JsonObject = { command: 'push_status', nozzle_temper: 31 };

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T10:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

/** The store with the watch on it, a transport that records what is published, and the log. */
function rig(options: { transport?: boolean } = {}) {
  const store = createPrinterStateStore({ kind: 'printer', startedAt: new Date().toISOString() });
  const published: Record<string, unknown>[] = [];
  const { log, lines } = capturingLogger('debug');
  const stop = watchSlotValues({
    store,
    transport:
      options.transport === false
        ? null
        : {
            publish: async (payload) => {
              published.push(payload);
            },
          },
    log,
    // The fake timers move `Date`: it serves as the clock that never jumps.
    monotonicMs: () => Date.now(),
  });
  const at = () => new Date().toISOString();
  const messages = (text: string) => lines.filter((line) => line.msg.startsWith(text));
  return {
    store,
    published,
    lines,
    stop,
    warnings: () => messages(WARNING),
    asked: () => messages(ASKED),
    connect: () => store.handle({ type: 'connected', at: at() }),
    disconnect: () => store.handle({ type: 'disconnected', at: at() }),
    report: (print: JsonObject) => store.handle({ type: 'message', at: at(), payload: { print } }),
    /** The printer sends `print` once a second for `seconds`. */
    reportFor(seconds: number, print: JsonObject) {
      for (let i = 0; i < seconds; i++) {
        vi.advanceTimersByTime(1000);
        store.handle({ type: 'message', at: at(), payload: { print } });
      }
    },
    /** A connection that was fine, lost and made again: the merged report holds the slots of before. */
    reconnected() {
      store.handle({ type: 'connected', at: at() });
      store.handle({ type: 'message', at: at(), payload: { print: full } });
      vi.advanceTimersByTime(5000);
      store.handle({ type: 'disconnected', at: at() });
      vi.advanceTimersByTime(5000);
      store.handle({ type: 'connected', at: at() });
    },
  };
}

describe('the request for a full report', () => {
  it('is `pushall` as the connection sends it after a connect', () => {
    expect(buildPushAllPayload('30001')).toEqual({
      pushing: { sequence_id: '30001', command: 'pushall', version: 1, push_target: 1 },
    });
  });
});

describe('slot values that do not come after a connect', () => {
  it('are said once and asked for again, 10 s after the connect and not before', () => {
    const r = rig();
    r.reconnected();

    r.reportFor(9, partial);
    expect(r.warnings()).toEqual([]);
    expect(r.published).toEqual([]);

    r.reportFor(1, partial);
    expect(r.warnings()).toHaveLength(1);
    expect(r.warnings()[0]).toMatchObject({
      level: 'warn',
      waited_s: 10,
      missing: [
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
      ],
    });
    expect(r.published).toEqual([
      { pushing: { sequence_id: '30001', command: 'pushall', version: 1, push_target: 1 } },
    ]);

    // Not per report: the next 49 reports of this connection add neither a warning nor a request.
    r.reportFor(49, partial);
    expect(r.warnings()).toHaveLength(1);
    expect(r.published).toHaveLength(1);
  });

  it('are asked for a second time after 60 s and a third time after 5 minutes more, and then no more', () => {
    const r = rig();
    r.reconnected();
    r.reportFor(10, partial);
    expect(r.published).toHaveLength(1);

    r.reportFor(59, partial);
    expect(r.published).toHaveLength(1);
    r.reportFor(1, partial);
    expect(r.published).toHaveLength(2);

    r.reportFor(299, partial);
    expect(r.published).toHaveLength(2);
    r.reportFor(1, partial);
    expect(r.published).toHaveLength(3);

    // An hour of reports without the slots: the printer is asked no more, and the log stays as it is.
    r.reportFor(3600, partial);
    expect(r.published).toHaveLength(3);
    expect(r.published.map((payload) => (payload.pushing as JsonObject).sequence_id)).toEqual([
      '30001',
      '30002',
      '30003',
    ]);
    expect(r.asked().map((line) => [line.request, line.of])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    expect(r.warnings()).toHaveLength(1);
    expect(SLOT_RESYNC).toEqual({ graceMs: 10_000, pausesMs: [60_000, 300_000] });
  });

  it('end the matter when they come: the log says so once, and the count starts anew', () => {
    const r = rig();
    r.reconnected();
    r.reportFor(10, partial);
    expect(r.published).toHaveLength(1);

    // The answer to the request.
    r.reportFor(1, full);
    r.reportFor(120, partial);
    expect(r.published).toHaveLength(1);
    expect(r.lines.filter((line) => line.msg === BACK)).toHaveLength(1);
    expect(r.lines.find((line) => line.msg === BACK)).toMatchObject({ level: 'info', requests: 1 });

    // The next time the slots do not come, the bridge asks from the beginning.
    r.disconnect();
    r.connect();
    r.reportFor(10, partial);
    expect(r.warnings()).toHaveLength(2);
    expect(r.published).toHaveLength(2);
  });

  it('do not let a connection that comes and goes flood the printer: the count goes on across reconnects', () => {
    const r = rig();
    r.reconnected();
    // Every 15 s the connection drops and comes back, for half an hour; the slots never come.
    for (let i = 0; i < 120; i++) {
      r.reportFor(14, partial);
      r.disconnect();
      vi.advanceTimersByTime(1000);
      r.connect();
    }

    // Three requests in half an hour, the pauses kept: at 10 s, no sooner than 60 s later, no sooner than 300 s later.
    expect(r.published).toHaveLength(3);
    const times = r.asked().map((line) => Date.parse(String(line.time)));
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(60_000);
    expect((times[2] ?? 0) - (times[1] ?? 0)).toBeGreaterThanOrEqual(300_000);
    // One warning per connection that lasted its 10 s.
    expect(r.warnings()).toHaveLength(120);
  });

  it('say nothing while the printer sends no status report at all', () => {
    const r = rig();
    r.reconnected();

    vi.advanceTimersByTime(600_000);
    // An answer to a command is no status report either.
    r.report({ command: 'gcode_line', result: 'success' });

    expect(r.warnings()).toEqual([]);
    expect(r.published).toEqual([]);
  });

  it('say nothing within the 10 s, nor when the first report is a full one, nor at the first connect ever', () => {
    const late = rig();
    late.reconnected();
    late.reportFor(9, partial);
    late.reportFor(1, full);
    late.reportFor(600, partial);
    expect(late.lines.filter((line) => line.level !== 'debug')).toEqual([]);
    expect(late.published).toEqual([]);

    const first = rig();
    first.connect();
    first.reportFor(600, partial);
    // Nothing of before to pass off: the merged report holds no slot values at all.
    expect(first.lines).toEqual([]);
    expect(first.published).toEqual([]);
  });

  it('are said but not asked for where nothing can be sent, and a request that fails changes nothing', async () => {
    const mute = rig({ transport: false });
    mute.reconnected();
    mute.reportFor(400, partial);
    expect(mute.warnings()).toHaveLength(1);
    expect(mute.asked()).toEqual([]);

    const store = createPrinterStateStore({ kind: 'printer', startedAt: new Date().toISOString() });
    const { log, lines } = capturingLogger('debug');
    watchSlotValues({
      store,
      transport: { publish: () => Promise.reject(Object.assign(new Error('x'), { code: 'NOT_CONNECTED' })) },
      log,
      monotonicMs: () => Date.now(),
    });
    const at = () => new Date().toISOString();
    store.handle({ type: 'connected', at: at() });
    store.handle({ type: 'message', at: at(), payload: { print: full } });
    store.handle({ type: 'disconnected', at: at() });
    store.handle({ type: 'connected', at: at() });
    vi.advanceTimersByTime(10_000);
    store.handle({ type: 'message', at: at(), payload: { print: partial } });
    await vi.advanceTimersByTimeAsync(0);

    expect(lines.filter((line) => line.level === 'error')).toEqual([]);
    expect(lines.at(-1)).toMatchObject({ level: 'debug', code: 'NOT_CONNECTED' });
  });

  it('are watched no more once the watch is stopped', () => {
    const r = rig();
    r.reconnected();
    r.stop();
    r.reportFor(400, partial);

    expect(r.lines).toEqual([]);
    expect(r.published).toEqual([]);
  });

  it('do not depend on the wall clock: a clock set forward right after the connect hurries nothing', () => {
    let mono = 0;
    const store = createPrinterStateStore({ kind: 'printer', startedAt: new Date().toISOString() });
    const published: unknown[] = [];
    const { log, lines } = capturingLogger('info');
    watchSlotValues({
      store,
      transport: { publish: async (payload) => void published.push(payload) },
      log,
      monotonicMs: () => mono,
    });
    const at = () => new Date().toISOString();
    store.handle({ type: 'connected', at: at() });
    store.handle({ type: 'message', at: at(), payload: { print: full } });
    store.handle({ type: 'disconnected', at: at() });
    store.handle({ type: 'connected', at: at() });
    // NTP sets the clock an hour ahead; two seconds pass.
    vi.setSystemTime(Date.now() + 3_600_000);
    mono += 2000;
    store.handle({ type: 'message', at: at(), payload: { print: partial } });

    expect(lines).toEqual([]);
    expect(published).toEqual([]);
  });
});

describe('the recordings of the P2S', () => {
  it('never make the bridge warn or ask again: every report carries the slot values', () => {
    let files = 0;
    let reports = 0;
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-16T22:00:00Z' });
    const published: unknown[] = [];
    const { log, lines } = capturingLogger('info');
    let mono = 0;
    watchSlotValues({
      store,
      transport: { publish: async (payload) => void published.push(payload) },
      log,
      monotonicMs: () => mono,
    });
    // One recording after the other on the same store, as connections of one bridge: each begins with a connect
    // and ends with the connection lost, and the time between two reports is the recorded one.
    for (const file of recordingFiles()) {
      const lines_ = readRecording(file).filter((line) => line.topic.endsWith('/report'));
      if (lines_.length === 0) continue;
      files += 1;
      let before = Date.parse(lines_[0]?.t ?? '');
      store.handle({ type: 'connected', at: lines_[0]?.t ?? '' });
      for (const line of lines_) {
        mono += Math.max(0, Date.parse(line.t) - before);
        before = Date.parse(line.t);
        store.handle({ type: 'message', at: line.t, payload: line.payload });
        reports += 1;
      }
      store.handle({ type: 'disconnected', at: lines_.at(-1)?.t ?? '' });
      mono += 5000;
    }

    expect(files).toBe(25);
    expect(reports).toBeGreaterThanOrEqual(5512);
    expect(lines).toEqual([]);
    expect(published).toEqual([]);
  });
});
