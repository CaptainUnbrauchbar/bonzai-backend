// Where the printer state comes from. The snapshot service reads a `PrinterStateSource` and does not know whether
// a real printer, a simulation or a replay of recordings stands behind it.
//
// Sources: the simulation (`src/adapters/printer/simulation.ts`, `MOCK_HARDWARE=true`); the MQTT adapter (step
// 1.8) and the replay of recordings (step 1.9) follow. Until the MQTT adapter exists, the bridge with real hardware
// uses `notConnectedSource`: it says honestly that there is no connection to the printer.

import { isoNow } from '../../lib/time.ts';
import type { PrinterReading, PrinterSourceKind } from '../../shared/printer.ts';

export interface PrinterStateSource {
  /** What stands behind the source; the snapshot names it, so the app can tell a simulation from the printer. */
  readonly kind: PrinterSourceKind;
  /** The latest known state. Never waits and never throws: an unknown value is `null`, an unknown state `unknown`. */
  current(): PrinterReading;
}

/** A reading in which nothing is known: no connection, no report. */
export function emptyReading(since: string | null): PrinterReading {
  const unknown = { current: null, target: null };
  return {
    connection: { reachable: false, since, last_report_at: null },
    state: 'unknown',
    job: null,
    temperatures: { nozzle: unknown, bed: unknown, chamber: null },
    ams: [],
    external_spool: null,
    firmware: { printer: null },
    usb_stick: null,
    door_open: null,
  };
}

/**
 * The source for real hardware until the MQTT adapter (step 1.8) exists: the printer is unreachable since the
 * bridge started, and nothing is known about it.
 */
export function notConnectedSource(startedAt: Date = new Date()): PrinterStateSource {
  const reading = emptyReading(isoNow(startedAt));
  return { kind: 'printer', current: () => structuredClone(reading) };
}
