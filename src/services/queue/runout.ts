// The run-out forecast of a release (to-do `release-runout-prompt`, owner 2026-12-19): whether a job is expected to
// empty a spool, counting what the jobs before it take from the same slot. Pure: no I/O, no clock, no database.
// docs/QUEUE.md, "The run-out prompt"; docs/ARCHITECTURE.md, "Remaining weight".
//
// Per slot the job maps a filament to (its fresh release pre-flight, all its filaments there together):
//   needed  = the job's own grams from the slot (the same sum as its `low_filament` warning, `gramsByTarget`)
//   ahead   = the grams of the jobs before it on the slot:
//             - the active job (uploading, starting, printing, paused): against the copy's weight its whole grams –
//               the copy is booked only when a print ends, so it still holds what the print is taking –; against a
//               Bambu spool's own estimate only its unprinted part (grams × (1 − progress)), since the AMS's fill
//               level falls while it prints; with the progress unknown, its whole grams;
//             - every queued job ahead of it in the queue (a smaller `queue_position`), released or on hold – a job
//               on hold ahead may be released before this one starts –, by the slots of its last release pre-flight;
//               a job never checked (no result) maps nothing and counts nothing
//   left    = what is known to be left on the slot's spool (`knownRemainingGrams`: the copy, else the Bambu estimate)
// needed + ahead > left → a forecast for the slot. An unknown weight gives none. The forecast never blocks, never
// changes a job's state and is no part of its `preflight_fingerprint`; the per-job case (nothing ahead) is the same
// sum as the pre-flight's `low_filament` warning, which stays as it is.

import type { AmsUnit } from '../../shared/printer.ts';
import type { RunoutForecast } from '../../shared/queue.ts';
import { gramsByTarget, knownRemainingGrams, type SpoolRemainingInfo } from '../preflight/mapping.ts';
import { isActive } from './machine.ts';
import type { JobRecord } from './store.ts';

/** What the forecast reads of a job: its state, its place in the queue and its last release pre-flight. */
export type RunoutJob = Pick<JobRecord, 'id' | 'status' | 'queuePosition' | 'preflightResult'>;

export type RunoutInput = {
  /** The job being released, with its fresh release pre-flight. */
  job: RunoutJob;
  /** The jobs that have not ended (`QueueService.openJobs`): the active one and the queued ones. */
  open: readonly RunoutJob[];
  /** The AMS units as the printer reports them now (a Bambu spool's own estimate). */
  ams: readonly AmsUnit[];
  /** What the copy of the app's spools says is left in the slots (`PrinterService.spools()`). */
  spools: readonly SpoolRemainingInfo[];
  /** The active print's progress in percent, `null` when unknown. */
  progressPercent: number | null;
};

const round = (grams: number): number => Math.round(grams * 100) / 100;

/** The jobs that print before `job`: the active one and the queued ones ahead of it. */
function jobsAhead(job: RunoutJob, open: readonly RunoutJob[]): RunoutJob[] {
  const position = job.queuePosition;
  return open.filter(
    (other) =>
      other.id !== job.id &&
      (isActive(other.status) ||
        (other.status === 'QUEUED' &&
          position !== null &&
          other.queuePosition !== null &&
          other.queuePosition < position)),
  );
}

/** Each spool `job` is expected to empty, in the order of its filaments; empty when none is (or nothing is known). */
export function forecastRunout({ job, open, ams, spools, progressPercent }: RunoutInput): RunoutForecast[] {
  const own = gramsByTarget(job.preflightResult?.filaments ?? []);
  if (own.size === 0) return [];
  const ahead = jobsAhead(job, open).map((other) => ({
    active: isActive(other.status),
    grams: gramsByTarget(other.preflightResult?.filaments ?? []),
  }));
  const printed =
    progressPercent !== null && Number.isFinite(progressPercent)
      ? Math.min(100, Math.max(0, progressPercent)) / 100
      : 0;

  const forecasts: RunoutForecast[] = [];
  for (const [key, { target, grams: needed }] of own) {
    const known = knownRemainingGrams(target, ams, spools);
    if (known === null) continue;
    let before = 0;
    for (const other of ahead) {
      const grams = other.grams.get(key)?.grams ?? 0;
      before += other.active && known.estimated ? grams * (1 - printed) : grams;
    }
    if (needed + before > known.grams) {
      forecasts.push({
        target,
        remaining_grams: round(Math.max(0, known.grams)),
        needed_grams: round(needed),
        ahead_grams: round(before),
        estimated: known.estimated,
      });
    }
  }
  return forecasts;
}
