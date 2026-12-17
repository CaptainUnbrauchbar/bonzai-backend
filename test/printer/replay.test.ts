import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { parseRecording, readRecording, RecordingError } from '../../src/adapters/printer/recording.ts';
import {
  createPrinterReplay,
  LOOP_PAUSE_MS,
  MAX_GAP_MS,
  replayDelays,
} from '../../src/adapters/printer/replay.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createPrinterStateStore, type PrinterEvent } from '../../src/services/printer/state.ts';
import { PrinterSnapshotSchema } from '../../src/shared/printer.ts';
import { FIXTURES, recordingFile } from './recordings.ts';

const report = (t: string, gcode_state: string) => ({
  t,
  topic: 'device/PRINTER-SERIAL/report',
  payload: { print: { command: 'push_status', gcode_state } },
});
const request = (t: string) => ({
  t,
  topic: 'device/PRINTER-SERIAL/request',
  payload: { pushing: { command: 'pushall' } },
});

/** Timers stepped by hand: `advance` runs what is due and records each wait. */
function manualTimers() {
  let pending: { run: () => void; ms: number } | null = null;
  const waits: number[] = [];
  const timers: Timers = {
    setTimeout: (run, ms) => {
      pending = { run, ms };
      return pending;
    },
    clearTimeout: () => {
      pending = null;
    },
  };
  return {
    timers,
    waits,
    get pending() {
      return pending;
    },
    advance() {
      const current = pending;
      if (!current) throw new Error('nothing is waiting');
      pending = null;
      waits.push(current.ms);
      current.run();
    },
  };
}

describe('reading a recording', () => {
  it('reads plain and gzipped files alike and skips blank lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bonzai-recording-'));
    const text = `${JSON.stringify(report('2026-12-17T10:00:00.000Z', 'IDLE'))}\n\n`;
    writeFileSync(join(dir, 'plain.ndjson'), text);
    writeFileSync(join(dir, 'packed.ndjson.gz'), gzipSync(text));

    expect(readRecording(join(dir, 'plain.ndjson'))).toHaveLength(1);
    expect(readRecording(join(dir, 'packed.ndjson.gz'))).toEqual(readRecording(join(dir, 'plain.ndjson')));
  });

  it('names the line that does not fit', () => {
    expect(() => parseRecording('{"t":"2026-12-17T10:00:00Z","topic":"x","payload":{}}\nnot json')).toThrow(
      new RecordingError('line 2 is not JSON'),
    );
    expect(() => parseRecording('{"topic":"x"}')).toThrow(
      new RecordingError('line 1 has no time or no topic'),
    );
  });

  it('reads every fixture', () => {
    expect(readRecording(join(FIXTURES, recordingFile('print-ams'))).length).toBeGreaterThan(900);
  });
});

describe('the replay of a recording', () => {
  it('waits the recorded gaps, divided by the speed and at most 30 s', () => {
    const messages = [
      report('2026-12-17T10:00:00.000Z', 'IDLE'),
      report('2026-12-17T10:00:01.500Z', 'PREPARE'),
      report('2026-12-17T10:05:00.000Z', 'RUNNING'),
    ];

    expect(replayDelays(messages)).toEqual([0, 1500, MAX_GAP_MS]);
    expect(replayDelays(messages, 10)).toEqual([0, 150, MAX_GAP_MS / 10]);
  });

  it('connects, plays the reports at their pace, leaves out the requests and starts again after a pause', () => {
    const clock = manualTimers();
    const events: PrinterEvent[] = [];
    const replay = createPrinterReplay({
      messages: [
        report('2026-12-17T10:00:00.000Z', 'IDLE'),
        request('2026-12-17T10:00:00.500Z'),
        report('2026-12-17T10:00:01.000Z', 'RUNNING'),
        report('2026-12-17T10:00:01.000Z', 'PAUSE'),
      ],
      onEvent: (event) => events.push(event),
      speed: 2,
      now: () => new Date('2026-12-17T12:00:00.000Z'),
      timers: clock.timers,
    });
    const kinds = () =>
      events.map((event) => (event.type === 'message' ? JSON.stringify(event.payload) : event.type));

    replay.start();
    expect(kinds()).toEqual([
      'connected',
      JSON.stringify({ print: { command: 'push_status', gcode_state: 'IDLE' } }),
    ]);

    clock.advance();
    expect(events.filter((event) => event.type === 'message')).toHaveLength(3);
    expect(events.at(-1)?.type).toBe('disconnected');
    expect(events.every((event) => event.at === '2026-12-17T12:00:00.000Z')).toBe(true);

    clock.advance();
    expect(clock.waits).toEqual([500, LOOP_PAUSE_MS / 2]);
    expect(events.at(-2)?.type).toBe('connected');
  });

  it('stops without anything left waiting', async () => {
    const clock = manualTimers();
    const replay = createPrinterReplay({
      messages: [report('2026-12-17T10:00:00.000Z', 'IDLE'), report('2026-12-17T10:00:01.000Z', 'RUNNING')],
      onEvent: () => undefined,
      timers: clock.timers,
    });

    replay.start();
    expect(clock.pending).not.toBeNull();
    await replay.stop();
    expect(clock.pending).toBeNull();
  });

  it('gives snapshots named as a replay, with the state of the recording', () => {
    const clock = manualTimers();
    const store = createPrinterStateStore({ kind: 'replay', startedAt: '2026-12-17T09:00:00Z' });
    const service = createPrinterService({
      source: store,
      plate: () => ({ state: 'unknown', since: '2026-12-17T09:00:00Z', type: null }),
    });
    const replay = createPrinterReplay({
      messages: readRecording(join(FIXTURES, recordingFile('print-ams'))),
      onEvent: store.handle,
      timers: clock.timers,
    });

    replay.start();
    const states = new Set<string>();
    for (let i = 0; i < 1000 && store.state().connection.reachable; i += 1) {
      clock.advance();
      states.add(service.snapshot().state);
    }
    const snapshot = service.snapshot();

    expect(PrinterSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.source).toBe('replay');
    expect(states).toEqual(new Set(['finished', 'printing', 'unknown']));
    expect(snapshot.firmware.printer).toBe('01.03.00.00');
  });
});
