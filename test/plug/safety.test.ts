import { describe, expect, it } from 'vitest';
import {
  autoOffHolds,
  offRefusal,
  printerForSafety,
  type OffSafetyInput,
} from '../../src/services/plug/safety.ts';
import { reading } from './fixtures.ts';

const NOW = Date.parse('2026-12-18T14:00:00Z');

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
    plug: values.plug ?? { state: 'on', powerW: 13.2 },
  };
}

describe('the safety rule of an off', () => {
  it('lets an off go for a cold idle printer in sight without a job', () => {
    expect(offRefusal(input())).toBeNull();
    expect(offRefusal(input({ state: 'finished' }))).toBeNull();
    expect(offRefusal(input({ state: 'failed', nozzleC: 50, bedC: 45 }))).toBeNull();
  });

  it.each(['UPLOADING', 'STARTING', 'PRINTING', 'PAUSED'] as const)(
    'refuses while a queue job is %s, whatever the printer shows',
    (status) => {
      expect(offRefusal(input({ activeJob: status }))).toBe('off_job_active');
      expect(offRefusal(input({ activeJob: status, inSight: false, plug: { state: 'on', powerW: 5 } }))).toBe(
        'off_job_active',
      );
    },
  );

  it.each(['preparing', 'printing', 'paused'] as const)('refuses while the printer is %s', (state) => {
    expect(offRefusal(input({ state }))).toBe('off_printing');
  });

  it('refuses while the nozzle is above 50 °C or the bed above 45 °C', () => {
    expect(offRefusal(input({ nozzleC: 50.5 }))).toBe('off_hot');
    expect(offRefusal(input({ bedC: 45.5 }))).toBe('off_hot');
  });

  it('out of sight: the last temperatures count for 20 minutes, then the plug’s power decides', () => {
    const hot = { inSight: false, nozzleC: 180, bedC: 60 };
    expect(offRefusal(input({ ...hot, lastReportAgoMs: 19 * 60_000 }))).toBe('off_hot');
    expect(offRefusal(input({ ...hot, lastReportAgoMs: 21 * 60_000 }))).toBeNull();
    expect(
      offRefusal(input({ ...hot, lastReportAgoMs: 21 * 60_000, plug: { state: 'on', powerW: 140 } })),
    ).toBe('off_power_high');
  });

  it('out of sight: refuses above 60 W and without a fresh power value', () => {
    const away = { inSight: false, nozzleC: null, bedC: null, lastReportAgoMs: null };
    expect(offRefusal(input({ ...away, plug: { state: 'on', powerW: 60 } }))).toBeNull();
    expect(offRefusal(input({ ...away, plug: { state: 'on', powerW: 60.5 } }))).toBe('off_power_high');
    expect(offRefusal(input({ ...away, plug: { state: 'on', powerW: null } }))).toBe('off_unverified');
    expect(offRefusal(input({ ...away, plug: { state: null, powerW: null } }))).toBe('off_unverified');
  });

  it('in sight without temperatures: as out of sight', () => {
    expect(offRefusal(input({ nozzleC: null, plug: { state: 'on', powerW: 100 } }))).toBe('off_power_high');
    expect(offRefusal(input({ nozzleC: null, plug: { state: 'on', powerW: 12 } }))).toBeNull();
  });

  it('a plug that is off already may be switched off again', () => {
    expect(
      offRefusal(input({ inSight: false, nozzleC: null, bedC: null, plug: { state: 'off', powerW: null } })),
    ).toBeNull();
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
    expect(autoOffHolds({ ...base, plug: { state: 'off', powerW: 0 } })).toBe(false);
    expect(autoOffHolds({ ...base, plug: { state: null, powerW: null } })).toBe(false);
  });
});
