// The firmware guard (scope, section 4 item 1): Bambu changes the protocol with firmware updates, so the bridge knows
// the printer firmware it was tested with and says when the printer runs another one – in the snapshot
// (`firmware.check`, for the app and the panel) and once per connection in the log. It informs and refuses nothing:
// a refusal would lock the owner out after an automatic update of the printer, when the bridge is needed most.
//
// Only the printer's own firmware (`ota`) is compared: the protocol of the reports and commands comes with it. The
// versions of the AMS 2 Pro and the filament buffer tested alongside are recorded here for reference.

import type { Logger } from '../../lib/log.ts';
import type { FirmwareCheck, FirmwareStatus } from '../../shared/printer.ts';
import { classifyMessage } from './report.ts';
import type { PrinterStateStore } from './state.ts';

/** The firmware the bridge was tested with: installed on 2026-12-14, confirmed by spike B (`get_version`). */
export const TESTED_FIRMWARE = {
  printer: '01.03.00.00',
  ams_2_pro: '05.00.22.22',
  filament_buffer: '01.01.16.19',
  confirmed_on: '2026-12-16',
} as const;

/** `01.03.00.00` → [1, 3, 0, 0]; `null` for anything that is not dot-separated digits. */
function parts(version: string): number[] | null {
  const segments = version.trim().split('.');
  return segments.every((segment) => /^\d+$/.test(segment)) ? segments.map(Number) : null;
}

/** Compares two firmware versions segment by segment: -1, 0 or 1; `null` when either is not comparable. */
export function compareFirmware(a: string, b: string): -1 | 0 | 1 | null {
  const left = parts(a);
  const right = parts(b);
  if (!left || !right) return null;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/** Whether `printerVersion` is the tested firmware, an older or a newer one; `unknown` without a comparable version. */
export function firmwareStatus(
  printerVersion: string | null,
  tested: string = TESTED_FIRMWARE.printer,
): FirmwareStatus {
  const order = printerVersion === null ? null : compareFirmware(printerVersion, tested);
  if (order === null) return 'unknown';
  return order === 0 ? 'tested' : order < 0 ? 'older' : 'newer';
}

/** The check as the snapshot carries it. */
export function firmwareCheck(printerVersion: string | null): FirmwareCheck {
  return {
    status: firmwareStatus(printerVersion),
    tested: TESTED_FIRMWARE.printer,
    tested_on: TESTED_FIRMWARE.confirmed_on,
  };
}

/**
 * Logs one warning per connection when the printer names a firmware other than the tested one in this connection's
 * answer to `get_version` (the bridge asks at every connect). The state keeps the last connection's versions until
 * that answer, so nothing is checked before it: a printer updated meanwhile is never warned about by its old
 * version. A connect or a disconnect starts a new connection. Returns a function that stops watching.
 */
export function watchFirmware(
  store: Pick<PrinterStateStore, 'subscribe'>,
  log: Pick<Logger, 'warn'>,
): () => void {
  let warned = false;
  let answered = false;
  return store.subscribe(({ event, state }) => {
    if (event.type !== 'message') {
      warned = false;
      answered = false;
      return;
    }
    if (!answered) {
      if (classifyMessage(event.payload).kind !== 'version') return;
      answered = true;
    }
    if (warned) return;
    const version = state.firmware?.find((module) => module.name === 'ota')?.version ?? null;
    const status = firmwareStatus(version);
    if (status !== 'older' && status !== 'newer') return;
    warned = true;
    log.warn(
      'The printer runs a firmware the bridge was not tested with; it works on but may misread what changed',
      {
        firmware: version,
        tested: TESTED_FIRMWARE.printer,
        status,
      },
    );
  });
}
