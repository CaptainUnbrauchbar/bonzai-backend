// Puts the printer snapshot together: the reading of a state source, the plate as the queue keeps it, and the
// envelope (contract version, time, source). The plate comes from the queue, never from the source: only the queue
// decides what the plate is (docs/QUEUE.md).

import { isoNow } from '../../lib/time.ts';
import { PRINTER_SNAPSHOT_VERSION, type PlateInfo, type PrinterSnapshot } from '../../shared/printer.ts';
import type { PrinterStateSource } from './source.ts';

export type PrinterService = {
  snapshot(): PrinterSnapshot;
};

export type PrinterServiceDeps = {
  source: PrinterStateSource;
  /** The plate as the queue keeps it. */
  plate: () => PlateInfo;
  now?: () => string;
};

export function createPrinterService({ source, plate, now = isoNow }: PrinterServiceDeps): PrinterService {
  return {
    snapshot: () => ({
      schema_version: PRINTER_SNAPSHOT_VERSION,
      generated_at: now(),
      source: source.kind,
      ...source.current(),
      plate: plate(),
    }),
  };
}
