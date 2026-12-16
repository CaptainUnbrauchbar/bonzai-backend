import { describe, expect, it } from 'vitest';
import {
  createPrinterSimulation,
  cycleFails,
  SIMULATION_TIMELINE as T,
  simulatedReading,
} from '../../src/adapters/printer/simulation.ts';
import { PrinterReadingSchema } from '../../src/shared/printer.ts';

const START = Date.parse('2026-12-16T12:00:00Z');
const at = (ms: number) => simulatedReading(START, ms);
const iso = (ms: number) => new Date(START + ms).toISOString().replace('.000Z', 'Z');

describe('the printer simulation', () => {
  it('gives a valid reading at every second of two cycles', () => {
    for (let ms = 0; ms < 2 * T.cycle; ms += 1000) {
      const result = PrinterReadingSchema.safeParse(at(ms));
      expect(result.success, `at ${ms} ms: ${result.error?.message}`).toBe(true);
    }
  });

  it('walks idle → preparing → printing → paused → printing → finished in the first cycle', () => {
    const states = [0, T.preparing, T.printing, T.pause, T.resume, T.finished].map(
      (ms) => at(ms + 1000).state,
    );

    expect(states).toEqual(['idle', 'preparing', 'printing', 'paused', 'printing', 'finished']);
  });

  it('has no job while idle and keeps the finished one afterwards', () => {
    expect(at(1000).job).toBeNull();
    expect(at(T.finished + 1000).job).toMatchObject({
      name: 'bracket',
      plate: 1,
      progress_percent: 100,
      layer_current: 120,
      layer_total: 120,
      remaining_minutes: 0,
      started_at: iso(T.preparing),
    });
  });

  it('counts progress and layers up while printing and holds them during the pause', () => {
    const early = at(T.printing + 30_000).job;
    const beforePause = at(T.pause).job;
    const inPause = at(T.resume - 1000).job;
    const late = at(T.finished - 10_000).job;

    expect(early?.progress_percent).toBeGreaterThan(0);
    expect(beforePause?.progress_percent).toBeGreaterThan(early?.progress_percent ?? 100);
    expect(inPause?.progress_percent).toBe(beforePause?.progress_percent);
    expect(late?.progress_percent).toBeGreaterThan(inPause?.progress_percent ?? 100);
    expect(late?.layer_current).toBeGreaterThan(early?.layer_current ?? Infinity);
    expect(late?.remaining_minutes).toBeLessThan(early?.remaining_minutes ?? 0);
  });

  it('heats up while preparing and cools down after the print', () => {
    const cold = at(1000).temperatures;
    const hot = at(T.printing + 5000).temperatures;
    const cooling = at(T.finished + 30_000).temperatures;

    expect(cold.nozzle).toEqual({ current: 22, target: 0 });
    expect(hot.nozzle.target).toBe(220);
    expect(hot.nozzle.current).toBeGreaterThan(210);
    expect(hot.bed.target).toBe(55);
    expect(cooling.nozzle.target).toBe(0);
    expect(cooling.nozzle.current).toBeLessThan(220);
    expect(cooling.nozzle.current).toBeGreaterThan(22);
  });

  it('opens the door during the pause and feeds from slot 0 while printing', () => {
    expect(at(T.pause + 1000).door_open).toBe(true);
    expect(at(T.printing + 1000).door_open).toBe(false);
    expect(at(T.printing + 1000).ams[0]?.trays[0]?.in_use).toBe(true);
    expect(at(1000).ams[0]?.trays.some((tray) => tray.in_use)).toBe(false);
  });

  it('shows a spool without a Bambu tag with an unknown remainder, and an empty slot', () => {
    const trays = at(1000).ams[0]?.trays ?? [];

    expect(trays[1]).toMatchObject({ present: true, bambu_spool: false, remain_percent: null });
    expect(trays[3]).toMatchObject({ present: false, material: null, color_hex: null });
  });

  it('loses the printer at the end of a cycle, keeps the last values and says since when', () => {
    const before = at(T.unreachable - 1);
    const lost = at(T.unreachable + 10_000);

    expect(lost.connection).toEqual({
      reachable: false,
      since: iso(T.unreachable),
      last_report_at: iso(T.unreachable),
    });
    expect(lost.state).toBe('unknown');
    expect(lost.job).toEqual(before.job);
    expect(before.connection).toMatchObject({ reachable: true, since: iso(0) });
  });

  it('is reachable again with the next cycle', () => {
    expect(at(T.cycle + 1000).connection).toMatchObject({ reachable: true, since: iso(T.cycle) });
    expect(at(T.cycle + 1000).state).toBe('idle');
  });

  it('ends every second cycle in a failed print that keeps its progress', () => {
    expect(cycleFails(0)).toBe(false);
    expect(cycleFails(1)).toBe(true);

    const failed = at(T.cycle + T.failure + 1000);
    expect(failed.state).toBe('failed');
    expect(failed.job?.name).toBe('cable clip');
    expect(failed.job?.progress_percent).toBeGreaterThan(0);
    expect(failed.job?.progress_percent).toBeLessThan(100);
    expect(failed.temperatures.nozzle.target).toBe(0);
  });

  it('follows the clock it is given and names itself a simulation', () => {
    let now = START;
    const source = createPrinterSimulation({ now: () => new Date(now) });

    expect(source.kind).toBe('simulation');
    expect(source.current().state).toBe('idle');
    now += T.printing + 1000;
    expect(source.current().state).toBe('printing');
  });
});
