import { describe, expect, it } from 'vitest';
import { simulatedReading, SIMULATION_TIMELINE } from '../../src/adapters/printer/simulation.ts';
import { decodeStatus, namedAirductMode, namedStage, STAGES } from '../../src/services/printer/model.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { emptyReading, type PrinterStateSource } from '../../src/services/printer/source.ts';
import { initialPrinterState, readingOf, reducePrinterState } from '../../src/services/printer/state.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { LANGUAGES } from '../../src/shared/i18n/core.ts';
import {
  PRINTER_STAGES,
  PrinterReadingSchema,
  PrinterSnapshotSchema,
  type PrinterReading,
} from '../../src/shared/printer.ts';
import { replay, stepAt } from './recordings.ts';

// The stage, the fans and the air duct's mode (snapshot-completion) against the recordings of spike B
// (test/fixtures/printer; times are the UTC time of day). Which raw field feeds each value: src/services/printer/model.ts.

const fans = (part_cooling_percent: number, chamber_percent: number, heatbreak_percent: number) => ({
  part_cooling_percent,
  chamber_percent,
  heatbreak_percent,
});

describe('the stage, the fans and the air duct from recorded reports', () => {
  it.each([
    // label, time, state, stage code, stage name, fans (part cooling, chamber, heat break)
    ['session', '22:10:20', 'finished', -1, 'none', fans(0, 0, 0)],
    ['print-ams', '22:29:20', 'printing', 13, 'homing_toolhead', fans(0, 50, 90)],
    ['print-ams', '22:30:13', 'printing', 11, 'identifying_build_plate_type', fans(0, 50, 100)],
    ['print-ams', '22:31:00', 'printing', 4, 'changing_filament', fans(0, 50, 100)],
    ['print-ams', '22:32:18', 'printing', 8, 'calibrating_extrusion', fans(40, 50, 100)],
    ['print-ams', '22:33:00', 'printing', 14, 'cleaning_nozzle_tip', fans(100, 50, 100)],
    ['print-ams', '22:35:50', 'printing', 3, 'sweeping_xy_mech_mode', fans(0, 50, 100)],
    ['print-ams', '22:35:56', 'printing', 54, 'waiting_for_heatbed_temperature', fans(0, 50, 100)],
    ['print-ams', '22:36:20', 'printing', 1, 'auto_bed_leveling', fans(0, 50, 100)],
    ['print-ams', '22:37:20', 'printing', 7, 'heating_hotend', fans(0, 50, 100)],
    ['print-ams', '22:37:40', 'printing', 51, 'print_calibration_lines', fans(0, 50, 100)],
    ['print-ams', '22:40:00', 'printing', 0, 'printing', fans(40, 0, 100)],
    ['print-ams', '22:50:00', 'finished', -1, 'none', fans(0, 0, 100)],
    ['pause-resume-stop', '23:13:14', 'printing', 2, 'heatbed_preheating', fans(0, 0, 0)],
    ['pause-resume-stop', '23:21:40', 'paused', 0, 'printing', fans(0, 0, 100)],
    ['print-external', '00:27:00', 'printing', 66, 'purifying_chamber_air', fans(0, 100, 100)],
  ] as const)('%s at %s: %s, stage %i (%s)', (label, time, state, code, name, expected) => {
    const reading = stepAt(replay(label), time).reading;

    expect(reading.state).toBe(state);
    expect(reading.stage).toEqual({ code, name });
    expect(reading.fans).toEqual(expected);
    // The recordings show only mode 1, in every report, and nothing in them says what it means.
    expect(reading.airduct_mode).toEqual({ code: 1, name: 'unknown' });
  });

  it('walks through the stages of a whole print from the AMS in order', () => {
    const names = replay('print-ams').map((step) => step.reading.stage?.name);

    expect(names.filter((name, i) => i === 0 || names[i - 1] !== name)).toEqual([
      'none',
      'homing_toolhead',
      'identifying_build_plate_type',
      'changing_filament',
      'calibrating_extrusion',
      'cleaning_nozzle_tip',
      'sweeping_xy_mech_mode',
      'waiting_for_heatbed_temperature',
      'auto_bed_leveling',
      'homing_toolhead',
      'heating_hotend',
      'print_calibration_lines',
      'printing',
      'none',
    ]);
  });

  it('ends a print from the external spool with the air purification', () => {
    const names = replay('print-external').map((step) => step.reading.stage?.name);
    const sequence = names.filter((name, i) => i === 0 || names[i - 1] !== name);

    expect(sequence.slice(-3)).toEqual(['printing', 'purifying_chamber_air', 'none']);
    expect(sequence).not.toContain('unknown');
  });

  it('names every stage number of the recordings, so none is unknown', () => {
    for (const label of ['session', 'print-ams', 'pause-resume-stop', 'plate-check', 'print-external']) {
      expect(replay(label).every((step) => step.reading.stage?.name !== 'unknown')).toBe(true);
    }
  });

  it('runs the chamber fan only while preparing and purifying, never while the layers print', () => {
    for (const label of ['print-ams', 'print-external', 'pause-resume-stop']) {
      const printing = replay(label).filter((step) => step.reading.stage?.name === 'printing');
      const first = Date.parse(printing[0]?.t ?? '');
      // It still reports 50 % for the first seconds of the first layer, then off until the print ends.
      const later = printing.filter((step) => Date.parse(step.t) - first > 5000);

      expect(later.length, label).toBeGreaterThan(80);
      expect(
        later.every((step) => step.reading.fans?.chamber_percent === 0),
        label,
      ).toBe(true);
    }
  });
});

describe('decoding the fields', () => {
  it('leaves out what a report does not carry', () => {
    const status = decodeStatus({ gcode_state: 'IDLE' });
    expect([status.stage, status.fans, status.airduct_mode]).toEqual([null, null, null]);

    let state = reducePrinterState(initialPrinterState(null), {
      type: 'connected',
      at: '2026-12-18T10:00:00Z',
    });
    state = reducePrinterState(state, {
      type: 'message',
      at: '2026-12-18T10:00:01Z',
      payload: { print: { command: 'push_status', gcode_state: 'IDLE' } },
    });
    const reading = readingOf(state);
    expect([reading.stage, reading.fans, reading.airduct_mode]).toEqual([null, null, null]);
    expect(PrinterReadingSchema.safeParse(reading).success).toBe(true);
  });

  it('accepts a reading of an older source without the new fields', () => {
    expect(PrinterReadingSchema.safeParse(emptyReading('2026-12-18T10:00:00Z')).success).toBe(true);
  });

  it('keeps an unknown stage and mode with their numbers', () => {
    expect(namedStage(decodeStatus({ stg_cur: 99 }).stage)).toEqual({ code: 99, name: 'unknown' });
    expect(namedStage(decodeStatus({ stg_cur: '255' }).stage)).toEqual({ code: 255, name: 'unknown' });
    expect(namedAirductMode(decodeStatus({ device: { airduct: { modeCur: 2 } } }).airduct_mode)).toEqual({
      code: 2,
      name: 'unknown',
    });
    // ha-bambulab's names (0 cooling, 1 heating) wait for a comparison with the printer's screen.
    expect(namedAirductMode(0)).toEqual({ code: 0, name: 'unknown' });
    expect(namedAirductMode(1)).toEqual({ code: 1, name: 'unknown' });
  });

  it('reports the heat break fan in steps of 10 %, so its wobble between step 14 and 15 does not show', () => {
    const heatbreak = (step: string) => decodeStatus({ heatbreak_fan_speed: step }).fans?.heatbreak_percent;
    expect(['0', '1', '3', '13', '14', '15'].map(heatbreak)).toEqual([0, 10, 20, 90, 100, 100]);

    let changes = 0;
    for (const label of ['print-ams', 'print-external', 'pause-resume-stop']) {
      const values = replay(label).map((step) => step.reading.fans?.heatbreak_percent);
      changes += values.filter((value, i) => i > 0 && value !== values[i - 1]).length;
    }
    // Before: the value changed with every wobble, hundreds of times in these three recordings.
    expect(changes).toBeLessThan(30);
  });

  it('takes the fans from the air duct parts, else from the steps of the older fields', () => {
    const parts = [
      { id: 16, func: 0, state: 60, tar_state: 60 },
      { id: 32, func: 8, state: 100, tar_state: 100 },
    ];
    expect(
      decodeStatus({
        cooling_fan_speed: '9',
        big_fan2_speed: '14',
        heatbreak_fan_speed: '15',
        device: { airduct: { parts } },
      }).fans,
    ).toEqual(fans(60, 100, 100));
    expect(
      decodeStatus({ cooling_fan_speed: '15', big_fan2_speed: '7', heatbreak_fan_speed: '0' }).fans,
    ).toEqual(fans(100, 47, 0));
    // A state out of range falls back to the step; a step out of range is not known.
    expect(
      decodeStatus({
        cooling_fan_speed: '16',
        big_fan2_speed: '3',
        device: { airduct: { parts: [{ id: 32, state: 150 }] } },
      }).fans,
    ).toEqual({ part_cooling_percent: null, chamber_percent: 20, heatbreak_percent: null });
  });
});

describe('the stage and the mode in words', () => {
  const sourceOf = (reading: PrinterReading): PrinterStateSource => ({
    kind: 'printer',
    current: () => reading,
  });

  it('has a text in every language for every named stage and mode', () => {
    for (const language of LANGUAGES) {
      const texts = API_MESSAGES[language].printer;
      for (const name of PRINTER_STAGES.filter((stage) => stage !== 'unknown')) {
        expect(texts.stages[name], `${language} ${name}`).toMatch(/\S/);
      }
      expect(Object.keys(texts.airductModes).sort()).toEqual(['cooling', 'heating']);
    }
    // Every stage number the model names has a name the schema knows.
    expect([...STAGES.values()].every((name) => (PRINTER_STAGES as readonly string[]).includes(name))).toBe(
      true,
    );
  });

  it('labels the stage and the mode in the language of the reader', () => {
    const reading = stepAt(replay('print-ams'), '22:37:20').reading;
    const service = createPrinterService({
      source: sourceOf(reading),
      plate: () => ({ state: 'unknown', since: '2026-12-16T22:00:00Z', type: null }),
    });

    const en = service.snapshot('en');
    expect(en.stage).toEqual({
      code: 7,
      name: 'heating_hotend',
      phase: 'preparing',
      phase_label: 'Preparing',
      label: 'Heating the nozzle',
    });
    expect(en.airduct_mode).toEqual({ code: 1, name: 'unknown', label: 'Unknown mode (1)' });
    expect(service.snapshot('de').airduct_mode?.label).toBe('Unbekannter Modus (1)');
    expect(service.snapshot('de').stage?.label).toBe('Düse aufheizen');
    expect(PrinterSnapshotSchema.safeParse(en).success).toBe(true);
  });

  it('shows an unknown stage and mode with their numbers, never drops them', () => {
    const reading = {
      ...emptyReading('2026-12-18T10:00:00Z'),
      stage: { code: 99, name: 'unknown' as const },
      airduct_mode: { code: 2, name: 'unknown' as const },
    };
    const service = createPrinterService({
      source: sourceOf(reading),
      plate: () => ({ state: 'unknown', since: '2026-12-18T10:00:00Z', type: null }),
    });

    expect(service.snapshot('en').stage?.label).toBe('Unknown stage (99)');
    expect(service.snapshot('de').stage?.label).toBe('Unbekannter Schritt (99)');
    expect(service.snapshot('en').airduct_mode?.label).toBe('Unknown mode (2)');
    expect(service.snapshot('de').airduct_mode?.label).toBe('Unbekannter Modus (2)');
  });

  it('gives no stage text without a stage', () => {
    const service = createPrinterService({
      source: sourceOf(emptyReading('2026-12-18T10:00:00Z')),
      plate: () => ({ state: 'unknown', since: '2026-12-18T10:00:00Z', type: null }),
    });
    expect([service.snapshot().stage, service.snapshot().airduct_mode]).toEqual([null, null]);
  });
});

describe('the simulation', () => {
  const T = SIMULATION_TIMELINE;
  const start = Date.parse('2026-12-18T10:00:00Z');

  it('gives a stage, the fans and the air duct in every phase', () => {
    const at = (ms: number) => simulatedReading(start, ms);

    expect(at(0).stage?.name).toBe('none');
    expect(at(T.preparing + 1000).stage?.name).toBe('homing_toolhead');
    expect(at(T.printing - 1000)).toMatchObject({
      stage: { name: 'heating_hotend' },
      fans: { chamber_percent: 50 },
    });
    expect(at(T.printing + 1000)).toMatchObject({
      stage: { code: 0, name: 'printing' },
      fans: { part_cooling_percent: 60 },
    });
    expect(at(T.pause + 1000).stage?.name).toBe('printing');
    expect(at(T.finished + 1000).stage?.name).toBe('none');
    expect(at(0).airduct_mode).toEqual({ code: 1, name: 'unknown' });
    for (const ms of [0, T.preparing + 1000, T.printing + 1000, T.finished + 1000]) {
      expect(PrinterReadingSchema.safeParse(at(ms)).success).toBe(true);
    }
  });
});
