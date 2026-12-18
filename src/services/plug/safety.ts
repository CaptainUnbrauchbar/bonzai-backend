// When the plug may be switched off (AP-44), as pure functions over what the bridge knows. The project's decision:
// switching off is never automatic while a print runs or the nozzle is hot – and the bridge refuses a person's
// switch then too. Switching on is always allowed. docs/ARCHITECTURE.md, "Smart plug".
//
// The printer counts as in sight while the bridge is connected to it and its last report is at most
// `PRINTER_SIGHT_MS` old; then its own state and temperatures decide, and a plug that drew more than
// `PLUG_OFF_MAX_POWER_W` in the last `PLUG_POWER_WINDOW_MS` refuses as a second guard. Out of sight (switched off at
// its own switch, booting, the network gone) the bridge has the plug only: the temperatures it last reported count
// for `PLUG_LAST_SEEN_HOT_MS`, and then the plug's power decides – by the highest of its fresh reports in the window,
// never one sample (a bed heater between two pulses draws little for a few seconds), and only with at least
// `PLUG_POWER_MIN_REPORTS` of them; fewer leave nothing that shows an off to be safe. The plug's state counts only
// while it is fresh, like its power.

import {
  PLUG_LAST_SEEN_HOT_MS,
  PLUG_POWER_MIN_REPORTS,
  PLUG_OFF_MAX_BED_C,
  PLUG_OFF_MAX_NOZZLE_C,
  PLUG_OFF_MAX_POWER_W,
  type PlugOffRefusal,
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

/** Why an `off` is refused now, the first reason that holds; `null` when it may go. */
export function offRefusal({ activeJob, printer, plug }: OffSafetyInput): PlugOffRefusal | null {
  if (activeJob !== null && ACTIVE_STATUSES.includes(activeJob)) return 'off_job_active';
  const temperaturesKnown = printer.nozzleC !== null && printer.bedC !== null;
  const drawsMuch = plug.maxPowerW !== null && plug.maxPowerW > PLUG_OFF_MAX_POWER_W;
  if (printer.inSight) {
    if (PRINTING.has(printer.state)) return 'off_printing';
    if (temperaturesKnown) {
      if (hot(printer.nozzleC, printer.bedC)) return 'off_hot';
      // A second guard: whatever the printer says, a plug that drew much just now feeds one that heats.
      return drawsMuch ? 'off_power_high' : null;
    }
  }
  // Out of sight, or in sight without its temperatures: what it last reported, while recent enough.
  const recent = printer.lastReportAgoMs !== null && printer.lastReportAgoMs <= PLUG_LAST_SEEN_HOT_MS;
  if (recent && hot(printer.nozzleC, printer.bedC)) return 'off_hot';
  // A plug that is off already (and says so now) feeds nothing: switching it off again is harmless.
  if (plug.state === 'off') return null;
  if (drawsMuch) return 'off_power_high';
  return plug.reports < PLUG_POWER_MIN_REPORTS ? 'off_unverified' : null;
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
  };
}

/** What the automatic off looks at, besides the safety rule. */
export type AutoOffInput = OffSafetyInput & {
  /** A queued job is released and waits for its start (a start the queue may make at any moment). */
  releasedWaiting: boolean;
};

/**
 * Whether every condition of the automatic off holds now: the plug is on, no job is active or released and waiting,
 * the printer is in sight and rests (idle, finished or failed) with both temperatures known and cold, and the
 * safety rule lets an `off` go. Out of sight the bridge never switches off by itself.
 */
export function autoOffHolds(input: AutoOffInput): boolean {
  const { printer, plug } = input;
  if (plug.state !== 'on') return false;
  if (input.activeJob !== null || input.releasedWaiting) return false;
  if (!printer.inSight || !RESTING.has(printer.state)) return false;
  if (printer.nozzleC === null || printer.bedC === null || hot(printer.nozzleC, printer.bedC)) return false;
  return offRefusal(input) === null;
}
