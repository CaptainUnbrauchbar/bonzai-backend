import { describe, expect, it } from 'vitest';
import {
  autoOffHolds,
  offRefusal,
  printerForSafety,
  type OffSafetyInput,
} from '../../src/services/plug/safety.ts';
import { reading } from './fixtures.ts';

const NOW = Date.parse('2026-12-18T14:00:00Z');

/** A plug on, whose last 3 minutes of reports (18 of them) never went above `maxW`. */
const plugAt = (maxW: number | null, reports = 18): OffSafetyInput['plug'] => ({
  state: 'on',
  maxPowerW: maxW,
  reports: maxW === null ? 0 : reports,
});

/** A cold idle printer in sight, no job, the plug on at 13 W: an `off` may go. */
function input(values: Partial<OffSafetyInput['printer']> & Partial<OffSafetyInput> = {}): OffSafetyInput {
  return {
    activeJob: values.activeJob ?? null,
    printer: {
      inSight: values.inSight ?? true,
      state: values.state ?? 'idle',
      nozzleC: values.nozzleC === undefined ? 28 : values.nozzleC,
      bedC: values.bedC === undefined ? 25 : values.bedC,
      lastReportAgoMs: values.lastReportAgoMs === undefined ? 1000 : values.lastReportAgoMs,
    },
    plug: values.plug ?? plugAt(13.2),
  };
}

/** Out of sight for long: no temperatures that count. */
const away = { inSight: false, nozzleC: null, bedC: null, lastReportAgoMs: null };

describe('the safety rule of an off', () => {
  it('lets an off go for a cold idle printer in sight without a job', () => {
    expect(offRefusal(input())).toBeNull();
    expect(offRefusal(input({ state: 'finished' }))).toBeNull();
    expect(offRefusal(input({ state: 'failed', nozzleC: 50, bedC: 45 }))).toBeNull();
    // In sight the printer's own word counts: no minimum of the plug's reports.
    expect(offRefusal(input({ plug: plugAt(13.2, 1) }))).toBeNull();
    expect(offRefusal(input({ plug: { state: null, maxPowerW: null, reports: 0 } }))).toBeNull();
  });

  it.each(['UPLOADING', 'STARTING', 'PRINTING', 'PAUSED'] as const)(
    'refuses while a queue job is %s, whatever the printer shows',
    (status) => {
      expect(offRefusal(input({ activeJob: status }))).toBe('off_job_active');
      expect(offRefusal(input({ activeJob: status, ...away, plug: plugAt(5) }))).toBe('off_job_active');
    },
  );

  it.each(['preparing', 'printing', 'paused'] as const)('refuses while the printer is %s', (state) => {
    expect(offRefusal(input({ state }))).toBe('off_printing');
  });

  it('refuses while the nozzle is above 50 °C or the bed above 45 °C', () => {
    expect(offRefusal(input({ nozzleC: 50.5 }))).toBe('off_hot');
    expect(offRefusal(input({ bedC: 45.5 }))).toBe('off_hot');
  });

  it('refuses above 60 W in the last 3 minutes with the printer in sight too, as a second guard', () => {
    expect(offRefusal(input({ plug: plugAt(60) }))).toBeNull();
    expect(offRefusal(input({ plug: plugAt(61) }))).toBe('off_power_high');
  });

  it('out of sight: the last temperatures count for 20 minutes, then the plug’s power decides', () => {
    const hot = { inSight: false, nozzleC: 180, bedC: 60 };
    expect(offRefusal(input({ ...hot, lastReportAgoMs: 19 * 60_000 }))).toBe('off_hot');
    expect(offRefusal(input({ ...hot, lastReportAgoMs: 21 * 60_000 }))).toBeNull();
    expect(offRefusal(input({ ...hot, lastReportAgoMs: 21 * 60_000, plug: plugAt(140) }))).toBe(
      'off_power_high',
    );
  });

  it('out of sight: refuses when the highest power of the window is above 60 W, or with fewer than 6 reports', () => {
    expect(offRefusal(input({ ...away, plug: plugAt(60) }))).toBeNull();
    expect(offRefusal(input({ ...away, plug: plugAt(60.5) }))).toBe('off_power_high');
    expect(offRefusal(input({ ...away, plug: plugAt(13, 6) }))).toBeNull();
    expect(offRefusal(input({ ...away, plug: plugAt(13, 5) }))).toBe('off_unverified');
    expect(offRefusal(input({ ...away, plug: plugAt(null) }))).toBe('off_unverified');
    expect(offRefusal(input({ ...away, plug: { state: null, maxPowerW: null, reports: 0 } }))).toBe(
      'off_unverified',
    );
    // Too few reports, but one of them above 60 W: that is the reason.
    expect(offRefusal(input({ ...away, plug: plugAt(150, 2) }))).toBe('off_power_high');
  });

  it('D1 (review): a print from the screen out of sight for 25 min, the bed between heater pulses – refused', () => {
    // The last sample reads 45 W, but the window holds the pulses before it.
    expect(
      offRefusal({
        activeJob: null,
        printer: { inSight: false, state: 'printing', nozzleC: 220, bedC: 60, lastReportAgoMs: 25 * 60_000 },
        plug: { state: 'on', maxPowerW: 310, reports: 18 },
      }),
    ).toBe('off_power_high');
  });

  it('in sight without temperatures: as out of sight', () => {
    expect(offRefusal(input({ nozzleC: null, plug: plugAt(100) }))).toBe('off_power_high');
    expect(offRefusal(input({ nozzleC: null, plug: plugAt(12) }))).toBeNull();
    expect(offRefusal(input({ nozzleC: null, plug: plugAt(12, 3) }))).toBe('off_unverified');
  });

  it('a plug that says it is off may be switched off again', () => {
    expect(offRefusal(input({ ...away, plug: { state: 'off', maxPowerW: null, reports: 0 } }))).toBeNull();
  });

  it('reads the printer from its reading: in sight only while reachable and reporting', () => {
    expect(printerForSafety(reading({ nowMs: NOW }), NOW)).toEqual({
      inSight: true,
      state: 'idle',
      nozzleC: 28,
      bedC: 25,
      lastReportAgoMs: 1000,
    });
    expect(printerForSafety(reading({ nowMs: NOW, lastReportAgoMs: 31_000 }), NOW).inSight).toBe(false);
    expect(printerForSafety(reading({ nowMs: NOW, reachable: false }), NOW).inSight).toBe(false);
    expect(printerForSafety(reading({ nowMs: NOW, state: 'unknown' }), NOW).inSight).toBe(false);
    expect(printerForSafety(reading({ nowMs: NOW, lastReportAgoMs: null }), NOW)).toMatchObject({
      inSight: false,
      lastReportAgoMs: null,
    });
  });
});

describe('the conditions of the automatic off', () => {
  const base = { ...input(), releasedWaiting: false };

  it('hold for a cold printer at rest in sight, without work, with the plug on', () => {
    expect(autoOffHolds(base)).toBe(true);
    expect(autoOffHolds({ ...base, printer: { ...base.printer, state: 'finished' } })).toBe(true);
  });

  it('do not hold with a job active or released and waiting, a working, hot or unseen printer, or the plug off', () => {
    expect(autoOffHolds({ ...base, activeJob: 'PRINTING' })).toBe(false);
    expect(autoOffHolds({ ...base, releasedWaiting: true })).toBe(false);
    expect(autoOffHolds({ ...base, printer: { ...base.printer, state: 'preparing' } })).toBe(false);
    expect(autoOffHolds({ ...base, printer: { ...base.printer, nozzleC: 60 } })).toBe(false);
    expect(autoOffHolds({ ...base, printer: { ...base.printer, bedC: null } })).toBe(false);
    expect(autoOffHolds({ ...base, printer: { ...base.printer, inSight: false } })).toBe(false);
    expect(autoOffHolds({ ...base, printer: { ...base.printer, state: 'unknown' } })).toBe(false);
    expect(autoOffHolds({ ...base, plug: { state: 'off', maxPowerW: 0, reports: 18 } })).toBe(false);
    expect(autoOffHolds({ ...base, plug: { state: null, maxPowerW: null, reports: 0 } })).toBe(false);
    expect(autoOffHolds({ ...base, plug: plugAt(80) })).toBe(false);
  });
});
