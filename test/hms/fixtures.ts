// A small HMS catalogue for tests, with made-up texts: the real texts are Bambu Lab's and never enter the repository
// (src/services/hms/build.ts). The codes are those of the recordings in test/fixtures/printer and the plate warnings.

import { HMS_CATALOGUE_FORMAT, type HmsCatalogueFile } from '../../src/services/hms/catalogue.ts';
import { emptyReading, type PrinterStateSource } from '../../src/services/printer/source.ts';
import type { PrinterReading } from '../../src/shared/printer.ts';

type Texts = { en: string | null; de: string | null };

export const TEST_TEXTS = {
  door: { en: 'Test: the door is open', de: 'Test: die Tür ist offen' },
  externalEmpty: { en: 'Test: nothing on the external holder', de: null },
  wrongPlate: { en: 'Test: wrong plate', de: 'Test: falsche Platte' },
  feed: { en: 'Test: feed the filament', de: 'Test: Filament einführen' },
} as const satisfies Record<string, Texts>;

const pair = ({ en, de }: Texts): [string | null, string | null] => [en, de];

export function testHmsFile(): HmsCatalogueFile {
  return {
    format: HMS_CATALOGUE_FORMAT,
    model: 'P2S',
    source: {
      name: 'test',
      url: 'https://example.com/hms',
      ref: 'test-ref',
      date: '2026-12-18',
      notice: 'Made-up texts for tests.',
    },
    hms: {
      '0300960000030001': pair(TEST_TEXTS.door),
      '07FF200000020002': pair(TEST_TEXTS.externalEmpty),
    },
    print_error: {
      '05008051': pair(TEST_TEXTS.wrongPlate),
      '07FFC006': pair(TEST_TEXTS.feed),
    },
  };
}

/** A source whose reading is the empty one with `changes` on top: a printer that reports HMS entries and an error. */
export function readingSource(changes: Partial<PrinterReading> = {}): PrinterStateSource {
  return {
    kind: 'printer',
    current: () => ({
      ...emptyReading('2026-12-18T10:00:00Z'),
      connection: { reachable: true, since: '2026-12-18T10:00:00Z', last_report_at: '2026-12-18T10:00:05Z' },
      state: 'paused',
      ...structuredClone(changes),
    }),
  };
}

/** The reading of a paused print with three HMS entries (one without text) and the plate mismatch. */
export const HMS_READING: Partial<PrinterReading> = {
  hms: [
    { code: '0300-9600-0003-0001', severity: 'common' },
    { code: '07FF-2000-0002-0002', severity: 'serious' },
    { code: '0C00-0300-0002-0001', severity: 'serious' },
  ],
  print_error: 83_918_929,
};
