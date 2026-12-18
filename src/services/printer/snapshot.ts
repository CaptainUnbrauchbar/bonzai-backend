// Puts the printer snapshot together: the reading of a state source, the plate as the queue keeps it, and the
// envelope (contract version, time, source). The plate comes from the queue, never from the source: only the queue
// decides what the plate is (docs/QUEUE.md).
//
// Texts (AP-43): the source knows the codes of the HMS entries and `print_error`; the snapshot adds what they mean
// from the HMS catalogue, in the language of its reader (the request's `Accept-Language`, on the live WebSocket the
// language of the ticket request), else in the default language of the instance.

import { isoNow } from '../../lib/time.ts';
import type { Language } from '../../shared/i18n/core.ts';
import { PRINTER_SNAPSHOT_VERSION, type PlateInfo, type PrinterSnapshot } from '../../shared/printer.ts';
import { createHmsCatalogue, type HmsCatalogue } from '../hms/catalogue.ts';
import type { PrinterStateSource } from './source.ts';

export type PrinterService = {
  /** The snapshot, its texts in `language` (default: the instance's default language). */
  snapshot(language?: Language): PrinterSnapshot;
};

export type PrinterServiceDeps = {
  source: PrinterStateSource;
  /** The plate as the queue keeps it. */
  plate: () => PlateInfo;
  now?: () => string;
  /** What the printer's codes mean; our own texts alone unless given. */
  hms?: HmsCatalogue;
  /** The language of a snapshot asked for without one. */
  defaultLanguage?: Language;
};

export function createPrinterService({
  source,
  plate,
  now = isoNow,
  hms = createHmsCatalogue(),
  defaultLanguage = 'en',
}: PrinterServiceDeps): PrinterService {
  return {
    snapshot: (language = defaultLanguage) => {
      const reading = source.current();
      return {
        schema_version: PRINTER_SNAPSHOT_VERSION,
        generated_at: now(),
        source: source.kind,
        ...reading,
        plate: plate(),
        hms: (reading.hms ?? []).map((entry) => ({ ...entry, message: hms.hms(entry.code, language) })),
        print_error_message: reading.print_error ? hms.printError(reading.print_error, language) : null,
      };
    },
  };
}
