// The HMS catalogue (AP-43): what an HMS code or a `print_error` code of the printer means, in English and German.
// The printer reports codes only; the snapshot adds the text in the reader's language (snapshot.ts).
//
// Where the texts come from: Bambu Lab's HMS lists. Bambu Lab claims copyright in them and grants no licence, so the
// repository carries none of them (docs/ARCHITECTURE.md, "HMS texts"). `npm run hms:fetch` (scripts/
// fetch-hms-catalogue.mjs, build.ts) fetches them on the server at setup time and writes the catalogue file into
// the data folder; the bridge reads it once at start and needs no network afterwards. Without the file – or with a
// broken one – the bridge runs on and the snapshot carries the codes without text. A handful of codes confirmed on
// the P2S have texts of our own in the API catalogs (`hms.printErrors`), used when the file has none.
//
// Lookup: the file's text in the language asked for, then our own text, then the file's English text, else `null`.

import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { Logger } from '../../lib/log.ts';
import { API_MESSAGES } from '../../shared/i18n/api/index.ts';
import type { Language } from '../../shared/i18n/core.ts';

/** The catalogue's file in the data folder (`DATA_DIR`). */
export const HMS_CATALOGUE_FILE = 'hms-catalogue.json';
/** Raised with every change of the file's shape; the bridge ignores a file of another format. */
export const HMS_CATALOGUE_FORMAT = 1;
/** The largest file the bridge reads: the real one is about 2 MB; a far larger one is not a catalogue. */
export const HMS_CATALOGUE_MAX_BYTES = 16 * 1024 * 1024;

/** The languages of a text pair, in this order. */
export const CATALOGUE_LANGUAGES = ['en', 'de'] as const satisfies readonly Language[];

const text = z.string().min(1).nullable();

export const HmsCatalogueFileSchema = z.object({
  format: z.literal(HMS_CATALOGUE_FORMAT),
  /** The printer model whose texts were picked where models differ. */
  model: z.string().min(1),
  source: z.object({
    name: z.string().min(1),
    url: z.string().min(1),
    /** The version of the source: a commit, a list version. */
    ref: z.string().min(1),
    /** When the source last changed its texts, `YYYY-MM-DD`; `null` if not known. */
    date: z.string().nullable(),
    /** Whose texts these are and what may be done with them. */
    notice: z.string().min(1),
  }),
  /** HMS code (16 hex digits, no dashes) → [English, German]; `null` where a language has no text. */
  hms: z.record(z.string().regex(/^[0-9A-F]{16}$/), z.tuple([text, text])),
  /** `print_error` code (8 hex digits) → [English, German]. */
  print_error: z.record(z.string().regex(/^[0-9A-F]{8}$/), z.tuple([text, text])),
});
export type HmsCatalogueFile = z.infer<typeof HmsCatalogueFileSchema>;
export type HmsCatalogueSource = HmsCatalogueFile['source'];

export interface HmsCatalogue {
  /** The text of an HMS code (`XXXX-XXXX-XXXX-XXXX`, dashes optional); `null` when the bridge has none. */
  hms(code: string, language: Language): string | null;
  /** The text of a numeric `print_error` code; `null` for 0, a value outside 32 bits, or a code without text. */
  printError(code: number, language: Language): string | null;
  /** Where the file's texts came from; `null` without a file. */
  readonly source: HmsCatalogueSource | null;
  /** Codes with a text in the file. */
  readonly size: { hms: number; print_error: number };
}

type Pair = readonly [string | null, string | null];
type Texts = Record<string, Pair>;

const indexOf = (language: Language): number => CATALOGUE_LANGUAGES.indexOf(language);
/** Our own texts of `print_error` codes in one language, keyed like the file. */
const ownPrintErrors = (language: Language): Record<string, string> => API_MESSAGES[language].hms.printErrors;

function pick(texts: Texts, key: string, language: Language, own?: string): string | null {
  const pair = Object.hasOwn(texts, key) ? texts[key] : undefined;
  return pair?.[indexOf(language)] ?? own ?? pair?.[indexOf('en')] ?? null;
}

/** `XXXX-XXXX-XXXX-XXXX` or 16 hex digits → the file's key; anything else `null`. */
function hmsKey(code: string): string | null {
  const key = code.replaceAll('-', '').toUpperCase();
  return /^[0-9A-F]{16}$/.test(key) ? key : null;
}

/** A positive 32-bit `print_error` code → the file's key (8 hex digits); anything else `null`. */
function printErrorKey(code: number): string | null {
  if (!Number.isInteger(code) || code <= 0 || code > 0xffff_ffff) return null;
  return code.toString(16).toUpperCase().padStart(8, '0');
}

/** A catalogue over a file's texts (already validated), or over our own texts alone. Pure. */
export function createHmsCatalogue(file: HmsCatalogueFile | null = null): HmsCatalogue {
  const hms: Texts = file?.hms ?? {};
  const printErrors: Texts = file?.print_error ?? {};
  return {
    hms(code, language) {
      const key = hmsKey(code);
      return key === null ? null : pick(hms, key, language);
    },
    printError(code, language) {
      const key = printErrorKey(code);
      if (key === null) return null;
      const own = Object.hasOwn(ownPrintErrors(language), key) ? ownPrintErrors(language)[key] : undefined;
      return pick(printErrors, key, language, own);
    },
    source: file ? { ...file.source } : null,
    size: { hms: Object.keys(hms).length, print_error: Object.keys(printErrors).length },
  };
}

/**
 * Reads the catalogue file at `path`. Never throws: a missing file is normal (codes without text), an unreadable,
 * too large (over `maxBytes`, read neither into memory nor parsed) or invalid one is logged as a warning; each gives
 * the catalogue of our own texts alone.
 */
export function loadHmsCatalogue(
  path: string,
  log: Logger,
  { maxBytes = HMS_CATALOGUE_MAX_BYTES }: { maxBytes?: number } = {},
): HmsCatalogue {
  let raw: string;
  try {
    const { size } = statSync(path);
    if (size > maxBytes) {
      log.warn('The HMS texts file is too large: the printer codes are shown without text', {
        file: HMS_CATALOGUE_FILE,
        bytes: size,
        max_bytes: maxBytes,
        hint: 'npm run hms:fetch',
      });
      return createHmsCatalogue();
    }
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      log.info('No HMS texts: the printer codes are shown without text', {
        file: HMS_CATALOGUE_FILE,
        hint: 'npm run hms:fetch',
      });
    } else {
      log.warn('The HMS texts could not be read: the printer codes are shown without text', {
        file: HMS_CATALOGUE_FILE,
        err,
      });
    }
    return createHmsCatalogue();
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  const parsed = HmsCatalogueFileSchema.safeParse(json);
  if (!parsed.success) {
    log.warn('The HMS texts file is not valid: the printer codes are shown without text', {
      file: HMS_CATALOGUE_FILE,
      issue: parsed.error.issues[0]?.message,
      hint: 'npm run hms:fetch',
    });
    return createHmsCatalogue();
  }
  const catalogue = createHmsCatalogue(parsed.data);
  log.info('HMS texts loaded', {
    source: catalogue.source?.name,
    ref: catalogue.source?.ref,
    hms: catalogue.size.hms,
    print_error: catalogue.size.print_error,
  });
  return catalogue;
}
