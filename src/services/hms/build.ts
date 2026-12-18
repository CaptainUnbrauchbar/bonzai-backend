// Builds the HMS catalogue file (catalogue.ts) from ha-bambulab's HMS lists. Pure: scripts/fetch-hms-catalogue.mjs
// fetches the lists and writes the result; the tests feed made-up lists.
//
// The source: ha-bambulab (MIT, https://github.com/greghesp/ha-bambulab) keeps Bambu Lab's HMS lists of every
// printer model in `custom_components/bambu_lab/pybambu/hms_error_text/hms_<lang>.json.gz`, fetched from Bambu Lab by
// its scripts/update_error_text.py. Packed per category (`device_hms`, `device_error`) as code → { text → models with
// that text }, where the text most models share has an empty list. The P2S is one of its models. For each code the
// catalogue takes the text listed for the P2S, else the shared one: Bambu Lab's current P2S list differs from that
// pick for about a quarter of the codes (older wording, or the shared text of other models; measured 2026-12-18).
//
// Why fetched and not committed: the texts are Bambu Lab's, and its site claims copyright in all its content and
// data without a licence; ha-bambulab's MIT licence covers ha-bambulab's code, not Bambu Lab's texts. So the lists are
// fetched where they are used, on the server, and never enter the repository (docs/ARCHITECTURE.md, "HMS texts").

import { z } from 'zod';
import type { Language } from '../../shared/i18n/core.ts';
import {
  CATALOGUE_LANGUAGES,
  HMS_CATALOGUE_FORMAT,
  HmsCatalogueFileSchema,
  type HmsCatalogueFile,
} from './catalogue.ts';

/** The printer model whose texts are picked. */
export const HMS_MODEL = 'P2S';

/** The pinned source: the last commit of ha-bambulab that changed the HMS lists. Bump it to refresh the texts. */
export const HA_BAMBULAB = {
  name: 'ha-bambulab',
  repository: 'greghesp/ha-bambulab',
  url: 'https://github.com/greghesp/ha-bambulab',
  ref: 'b9dec343733da22eb3f4c82582781021917ff20e',
  date: '2026-11-26',
} as const;

/** Where the list of one language lies at a commit of ha-bambulab. */
export function haBambulabListUrl(language: Language, ref: string = HA_BAMBULAB.ref): string {
  return (
    `https://raw.githubusercontent.com/${HA_BAMBULAB.repository}/${ref}` +
    `/custom_components/bambu_lab/pybambu/hms_error_text/hms_${language}.json.gz`
  );
}

export const HMS_NOTICE =
  'Texts by Bambu Lab, from its public HMS lists as ha-bambulab keeps them (ha-bambulab is MIT; the texts are Bambu ' +
  "Lab's, without a licence). Fetched on this server for its own use; not part of the bruno-bridge repository, do " +
  'not redistribute.';

const variants = z.record(z.string(), z.array(z.string()));
const PackedListSchema = z.object({
  device_hms: z.record(z.string(), variants),
  device_error: z.record(z.string(), variants),
});
type PackedCategory = Record<string, Record<string, string[]>>;

/** The text of `model` among a code's variants: the one listed for it, else the one most models share. */
export function pickModelText(textsToModels: Record<string, string[]>, model: string): string | null {
  const entries = Object.entries(textsToModels);
  const text =
    entries.find(([, models]) => models.includes(model))?.[0] ??
    entries.find(([, models]) => models.length === 0)?.[0];
  const trimmed = text?.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed : null;
}

/** The codes of a category upper-cased, those of `length` hex digits only. */
function normalised(category: PackedCategory, length: number): Map<string, Record<string, string[]>> {
  const pattern = new RegExp(`^[0-9A-F]{${length}}$`);
  const codes = new Map<string, Record<string, string[]>>();
  for (const [code, value] of Object.entries(category)) {
    const key = code.toUpperCase();
    if (pattern.test(key)) codes.set(key, value);
  }
  return codes;
}

function buildCategory(
  lists: Record<Language, PackedCategory>,
  length: number,
  model: string,
): Record<string, [string | null, string | null]> {
  const perLanguage = CATALOGUE_LANGUAGES.map((language) => normalised(lists[language], length));
  // Inserted in sorted order, so the result does not depend on the order of the lists. JavaScript still lists keys
  // that are integers below 2^32 first (all-digit `print_error` codes such as `18008003`): fixed all the same.
  const codes = [...new Set(perLanguage.flatMap((codes) => [...codes.keys()]))].sort();
  const out: Record<string, [string | null, string | null]> = {};
  for (const code of codes) {
    const [en = null, de = null] = perLanguage.map((codes) => {
      const value = codes.get(code);
      return value ? pickModelText(value, model) : null;
    });
    if (en !== null || de !== null) out[code] = [en, de];
  }
  return out;
}

export type BuildOptions = { ref?: string; date?: string | null; model?: string };

/**
 * The catalogue file from ha-bambulab's lists of every catalogue language (parsed JSON). Throws when a list does
 * not have the packed shape. The codes come in a fixed order – sorted, except that JavaScript puts all-digit codes
 * below 2^32 first – so the same lists give the same file byte for byte, in whatever order they list their codes.
 */
export function buildHmsCatalogue(
  lists: Record<Language, unknown>,
  {
    ref = HA_BAMBULAB.ref,
    date = ref === HA_BAMBULAB.ref ? HA_BAMBULAB.date : null,
    model = HMS_MODEL,
  }: BuildOptions = {},
): HmsCatalogueFile {
  const packed = Object.fromEntries(
    CATALOGUE_LANGUAGES.map((language) => [language, PackedListSchema.parse(lists[language])]),
  ) as Record<Language, z.infer<typeof PackedListSchema>>;
  const category = (key: 'device_hms' | 'device_error') =>
    Object.fromEntries(CATALOGUE_LANGUAGES.map((language) => [language, packed[language][key]])) as Record<
      Language,
      PackedCategory
    >;
  return HmsCatalogueFileSchema.parse({
    format: HMS_CATALOGUE_FORMAT,
    model,
    source: { name: HA_BAMBULAB.name, url: HA_BAMBULAB.url, ref, date, notice: HMS_NOTICE },
    hms: buildCategory(category('device_hms'), 16, model),
    print_error: buildCategory(category('device_error'), 8, model),
  });
}
