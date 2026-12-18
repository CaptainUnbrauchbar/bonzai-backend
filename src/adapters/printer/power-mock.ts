// The simulated printer's power for `MOCK_HARDWARE=true` (`MOCK_PRINTER=simulation`): it follows the simulated smart
// plug, so that "the printer is off" can be seen without hardware. Mock wiring only; the real printer needs none.
//
// - The plug goes off: the printer stops at once, as at a power cut – its connection is gone (`reachable` false, the
//   state `unknown`, the last values stay, as the state store keeps them for a real printer whose MQTT connection
//   broke), so the queue takes it as out of sight. What ran on it is gone (`onPowerCut`: the control mock drops its
//   print, its heaters and overrides).
// - The plug goes on: the printer boots for `bootMs` (about 20 s; still out of sight), then reports again, idle and
//   cold, as a fresh simulation from the start of its cycle. A print that ran before the cut is not there any more:
//   the queue's own rule for a print that vanished ends its job (`printer_lost_print`), as with the real printer.
//
// The plug is looked at whenever the printer is read (the queue's watcher reads it every second).

import { isoNow } from '../../lib/time.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import type { PrinterStateSource } from '../../services/printer/source.ts';
import { createPrinterSimulation } from './simulation.ts';

/** How long the simulated printer boots after the plug went on. */
export const MOCK_PRINTER_BOOT_MS = 20_000;

export type MockPrinterPower = {
  /** The simulated printer as its power lets it run. */
  source: PrinterStateSource;
  /** Told once per power cut, while the printer is read: drop what ran on the printer. */
  onPowerCut(listener: () => void): void;
};

export type MockPrinterPowerOptions = {
  /** Whether the simulated plug is on now. */
  plugOn: () => boolean;
  bootMs?: number;
  now?: () => Date;
  /** A fresh simulation from the start of its cycle; a new one after every boot. */
  simulation?: (now: () => Date) => PrinterStateSource;
};

export function createMockPrinterPower({
  plugOn,
  bootMs = MOCK_PRINTER_BOOT_MS,
  now = () => new Date(),
  simulation = (clock) => createPrinterSimulation({ now: clock }),
}: MockPrinterPowerOptions): MockPrinterPower {
  let inner = simulation(now);
  let phase: 'running' | 'off' | 'booting' = 'running';
  /** When the printer went off; `since` of its unreachable connection. */
  let offAt = 0;
  let bootAt = 0;
  /** The printer as it was when the power went. */
  let last: PrinterReading | null = null;
  const cutListeners: (() => void)[] = [];

  function cut(at: number): void {
    last = inner.current();
    phase = 'off';
    offAt = at;
    for (const listener of cutListeners) listener();
  }

  /** The printer without power or still booting: its connection gone, its last values kept. */
  function unreachable(): PrinterReading {
    const reading = last ?? inner.current();
    return {
      ...reading,
      connection: {
        reachable: false,
        since: isoNow(new Date(offAt)),
        last_report_at: reading.connection.last_report_at,
      },
      state: 'unknown',
    };
  }

  const source: PrinterStateSource = {
    kind: inner.kind,
    current(): PrinterReading {
      const at = now().getTime();
      const on = plugOn();
      if (phase === 'running' && !on) cut(at);
      if (phase === 'booting' && !on) phase = 'off';
      if (phase === 'off' && on) {
        phase = 'booting';
        bootAt = at;
      }
      if (phase === 'booting' && at - bootAt >= bootMs) {
        // Booted: idle and cold, at the start of a cycle.
        inner = simulation(now);
        last = null;
        phase = 'running';
      }
      return phase === 'running' ? inner.current() : unreachable();
    },
  };

  return {
    source,
    onPowerCut(listener) {
      cutListeners.push(listener);
    },
  };
}
