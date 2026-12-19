// What a person should know before switching the plug off, and how the off is held (AP-44), as pure functions over
// what the bridge knows. docs/ARCHITECTURE.md, "Smart plug".
//
// The owner's rule of 2026-12-19: a person may always switch the printer off – a hot nozzle or bed does no harm – and
// what the bridge knows is shown as hints (`offWarnings`). Only while the printer may be printing is the off an
// emergency stop (`offHold` `emergency`: held 10 s instead of 2 s, and asked for as such), because it ends the print.
// The automatic off stays strict (`autoOffHolds`): never while anything is warned about. Switching on is always
// allowed.
//
// One thing is a refusal, not a hint (`offBlock`): a firmware update of the printer or an AMS. Cutting the power
// mid-flash can leave the device unusable, so no off goes through then – a person's normal one, the automatic one and
// the one after a print alike – except a person's emergency stop (held 10 s), which always stays: the update state is
// read from reports and could be wrong or stuck, and a fire is worse than a bricked printer. An update restarts the printer, whose connection drops for minutes
// while it flashes and reboots; so an update it last reported as running still blocks for `PLUG_UPDATE_HOLD_MS` after
// its last report, and only the printer's own word (a report that says finished, failed or idle) lifts it sooner.
// A printer whose update state is not known (no `upgrade_state` yet) leaves the rule as it was.
//
// The printer counts as in sight while the bridge is connected to it and its last report is at most
// `PRINTER_SIGHT_MS` old; then its own state and temperatures speak. Out of sight (switched off at its own switch,
// booting, the network gone) the bridge has the plug only: the temperatures it last reported count for
// `PLUG_LAST_SEEN_HOT_MS`, and the plug's power is judged by the highest of its fresh reports in the window, never
// one sample (a bed heater between two pulses draws little for a few seconds), and only with at least
// `PLUG_POWER_MIN_REPORTS` of them. The plug's state counts only while it is fresh, like its power.

import {
  PLUG_LAST_SEEN_HOT_MS,
  PLUG_POWER_MIN_REPORTS,
  PLUG_UPDATE_HOLD_MS,
  PLUG_OFF_MAX_BED_C,
  PLUG_OFF_MAX_NOZZLE_C,
  PLUG_OFF_MAX_POWER_W,
  type PlugOffBlock,
  type PlugOffHold,
  type PlugOffWarning,
  type PlugState,
} from '../../shared/plug.ts';
import type { PrinterReading, PrinterStateName } from '../../shared/printer.ts';
import { ACTIVE_STATUSES, type JobStatus } from '../queue/machine.ts';

/** A last report at most this old: the printer is in sight (it reports every second or two while connected). */
export const PRINTER_SIGHT_MS = 30_000;

/** The printer states in which a print is under way. */
const PRINTING: ReadonlySet<PrinterStateName> = new Set(['preparing', 'printing', 'paused']);
/** The printer states of a printer that works on nothing. */
const RESTING: ReadonlySet<PrinterStateName> = new Set(['idle', 'finished', 'failed']);

/** What the safety rule looks at. */
export type OffSafetyInput = {
  /** The status of the queue's active job; `null` when none is active. */
  activeJob: JobStatus | null;
  printer: {
    /** Connected, and its last report at most `PRINTER_SIGHT_MS` old. */
    inSight: boolean;
    state: PrinterStateName;
    /** The current temperatures as last reported; `null` when not known. */
    nozzleC: number | null;
    bedC: number | null;
    /** How long ago the last report came; `null` when none came since the start of the bridge. */
    lastReportAgoMs: number | null;
    /**
     * Whether a firmware update of the printer or an AMS was running in its last report (`upgrade_state`); `null` or
     * absent when not known.
     */
    updating?: boolean | null;
  };
  plug: {
    /** The plug's state while it is fresh; `null` otherwise. */
    state: PlugState | null;
    /** The highest power of the plug's fresh reports in the last `PLUG_POWER_WINDOW_MS`; `null` without one. */
    maxPowerW: number | null;
    /** How many fresh power reports came in that window. */
    reports: number;
  };
};

const hot = (nozzleC: number | null, bedC: number | null): boolean =>
  (nozzleC !== null && nozzleC > PLUG_OFF_MAX_NOZZLE_C) || (bedC !== null && bedC > PLUG_OFF_MAX_BED_C);

/**
 * Why an off is refused outright now, or `null`: `off_updating` while the printer reports a firmware update – and
 * while it is out of sight, if it last reported one less than `PLUG_UPDATE_HOLD_MS` ago (it restarts during an update).
 */
export function offBlock({ printer }: Pick<OffSafetyInput, 'printer'>): PlugOffBlock | null {
  if (printer.updating !== true) return null;
  if (printer.inSight) return 'off_updating';
  const recent = printer.lastReportAgoMs !== null && printer.lastReportAgoMs <= PLUG_UPDATE_HOLD_MS;
  return recent ? 'off_updating' : null;
}

/** Every hint about an off now, most important first (`PLUG_OFF_WARNINGS`); empty when there is none. */
export function offWarnings({ activeJob, printer, plug }: OffSafetyInput): PlugOffWarning[] {
  const warnings: PlugOffWarning[] = [];
  const temperaturesKnown = printer.nozzleC !== null && printer.bedC !== null;
  const drawsMuch = plug.maxPowerW !== null && plug.maxPowerW > PLUG_OFF_MAX_POWER_W;
  // In sight with its temperatures the printer speaks for itself; else what it last said, and the plug.
  const seen = printer.inSight && temperaturesKnown;
  const recent = printer.lastReportAgoMs !== null && printer.lastReportAgoMs <= PLUG_LAST_SEEN_HOT_MS;
  if (printer.inSight && PRINTING.has(printer.state)) warnings.push('off_printing');
  if (activeJob !== null && ACTIVE_STATUSES.includes(activeJob)) warnings.push('off_job_active');
  if ((seen || recent) && hot(printer.nozzleC, printer.bedC)) warnings.push('off_hot');
  if (drawsMuch) warnings.push('off_power_high');
  // A plug that says now that it is off feeds nothing; one with too few reports leaves the printer unknown.
  if (!seen && plug.state !== 'off' && !drawsMuch && plug.reports < PLUG_POWER_MIN_REPORTS)
    warnings.push('off_unverified');
  return warnings;
}

/**
 * How a person's off is held: `emergency` while the printer may be printing – it reports preparing, printing or
 * paused, a queue job is active, or, out of sight, the plug drew more than 60 W in the last 3 minutes; `normal`
 * otherwise, also when it is hot or not seen.
 */
export function offHold({ activeJob, printer, plug }: OffSafetyInput): PlugOffHold {
  if (printer.inSight && PRINTING.has(printer.state)) return 'emergency';
  if (activeJob !== null && ACTIVE_STATUSES.includes(activeJob)) return 'emergency';
  const drawsMuch = plug.maxPowerW !== null && plug.maxPowerW > PLUG_OFF_MAX_POWER_W;
  return !printer.inSight && drawsMuch ? 'emergency' : 'normal';
}

/** The input of the safety rule from the printer's reading and the time now. */
export function printerForSafety(reading: PrinterReading, nowMs: number): OffSafetyInput['printer'] {
  const lastReport = reading.connection.last_report_at;
  const lastReportAgoMs = lastReport === null ? null : Math.max(0, nowMs - Date.parse(lastReport));
  return {
    inSight:
      reading.connection.reachable &&
      reading.state !== 'unknown' &&
      lastReportAgoMs !== null &&
      lastReportAgoMs <= PRINTER_SIGHT_MS,
    state: reading.state,
    nozzleC: reading.temperatures.nozzle.current,
    bedC: reading.temperatures.bed.current,
    lastReportAgoMs,
    updating: reading.update?.running ?? null,
  };
}

/** What the automatic off looks at, besides the safety rule. */
export type AutoOffInput = OffSafetyInput & {
  /** A queued job is released and waits for its start (a start the queue may make at any moment). */
  releasedWaiting: boolean;
};

/**
 * Whether every condition of the automatic off holds now: the plug is on, no job is active or released and waiting,
 * the printer is in sight and rests (idle, finished or failed) with both temperatures known and cold, and there is
 * nothing to warn about. Out of sight the bridge never switches off by itself. Stricter than a person's off.
 */
export function autoOffHolds(input: AutoOffInput): boolean {
  const { printer, plug } = input;
  if (plug.state !== 'on') return false;
  if (offBlock(input) !== null) return false;
  if (input.activeJob !== null || input.releasedWaiting) return false;
  if (!printer.inSight || !RESTING.has(printer.state)) return false;
  if (printer.nozzleC === null || printer.bedC === null || hot(printer.nozzleC, printer.bedC)) return false;
  return offWarnings(input).length === 0;
}
