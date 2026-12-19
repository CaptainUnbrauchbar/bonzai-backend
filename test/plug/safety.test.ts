import { describe, expect, it } from 'vitest';
import {
  autoOffHolds,
  offBlock,
  offHold,
  offWarnings,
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
      updating: values.updating ?? null,
    },
    plug: values.plug ?? plugAt(13.2),
  };
}

/** Out of sight for long: no temperatures that count. */
const away = { inSight: false, nozzleC: null, bedC: null, lastReportAgoMs: null };

const warn = (values: Parameters<typeof input>[0] = {}) => offWarnings(input(values));
const hold = (values: Parameters<typeof input>[0] = {}) => offHold(input(values));

describe('the hints and the hold of a person’s off (the owner’s rule of 2026-12-19)', () => {
  it('nothing to warn about, a normal hold: a cold idle printer in sight without a job', () => {
    expect(warn()).toEqual([]);
    expect(warn({ state: 'finished' })).toEqual([]);
    expect(warn({ state: 'failed', nozzleC: 50, bedC: 45 })).toEqual([]);
    // In sight the printer's own word counts: no minimum of the plug's reports.
    expect(warn({ plug: plugAt(13.2, 1) })).toEqual([]);
    expect(warn({ plug: { state: null, maxPowerW: null, reports: 0 } })).toEqual([]);
    expect(hold()).toBe('normal');
  });

  it.each(['preparing', 'printing', 'paused'] as const)(
    'the printer %s: off_printing, emergency',
    (state) => {
      expect(warn({ state })).toEqual(['off_printing']);
      expect(hold({ state })).toBe('emergency');
    },
  );

  it.each(['UPLOADING', 'STARTING', 'PRINTING', 'PAUSED'] as const)(
    'a queue job %s: off_job_active, emergency, whatever the printer shows',
    (status) => {
      expect(warn({ activeJob: status })).toEqual(['off_job_active']);
      expect(hold({ activeJob: status })).toBe('emergency');
      expect(hold({ activeJob: status, ...away, plug: plugAt(5) })).toBe('emergency');
    },
  );

  it('hot: off_hot, a normal hold', () => {
    expect(warn({ nozzleC: 50.5 })).toEqual(['off_hot']);
    expect(warn({ bedC: 45.5 })).toEqual(['off_hot']);
    expect(hold({ nozzleC: 220, bedC: 60 })).toBe('normal');
  });

  it('in sight above 60 W in the last 3 minutes: off_power_high, a normal hold (the printer says it does not print)', () => {
    expect(warn({ plug: plugAt(60) })).toEqual([]);
    expect(warn({ plug: plugAt(61) })).toEqual(['off_power_high']);
    expect(hold({ plug: plugAt(150) })).toBe('normal');
  });

  it('out of sight above 60 W in the last 3 minutes: off_power_high, emergency (it may be printing)', () => {
    expect(warn({ ...away, plug: plugAt(60.5) })).toEqual(['off_power_high']);
    expect(hold({ ...away, plug: plugAt(60.5) })).toBe('emergency');
    expect(hold({ ...away, plug: plugAt(150, 2) })).toBe('emergency');
    expect(hold({ ...away, plug: plugAt(60) })).toBe('normal');
  });

  it('out of sight with fewer than 6 reports: off_unverified, a normal hold', () => {
    expect(warn({ ...away, plug: plugAt(13, 6) })).toEqual([]);
    expect(warn({ ...away, plug: plugAt(13, 5) })).toEqual(['off_unverified']);
    expect(warn({ ...away, plug: plugAt(null) })).toEqual(['off_unverified']);
    expect(hold({ ...away, plug: plugAt(null) })).toBe('normal');
    // A plug that says now that it is off feeds nothing.
    expect(warn({ ...away, plug: { state: 'off', maxPowerW: null, reports: 0 } })).toEqual([]);
  });

  it('out of sight: the last temperatures count for 20 minutes', () => {
    const hot = { inSight: false, nozzleC: 180, bedC: 60 };
    expect(warn({ ...hot, lastReportAgoMs: 19 * 60_000 })).toEqual(['off_hot']);
    expect(warn({ ...hot, lastReportAgoMs: 21 * 60_000 })).toEqual([]);
  });

  it('lists every hint that applies, most important first', () => {
    expect(
      offWarnings({
        activeJob: 'PRINTING',
        printer: { inSight: true, state: 'printing', nozzleC: 220, bedC: 60, lastReportAgoMs: 1000 },
        plug: plugAt(300),
      }),
    ).toEqual(['off_printing', 'off_job_active', 'off_hot', 'off_power_high']);
    // A print from the screen out of sight for 25 min, the bed between heater pulses: the window holds the pulses.
    expect(
      offHold({
        activeJob: null,
        printer: { inSight: false, state: 'printing', nozzleC: 220, bedC: 60, lastReportAgoMs: 25 * 60_000 },
        plug: { state: 'on', maxPowerW: 310, reports: 18 },
      }),
    ).toBe('emergency');
  });

  it('reads the printer from its reading: in sight only while reachable and reporting', () => {
    expect(printerForSafety(reading({ nowMs: NOW }), NOW)).toEqual({
      inSight: true,
      state: 'idle',
      nozzleC: 28,
      bedC: 25,
      lastReportAgoMs: 1000,
      updating: null,
    });
    expect(printerForSafety(reading({ nowMs: NOW, updating: true }), NOW).updating).toBe(true);
    expect(printerForSafety(reading({ nowMs: NOW, lastReportAgoMs: 31_000 }), NOW).inSight).toBe(false);
    expect(printerForSafety(reading({ nowMs: NOW, reachable: false }), NOW).inSight).toBe(false);
    expect(printerForSafety(reading({ nowMs: NOW, state: 'unknown' }), NOW).inSight).toBe(false);
    expect(printerForSafety(reading({ nowMs: NOW, lastReportAgoMs: null }), NOW)).toMatchObject({
      inSight: false,
      lastReportAgoMs: null,
    });
  });
});

describe('the refusal during a firmware update', () => {
  const block = (values: Parameters<typeof input>[0] = {}) => offBlock(input(values));

  it('refuses while the printer in sight reports an update, whatever else it does', () => {
    expect(block({ updating: true })).toBe('off_updating');
    expect(block({ updating: true, state: 'printing' })).toBe('off_updating');
    expect(block({ updating: true, activeJob: 'PRINTING', plug: plugAt(150) })).toBe('off_updating');
  });

  it('allows when no update runs or none is known', () => {
    expect(block({ updating: false })).toBeNull();
    expect(block({ updating: null })).toBeNull();
    expect(block()).toBeNull();
    expect(block({ state: 'printing' })).toBeNull();
  });

  it('out of sight: an update last reported as running still counts for 30 minutes after the last report', () => {
    const gone = { inSight: false, updating: true };
    expect(block({ ...gone, lastReportAgoMs: 40_000 })).toBe('off_updating');
    expect(block({ ...gone, lastReportAgoMs: 29 * 60_000 })).toBe('off_updating');
    expect(block({ ...gone, lastReportAgoMs: 31 * 60_000 })).toBeNull();
    expect(block({ ...gone, lastReportAgoMs: null })).toBeNull();
    expect(block({ inSight: false, updating: null, lastReportAgoMs: 40_000 })).toBeNull();
    expect(block({ inSight: false, updating: false, lastReportAgoMs: 40_000 })).toBeNull();
  });

  it('is no hint and changes neither the hints nor the hold (the emergency stop stays as it was)', () => {
    expect(warn({ updating: true })).toEqual([]);
    expect(hold({ updating: true })).toBe('normal');
    expect(hold({ updating: true, state: 'printing' })).toBe('emergency');
  });

  it('keeps the automatic off away', () => {
    const base = { ...input({ updating: true }), releasedWaiting: false };
    expect(autoOffHolds(base)).toBe(false);
    expect(autoOffHolds({ ...base, printer: { ...base.printer, updating: false } })).toBe(true);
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
