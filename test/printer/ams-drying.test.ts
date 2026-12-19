import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createPrinterSimulation } from '../../src/adapters/printer/simulation.ts';
import { readRecording } from '../../src/adapters/printer/recording.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { decodeDrying, decodeStatus } from '../../src/services/printer/model.ts';
import type { JsonObject } from '../../src/services/printer/report.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { AmsDryingSchema, AmsUnitSchema, PrinterSnapshotSchema } from '../../src/shared/printer.ts';
import { as, testApp } from '../helpers.ts';
import { initialPrinterState, readingOf, reducePrinterState } from '../../src/services/printer/state.ts';
import { recordingFiles, replay } from './recordings.ts';

// What an AMS unit reports about drying and its humidity level. Idle: every report of every recording (`replay`).
// Drying: the unit as the printer reported it while it dried a PETG run (2026-12-19, 01:44 – the to-do
// `ams-drying-ap46`; 12 h at 65 degrees, 685 minutes left), the fields exactly as received.

const dryingUnit: JsonObject = {
  dry_setting: { dry_duration: 12, dry_filament: 'PETG', dry_temperature: 65 },
  dry_sf_reason: [6],
  dry_time: 685,
  humidity: '2',
  humidity_raw: '18',
  id: '0',
  info: '10402023',
  temp: '59.2',
  tray: [{ id: '0', state: 10 }],
};

const idleUnit: JsonObject = {
  dry_setting: { dry_duration: -1, dry_filament: '', dry_temperature: -1 },
  dry_sf_reason: [],
  dry_time: 0,
  humidity: '4',
  humidity_raw: '19',
  id: '0',
  info: '10002003',
  temp: '37.2',
  tray: [{ id: '0', state: 10 }],
};

const unitOf = (unit: JsonObject) =>
  decodeStatus({ gcode_state: 'IDLE', ams: { tray_exist_bits: '0', ams: [unit] } }).ams[0];

describe('the drying of an AMS unit', () => {
  it('is active with its run and the minutes left while the unit dries', () => {
    expect(unitOf(dryingUnit)).toMatchObject({
      humidity_percent: 18,
      humidity_level: 2,
      temperature: 59.2,
      drying: {
        active: true,
        filament: 'PETG',
        temperature_c: 65,
        duration_hours: 12,
        remaining_minutes: 685,
        reason_codes: [6],
      },
    });
  });

  it('is not active with no run in an idle unit: the -1 and the empty filament are unknown', () => {
    expect(unitOf(idleUnit)).toMatchObject({
      humidity_level: 4,
      drying: {
        active: false,
        filament: null,
        temperature_c: null,
        duration_hours: null,
        remaining_minutes: 0,
        reason_codes: [],
      },
    });
  });

  it('is null for a unit that reports none of the fields, and unknown values stay null', () => {
    expect(unitOf({ id: '0', humidity_raw: '20', tray: [] })).toMatchObject({
      drying: null,
      humidity_level: null,
    });
    expect(decodeDrying({ dry_time: 'x', dry_setting: 'y', dry_sf_reason: 7 })).toEqual({
      active: false,
      filament: null,
      temperature_c: null,
      duration_hours: null,
      remaining_minutes: null,
      reason_codes: [],
    });
    expect(decodeDrying({ dry_time: -5 })?.remaining_minutes).toBe(0);
    expect(decodeDrying({ dry_time: '30' })).toMatchObject({ active: true, remaining_minutes: 30 });
    expect(decodeDrying({ dry_sf_reason: [2, 'x', 3] })?.reason_codes).toEqual([2, 3]);
    expect(unitOf({ ...idleUnit, humidity: '0' })?.humidity_level).toBeNull();
    expect(unitOf({ ...idleUnit, humidity: '6' })?.humidity_level).toBeNull();
  });

  it('validates against the schema, with a unit from before the fields too', () => {
    const drying = unitOf(dryingUnit);
    expect(AmsUnitSchema.parse(drying)).toEqual(drying);
    expect(AmsDryingSchema.safeParse({ ...drying?.drying, remaining_minutes: -1 }).success).toBe(false);
    const { drying: _drying, humidity_level: _level, ...old } = drying!;
    expect(AmsUnitSchema.safeParse(old).success).toBe(true);
  });
});

// The reports of the drying recording of 2026-12-19 (test/fixtures/ams-drying, trimmed to the AMS and what the parser
// needs): the start of the recording, the run, its last reports, the idle unit after a gap in the recording.
describe('the drying recording', () => {
  const lines = readRecording(
    join(import.meta.dirname, '..', 'fixtures', 'ams-drying', 'ams-drying.ndjson.gz'),
  );
  const steps = lines.map((line) => {
    const state = reducePrinterState(initialPrinterState(null), {
      type: 'message',
      at: line.t,
      payload: line.payload,
    });
    return { t: line.t, unit: readingOf(state).ams[0] };
  });
  const at = (time: string) => steps.find((step) => step.t.slice(11, 19) === time)?.unit;

  it('shows the run counting down, with its setting, until its last report', () => {
    expect(at('00:44:45')?.drying).toEqual({
      active: true,
      filament: 'PETG',
      temperature_c: 65,
      duration_hours: 12,
      remaining_minutes: 685,
      reason_codes: [6],
    });
    expect(at('00:54:00')).toMatchObject({
      temperature: 60.7,
      drying: { active: true, remaining_minutes: 676 },
    });
    expect(at('01:10:58')?.drying).toMatchObject({ active: true, remaining_minutes: 659 });
    expect(at('01:11:11')).toMatchObject({
      temperature: 63.2,
      drying: { active: true, remaining_minutes: 659 },
    });
  });

  it('shows the unit idle after the run: the countdown 0 and the setting gone, whatever flickers in the reasons', () => {
    for (const time of ['01:24:11', '01:24:21', '01:24:34', '09:02:01', '10:17:57']) {
      expect(at(time)?.drying).toMatchObject({
        active: false,
        filament: null,
        temperature_c: null,
        duration_hours: null,
        remaining_minutes: 0,
      });
    }
    expect(at('01:30:30')?.drying?.reason_codes).toEqual([3]);
    expect(at('01:30:32')?.drying?.reason_codes).toEqual([2]);
    expect(at('01:30:31')?.drying?.reason_codes).toEqual([]);
  });

  it('reads the level as the unit reports it: 1 or 2 in the hot unit at 18 percent, 5 in the cold one at 20', () => {
    expect([at('00:54:00'), at('00:54:13')].map((unit) => unit?.humidity_level)).toEqual([1, 2]);
    expect(at('00:54:00')?.humidity_percent).toBe(18);
    expect(at('09:02:01')).toMatchObject({ humidity_level: 5, humidity_percent: 20 });
    expect(at('01:24:11')).toMatchObject({ humidity_level: 3, humidity_percent: 21 });
  });

  it('has the info bits 0x400000 and 0x20 exactly while the unit dries (the other 13284 reports of the recording agree)', () => {
    const drying = (info: string) => (Number.parseInt(info, 16) & 0x400020) === 0x400020;
    const infos = (unitLines: typeof lines) =>
      unitLines.map((line) => {
        const print = (line.payload as { print: { ams: { ams: { info: string; dry_time: number }[] } } })
          .print;
        const unit = print.ams.ams[0];
        return { info: unit?.info ?? '', dry: (unit?.dry_time ?? 0) > 0 };
      });
    for (const { info, dry } of infos(lines)) expect(drying(info)).toBe(dry);
    expect(infos(lines).filter((x) => x.dry)).toHaveLength(8);
  });
});

describe('the recordings (all idle)', () => {
  it('give every unit in every report an inactive drying and a level from 1 to 5', () => {
    const reasons = new Set<string>();
    let reports = 0;
    for (const file of recordingFiles()) {
      for (const step of replay(file)) {
        for (const unit of step.reading.ams) {
          reports++;
          expect(unit.drying).toMatchObject({
            active: false,
            filament: null,
            temperature_c: null,
            remaining_minutes: 0,
          });
          expect(unit.humidity_level).toBeGreaterThanOrEqual(2);
          expect(unit.humidity_level).toBeLessThanOrEqual(4);
          reasons.add(JSON.stringify(unit.drying?.reason_codes));
        }
      }
    }
    expect(reports).toBeGreaterThan(5000);
    // [3] and [2] come after a print that ended (finished, failed), [] otherwise.
    expect([...reasons].sort()).toEqual(['[2]', '[3]', '[]']);
  });
});

describe('the snapshot', () => {
  it('carries the drying of the simulated unit and stays valid', () => {
    const start = new Date('2026-12-16T12:00:00Z');
    const sim = createSimulatedPrinterControl({
      source: createPrinterSimulation({ now: () => start }),
      plate: () => ({ state: 'unknown', type: null }),
      log: silentLogger,
      now: () => '2026-12-16T12:00:00Z',
    });
    const printer = createPrinterService({
      source: sim.source,
      plate: () => ({ state: 'unknown', since: '2026-12-16T12:00:00Z', type: null }),
      now: () => '2026-12-16T12:00:00Z',
    });
    expect(PrinterSnapshotSchema.parse(printer.snapshot()).ams[0]).toMatchObject({
      humidity_level: 4,
      drying: { active: false },
    });
    sim.slotControls.drying.start(0, { filament: 'PETG', temperature_c: 65, duration_hours: 12 });
    const unit = PrinterSnapshotSchema.parse(printer.snapshot()).ams[0];
    expect(unit).toMatchObject({
      humidity_level: 2,
      temperature: 59,
      drying: {
        active: true,
        filament: 'PETG',
        temperature_c: 65,
        duration_hours: 12,
        remaining_minutes: 720,
      },
    });
    sim.slotControls.drying.stop(0);
    expect(printer.snapshot().ams[0]?.drying?.active).toBe(false);
  });

  it('counts the fake run down with the clock and ends it', () => {
    let nowMs = 0;
    const sim = createSimulatedPrinterControl({
      source: createPrinterSimulation({ now: () => new Date('2026-12-16T12:00:00Z') }),
      plate: () => ({ state: 'unknown', type: null }),
      log: silentLogger,
      now: () => '2026-12-16T12:00:00Z',
      nowMs: () => nowMs,
    });
    sim.slotControls.drying.start(0, { filament: 'PLA', temperature_c: 55, duration_hours: 1 });
    nowMs = 15 * 60_000;
    expect(sim.source.current().ams[0]?.drying?.remaining_minutes).toBe(45);
    nowMs = 61 * 60_000;
    expect(sim.source.current().ams[0]?.drying).toMatchObject({ active: false, remaining_minutes: 0 });
    expect(() =>
      sim.slotControls.drying.start(7, { filament: 'PLA', temperature_c: 55, duration_hours: 1 }),
    ).toThrow();
  });
});

describe('the mock routes', () => {
  const setup = () => {
    const sim = createSimulatedPrinterControl({
      source: createPrinterSimulation({ now: () => new Date('2026-12-16T12:00:00Z') }),
      plate: () => ({ state: 'unknown', type: null }),
      log: silentLogger,
      now: () => '2026-12-16T12:00:00Z',
    });
    const printer = createPrinterService({
      source: sim.source,
      plate: () => ({ state: 'unknown', since: '2026-12-16T12:00:00Z', type: null }),
      now: () => '2026-12-16T12:00:00Z',
    });
    return testApp({}, silentLogger, printer, { control: sim.control, slotMock: sim.slotControls });
  };
  const post = (app: ReturnType<typeof setup>, path: string, role: 'admin' | 'panel', body?: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: as(role, { 'Content-Type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const run = { filament: 'PETG', temperature_c: 65, duration_hours: 12 };

  it('start and stop a fake run that GET /api/printer shows', async () => {
    const app = setup();
    expect(await (await post(app, '/api/ams/mock/0/drying/start', 'admin', run)).json()).toEqual({
      ams_id: 0,
      drying: true,
    });
    const snapshot = PrinterSnapshotSchema.parse(
      await (await app.request('/api/printer', { headers: as('panel') })).json(),
    );
    expect(snapshot.ams[0]?.drying).toMatchObject({ active: true, filament: 'PETG', remaining_minutes: 720 });

    expect(await (await post(app, '/api/ams/mock/0/drying/stop', 'admin')).json()).toEqual({
      ams_id: 0,
      drying: false,
    });
    const after = PrinterSnapshotSchema.parse(
      await (await app.request('/api/printer', { headers: as('panel') })).json(),
    );
    expect(after.ams[0]?.drying?.active).toBe(false);
  });

  it('are for the admin only, refuse a bad run and an unknown unit', async () => {
    const app = setup();
    expect((await post(app, '/api/ams/mock/0/drying/start', 'panel', run)).status).toBe(403);
    expect(
      (await post(app, '/api/ams/mock/0/drying/start', 'admin', { ...run, temperature_c: 400 })).status,
    ).toBe(400);
    expect((await post(app, '/api/ams/mock/2/drying/start', 'admin', run)).status).toBe(404);
  });
});
