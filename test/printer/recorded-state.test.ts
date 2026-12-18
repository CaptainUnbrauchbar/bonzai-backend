import { describe, expect, it } from 'vitest';
import { unpackTemperature } from '../../src/services/printer/model.ts';
import { isObject } from '../../src/services/printer/report.ts';
import { formatPrintErrorCode, PrinterReadingSchema } from '../../src/shared/printer.ts';
import { readRecording, recordingFiles, replay, stateSequence, stepAt } from './recordings.ts';

// The state model against the recordings of spike B (test/fixtures/printer, README there; the timeline of each one is
// in the findings of spike B, spikes/README.md). Times are the UTC time of day of the recording.

describe('the state model on the recordings', () => {
  it.each(recordingFiles())('%s gives a valid reading after every report', (file) => {
    for (const step of replay(file)) {
      const result = PrinterReadingSchema.safeParse(step.reading);
      expect(result.success, `${step.t}: ${result.error?.message}`).toBe(true);
    }
  });

  it('never merges an answer to a command into the state', () => {
    const steps = replay('print-ams');
    const last = steps.at(-1)?.state.report ?? {};

    // `project_file`'s answer carries `param`, `result` and `reason`; a status report has none of them.
    expect([last.param, last.result, last.reason]).toEqual([undefined, undefined, undefined]);
  });

  describe('a print from the AMS (print-ams)', () => {
    const steps = replay('print-ams');

    it('walks finished → printing → finished', () => {
      expect(stateSequence(steps)).toEqual(['finished', 'printing', 'finished']);
    });

    it('knows the print, its plate and when it began', () => {
      const running = stepAt(steps, '22:40:00').reading;
      const firstRunning = steps.find((step) => step.reading.state === 'printing');

      expect(running.job).toMatchObject({ name: 'FILE-2', plate: 1, started_at: firstRunning?.t });
      expect(running.job?.progress_percent).toBeGreaterThan(30);
      expect(running.job?.layer_total).toBeGreaterThan(0);
      expect(stepAt(steps, '22:50:00').reading.job).toMatchObject({ name: 'FILE-2', progress_percent: 100 });
    });

    it('feeds from AMS slot 0 while printing and from nothing afterwards', () => {
      const trays = stepAt(steps, '22:40:00').reading.ams[0]?.trays ?? [];

      expect(trays.map((tray) => tray.in_use)).toEqual([true, false, false, false]);
      expect(stepAt(steps, '22:50:00').reading.ams[0]?.trays.some((tray) => tray.in_use)).toBe(false);
    });

    it('sees the door open for a few seconds after the print', () => {
      expect(stepAt(steps, '22:44:07').reading.door_open).toBe(true);
      expect(stepAt(steps, '22:44:11').reading.door_open).toBe(false);
      expect(stepAt(steps, '22:40:00').reading.door_open).toBe(false);
    });

    it('reads stick, its space and the firmware', () => {
      const reading = stepAt(steps, '22:50:00').reading;

      expect(reading.usb_stick).toBe(true);
      expect(reading.usb_stick_space?.total_bytes).toBe(120112000 * 1024);
      expect(reading.usb_stick_space?.free_bytes).toBeLessThan(reading.usb_stick_space?.total_bytes ?? 0);
      expect(reading.firmware.printer).toBe('01.03.00.00');
      expect(reading.ams[0]?.firmware).toBe('05.00.22.22');
      expect(reading.firmware.modules).toContainEqual({
        name: 'ahb',
        product: 'Filament Buffer - for P2',
        version: '01.01.16.19',
      });
      expect(JSON.stringify(reading.firmware)).not.toMatch(/SN-|PRINTER-SERIAL/);
    });
  });

  describe('pause, resume and stop (pause-resume-stop)', () => {
    const steps = replay('pause-resume-stop');

    it('walks through every state of a stopped print', () => {
      expect(stateSequence(steps)).toEqual([
        'finished',
        'preparing',
        'printing',
        'paused',
        'printing',
        'failed',
      ]);
    });

    it('keeps the start of the print through the pause and after the stop', () => {
      const started = steps.find((step) => step.reading.state === 'preparing')?.t;

      expect(stepAt(steps, '23:21:40').reading.job?.started_at).toBe(started);
      expect(steps.at(-1)?.reading.job?.started_at).toBe(started);
      expect(steps.at(-1)?.state.status?.print_error).toBe(50348044);
    });

    it('carries an HMS entry for about a minute while printing, then clears it', () => {
      expect(stepAt(steps, '23:19:31').reading.hms).toEqual([]);
      expect(stepAt(steps, '23:19:40').reading.hms).toEqual([
        { code: '0300-9600-0003-0001', severity: 'common' },
      ]);
      expect(stepAt(steps, '23:19:40').reading.state).toBe('printing');
      expect(stepAt(steps, '23:20:30').reading.hms).toEqual([]);
      expect(formatPrintErrorCode(steps.at(-1)?.reading.print_error ?? 0)).toBe('0300-400C');
    });
  });

  describe('a print from the external spool (print-external)', () => {
    const steps = replay('print-external');

    it('feeds from the external spool, not from AMS slot 0, although tray_now says "0"', () => {
      const step = stepAt(steps, '00:20:00');
      const tray0 = step.reading.ams[0]?.trays[0];
      const ams = (step.state.report.ams ?? {}) as { tray_now?: string };

      expect(ams.tray_now).toBe('0');
      expect(tray0?.in_use).toBe(false);
      expect(step.reading.external_spool).toMatchObject({
        present: true,
        in_use: true,
        material: 'PETG',
        bambu_spool: false,
        remain_percent: null,
      });
      expect(step.reading.external_spool?.filament_id).toMatch(/^G[A-Z0-9]+$/);
    });

    it('reports an HMS entry and a print error of its own at each step of loading the external spool', () => {
      const missing = stepAt(steps, '00:07:30').reading;
      const extrude = stepAt(steps, '00:09:12').reading;

      expect(missing.hms).toEqual([{ code: '07FF-2000-0002-0002', severity: 'serious' }]);
      expect(formatPrintErrorCode(missing.print_error ?? 0)).toBe('07FF-C006');
      expect(stepAt(steps, '00:09:00').reading).toMatchObject({ hms: [], print_error: null });
      expect(extrude.hms).toEqual([{ code: '07FF-7000-0002-0003', severity: 'serious' }]);
      expect(formatPrintErrorCode(extrude.print_error ?? 0)).toBe('07FF-8007');
      expect(stepAt(steps, '00:09:30').reading).toMatchObject({ hms: [], print_error: null });
    });

    it('does not claim a spool on the holder before it is loaded', () => {
      expect(stepAt(steps, '00:07:30').reading.external_spool).toMatchObject({
        present: null,
        in_use: false,
      });
    });

    it('stays printing at 64 % in stage 66 while the air is purified, then finishes', () => {
      const purifying = steps.filter((step) => step.state.status?.stage === 66);
      const seconds = (Date.parse(purifying.at(-1)?.t ?? '') - Date.parse(purifying[0]?.t ?? '')) / 1000;

      expect(new Set(purifying.map((step) => step.reading.state))).toEqual(new Set(['printing']));
      expect(new Set(purifying.map((step) => step.reading.job?.progress_percent))).toEqual(new Set([64]));
      expect(seconds).toBeGreaterThan(150);
      expect(steps.at(-1)?.reading.state).toBe('finished');
    });
  });

  describe('spools pushed into slots (slot-insert)', () => {
    const steps = replay('slot-insert');

    it('shows a spool being read as present but without contents, and as being read', () => {
      expect(stepAt(steps, '23:45:20').reading.ams[0]?.trays[1]).toMatchObject({
        present: true,
        material: null,
        bambu_spool: null,
        reading: true,
      });
      // Once read, the flag is gone (it is only present while true).
      expect(stepAt(steps, '23:46:00').reading.ams[0]?.trays[1]).not.toHaveProperty('reading');
    });

    it('reads a third-party spool: no tag, no remaining filament, its filament id', () => {
      expect(stepAt(steps, '23:46:00').reading.ams[0]?.trays[1]).toMatchObject({
        present: true,
        material: 'PCTG',
        bambu_spool: false,
        remain_percent: null,
        filament_id: 'GFG97',
      });
    });

    it('reads a Bambu spool: tag, remaining filament only after the estimation', () => {
      const estimating = stepAt(steps, '23:51:10').reading.ams[0]?.trays[3];
      const done = stepAt(steps, '23:51:30').reading.ams[0]?.trays[3];

      expect(estimating).toMatchObject({ present: true, bambu_spool: true, remain_percent: null });
      expect(done).toMatchObject({
        present: true,
        material: 'PETG',
        name: 'PETG Matte',
        bambu_spool: true,
        remain_percent: 73,
        filament_id: 'GFG03',
        color_hex: '#FFFFFFFF',
      });
    });

    it('clears a pulled slot at once', () => {
      expect(stepAt(steps, '23:50:40').reading.ams[0]?.trays[3]).toMatchObject({
        present: false,
        material: null,
      });
    });
  });

  describe('the plate check (plate-check)', () => {
    it('surfaces the detected plate id and canonical type in the reading', () => {
      const last = replay('plate-check').at(-1);

      expect(last?.state.status?.detected_plate_id).toBe('P0101');
      expect(last?.state.status?.detected_plate_type).toBe('textured_plate');
      expect(last?.reading.detected_plate_id).toBe('P0101');
      expect(last?.reading.detected_plate_type).toBe('textured_plate');
    });
  });

  it('tracks chamber_light, speed_level and filament_changing on real recordings', () => {
    const session = replay('session');
    const lightStates = new Set(session.map((step) => step.reading.chamber_light));
    expect(lightStates.has(true)).toBe(true);
    expect(lightStates.has(false)).toBe(true);
    expect(session[0]?.reading.speed_level).toBe('standard');

    const change = replay('filament-change');
    expect(change.some((step) => step.state.status?.filament_changing === true)).toBe(true);
    expect(change.at(-1)?.state.status?.filament_changing).toBe(false);
  });

  it('decodes the packed temperatures of every report close to the plain fields', () => {
    const heaters = { nozzle: { same: 0, target: 0 }, bed: { same: 0, target: 0 } };
    let reports = 0;
    for (const file of recordingFiles()) {
      for (const line of readRecording(file)) {
        const print = isObject(line.payload) && isObject(line.payload.print) ? line.payload.print : null;
        if (print?.command !== 'push_status') continue;
        reports += 1;
        const device = print.device as {
          extruder: { info: { temp: number }[] };
          bed: { info: { temp: number } };
        };
        const pairs = [
          [
            'nozzle',
            unpackTemperature(device.extruder.info[0]?.temp),
            print.nozzle_temper,
            print.nozzle_target_temper,
          ],
          ['bed', unpackTemperature(device.bed.info.temp), print.bed_temper, print.bed_target_temper],
        ] as const;
        for (const [name, packed, current, target] of pairs) {
          // The two are sampled at slightly different moments: while a heater changes they differ by a few degrees.
          expect(
            Math.abs((packed?.current ?? NaN) - Number(current)),
            `${file} ${line.t}`,
          ).toBeLessThanOrEqual(10);
          if (packed?.current === current) heaters[name].same += 1;
          if (packed?.target === target) heaters[name].target += 1;
        }
      }
    }
    expect(heaters.nozzle.same / reports).toBeGreaterThan(0.95);
    expect(heaters.nozzle.target / reports).toBeGreaterThan(0.99);
    expect(heaters.bed.same / reports).toBeGreaterThan(0.99);
    expect(heaters.bed.target / reports).toBeGreaterThan(0.99);
  });

  it('sends nothing but full status reports in every recording, which the merge handles all the same', () => {
    for (const file of recordingFiles()) {
      for (const line of readRecording(file)) {
        const print = isObject(line.payload) && isObject(line.payload.print) ? line.payload.print : null;
        if (print?.command === 'push_status') expect(Object.keys(print).length, file).toBe(99);
      }
    }
  });
});
