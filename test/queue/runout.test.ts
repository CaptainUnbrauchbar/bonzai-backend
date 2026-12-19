// The run-out forecast of a release (to-do `release-runout-prompt`): a job's grams per slot plus those of the jobs
// before it on the same slot, against what is known to be left on the spool.

import { describe, expect, it } from 'vitest';
import type { SpoolRemainingInfo } from '../../src/services/preflight/mapping.ts';
import type { JobStatus } from '../../src/services/queue/machine.ts';
import { forecastRunout, type RunoutJob } from '../../src/services/queue/runout.ts';
import type { FilamentTarget } from '../../src/shared/preflight.ts';
import type { AmsUnit } from '../../src/shared/printer.ts';

const A1: FilamentTarget = { kind: 'ams', unit: 0, slot: 0 };
const A2: FilamentTarget = { kind: 'ams', unit: 0, slot: 1 };
const EXT: FilamentTarget = { kind: 'external' };

/** A job that maps the given grams to the given slots in its last release pre-flight. */
function job(
  id: number,
  status: JobStatus,
  queuePosition: number | null,
  uses: [FilamentTarget, number][],
): RunoutJob {
  return {
    id,
    status,
    queuePosition,
    preflightResult: {
      phase: 'release',
      status: 'passed',
      checked_at: '2026-12-19T10:00:00Z',
      blockers: [],
      warnings: [],
      print_mapping: null,
      filaments: uses.map(([target, grams], index) => ({
        filament_id: index + 1,
        type: 'PLA',
        color_hex: '#FFFFFF',
        used_grams: grams,
        status: 'mapped',
        match_kind: 'auto_exact',
        target,
        candidates: [target],
      })),
    },
  };
}

/** The AMS with Bambu spools in A1 and A2 (1 kg on the tag) at the given fill levels. */
function ams(a1: number | null, a2: number | null = null): AmsUnit[] {
  const tray = (slot: number, remain: number | null) => ({
    slot,
    present: true,
    material: 'PLA',
    name: 'PLA Basic',
    color_hex: '#FFFFFFFF',
    remain_percent: remain,
    bambu_spool: true,
    in_use: false,
    filament_id: 'GFA00',
    nominal_weight_g: 1000,
  });
  return [
    {
      id: 0,
      humidity_percent: 20,
      temperature: 25,
      firmware: '05.00.22.22',
      trays: [tray(0, a1), tray(1, a2)],
    } as AmsUnit,
  ];
}

const copy = (target: FilamentTarget, grams: number): SpoolRemainingInfo => ({
  target,
  remaining_grams: grams,
});

describe('forecastRunout', () => {
  it('counts the jobs queued ahead on the same spool, released or on hold, and not those behind', () => {
    const mine = job(3, 'QUEUED', 3, [[A1, 40]]);
    const open = [
      job(1, 'QUEUED', 1, [[A1, 30]]),
      job(2, 'QUEUED', 2, [[A1, 25]]),
      mine,
      job(4, 'QUEUED', 4, [[A1, 500]]),
    ];
    // 40 + 30 + 25 = 95 > 90 left.
    expect(
      forecastRunout({ job: mine, open, ams: [], spools: [copy(A1, 90)], progressPercent: null }),
    ).toEqual([{ target: A1, remaining_grams: 90, needed_grams: 40, ahead_grams: 55, estimated: false }]);
    // 95 ≤ 100 left: nothing.
    expect(
      forecastRunout({ job: mine, open, ams: [], spools: [copy(A1, 100)], progressPercent: null }),
    ).toEqual([]);
  });

  it('never counts what other spools take', () => {
    const mine = job(2, 'QUEUED', 2, [[A1, 40]]);
    const open = [job(1, 'QUEUED', 1, [[A2, 300]]), mine];
    expect(
      forecastRunout({
        job: mine,
        open,
        ams: [],
        spools: [copy(A1, 50), copy(A2, 10)],
        progressPercent: null,
      }),
    ).toEqual([]);
  });

  it('gives the per-job case when nothing is ahead (the same sum as low_filament), all filaments of a slot together', () => {
    const mine = job(1, 'QUEUED', 1, [
      [A1, 20],
      [A1, 15],
      [A2, 5],
    ]);
    expect(
      forecastRunout({
        job: mine,
        open: [mine],
        ams: [],
        spools: [copy(A1, 30), copy(A2, 100)],
        progressPercent: null,
      }),
    ).toEqual([{ target: A1, remaining_grams: 30, needed_grams: 35, ahead_grams: 0, estimated: false }]);
  });

  it('gives nothing for a spool whose weight is unknown', () => {
    const mine = job(2, 'QUEUED', 2, [[A1, 40]]);
    const open = [job(1, 'QUEUED', 1, [[A1, 900]]), mine];
    // No copy, no Bambu estimate (remain unknown); the external holder has no estimate at all.
    expect(forecastRunout({ job: mine, open, ams: ams(null), spools: [], progressPercent: null })).toEqual(
      [],
    );
    const ext = job(3, 'QUEUED', 1, [[EXT, 40]]);
    expect(forecastRunout({ job: ext, open: [ext], ams: [], spools: [], progressPercent: null })).toEqual([]);
  });

  it("marks a Bambu spool's own estimate, and the copy wins over it", () => {
    const mine = job(1, 'QUEUED', 1, [[A1, 60]]);
    // 5 % of 1000 g = 50 g left by the AMS.
    expect(
      forecastRunout({ job: mine, open: [mine], ams: ams(5), spools: [], progressPercent: null }),
    ).toEqual([{ target: A1, remaining_grams: 50, needed_grams: 60, ahead_grams: 0, estimated: true }]);
    expect(
      forecastRunout({
        job: mine,
        open: [mine],
        ams: ams(5),
        spools: [copy(A1, 500)],
        progressPercent: null,
      }),
    ).toEqual([]);
  });

  it('counts the active job whole against the copy and only its unprinted part against the Bambu estimate', () => {
    const mine = job(2, 'QUEUED', 1, [[A1, 40]]);
    const open = [job(1, 'PRINTING', null, [[A1, 100]]), mine];
    // The copy is booked only at the end of the print: all 100 g still come off it.
    expect(
      forecastRunout({ job: mine, open, ams: ams(50), spools: [copy(A1, 120)], progressPercent: 60 }),
    ).toEqual([{ target: A1, remaining_grams: 120, needed_grams: 40, ahead_grams: 100, estimated: false }]);
    // The AMS's level falls while it prints: 40 % of 100 g are still to come. 40 + 40 = 80 > 70 g.
    expect(forecastRunout({ job: mine, open, ams: ams(7), spools: [], progressPercent: 60 })).toEqual([
      { target: A1, remaining_grams: 70, needed_grams: 40, ahead_grams: 40, estimated: true },
    ]);
    // The progress unknown: the whole job.
    expect(forecastRunout({ job: mine, open, ams: ams(13), spools: [], progressPercent: null })).toEqual([
      { target: A1, remaining_grams: 130, needed_grams: 40, ahead_grams: 100, estimated: true },
    ]);
  });

  it('skips jobs ahead without a result and filaments that are not mapped', () => {
    const mine = job(3, 'QUEUED', 3, [[A1, 40]]);
    const unchecked: RunoutJob = { id: 1, status: 'QUEUED', queuePosition: 1, preflightResult: null };
    const ambiguous = job(2, 'QUEUED', 2, [[A1, 300]]);
    ambiguous.preflightResult!.filaments![0]!.status = 'ambiguous';
    expect(
      forecastRunout({
        job: mine,
        open: [unchecked, ambiguous, mine],
        ams: [],
        spools: [copy(A1, 50)],
        progressPercent: null,
      }),
    ).toEqual([]);
  });

  it('gives nothing for a job that maps nothing', () => {
    const mine: RunoutJob = { id: 1, status: 'QUEUED', queuePosition: 1, preflightResult: null };
    expect(
      forecastRunout({ job: mine, open: [mine], ams: [], spools: [copy(A1, 1)], progressPercent: null }),
    ).toEqual([]);
  });
});
