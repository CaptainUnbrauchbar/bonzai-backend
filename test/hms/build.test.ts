import { describe, expect, it } from 'vitest';
import {
  buildHmsCatalogue,
  HA_BAMBULAB,
  haBambulabListUrl,
  HMS_MODEL,
  pickModelText,
} from '../../src/services/hms/build.ts';
import { createHmsCatalogue, HmsCatalogueFileSchema } from '../../src/services/hms/catalogue.ts';

// ha-bambulab's packed shape with made-up texts: code → { text → models with that text }, the shared text with [].
const en = {
  device_hms: {
    '0300960000030001': {
      'Shared door text': [],
      'P2S door text': ['P2S', 'H2S'],
      'Other door text': ['H2D'],
    },
    '07ff200000020002': { 'Shared  holder\ntext ': [] },
    '0700200000020017': { '': [] },
    '0300-9600': { 'Malformed code': [] },
  },
  device_error: {
    '05008051': { 'Shared plate text': [], 'H2D plate text': ['H2D'] },
    '0300400C': { 'Stopped text': [] },
    // All digits and below 2^32: an integer key, which JavaScript lists before the others.
    '18008003': { 'Digits only text': [] },
  },
};
const de = {
  device_hms: {
    '0300960000030001': { 'Gemeinsamer Türtext': [], 'P2S-Türtext': ['P2S'] },
  },
  device_error: {
    '05008051': { 'Gemeinsamer Plattentext': [] },
    '0300400C': { Abbruchtext: [] },
    '07FFC006': { 'Nur deutsch': [] },
  },
};

describe('picking the text of a model', () => {
  it('takes the text listed for the model, else the one most models share', () => {
    const variants = en.device_hms['0300960000030001'];

    expect(pickModelText(variants, 'P2S')).toBe('P2S door text');
    expect(pickModelText(variants, 'H2D')).toBe('Other door text');
    expect(pickModelText(variants, 'A1')).toBe('Shared door text');
  });

  it('tidies the white space and has no text for an empty one', () => {
    expect(pickModelText({ ' Two  words\n here ': [] }, 'P2S')).toBe('Two words here');
    expect(pickModelText({ '': [] }, 'P2S')).toBeNull();
    expect(pickModelText({ 'Only H2D': ['H2D'] }, 'P2S')).toBeNull();
  });
});

describe('building the catalogue from ha-bambulab lists', () => {
  const file = buildHmsCatalogue({ en, de });

  it('picks the P2S text of every code in both languages, upper-cases the codes and drops malformed ones', () => {
    expect(file.model).toBe(HMS_MODEL);
    expect(file.hms).toEqual({
      '0300960000030001': ['P2S door text', 'P2S-Türtext'],
      '07FF200000020002': ['Shared holder text', null],
    });
    expect(file.print_error).toEqual({
      '18008003': ['Digits only text', null],
      '0300400C': ['Stopped text', 'Abbruchtext'],
      '05008051': ['Shared plate text', 'Gemeinsamer Plattentext'],
      '07FFC006': [null, 'Nur deutsch'],
    });
  });

  it('names its source: the pinned commit, its date and whose texts these are', () => {
    expect(file.source).toMatchObject({
      name: 'ha-bambulab',
      url: HA_BAMBULAB.url,
      ref: HA_BAMBULAB.ref,
      date: HA_BAMBULAB.date,
    });
    expect(file.source.notice).toMatch(/Bambu Lab/);
    expect(buildHmsCatalogue({ en, de }, { ref: 'f'.repeat(40) }).source).toMatchObject({
      ref: 'f'.repeat(40),
      date: null,
    });
  });

  it('gives a valid file, the same byte for byte for the same lists in whatever order they list their codes', () => {
    const reversed = (list: typeof en | typeof de) => ({
      device_hms: Object.fromEntries(Object.entries(list.device_hms).reverse()),
      device_error: Object.fromEntries(Object.entries(list.device_error).reverse()),
    });

    expect(HmsCatalogueFileSchema.safeParse(file).success).toBe(true);
    expect(JSON.stringify(buildHmsCatalogue({ en, de }))).toBe(JSON.stringify(file));
    expect(JSON.stringify(buildHmsCatalogue({ en: reversed(en), de: reversed(de) }))).toBe(
      JSON.stringify(file),
    );
    // Sorted, except that the all-digit code comes first (JavaScript's order of integer keys).
    expect(Object.keys(file.print_error)).toEqual(['18008003', '0300400C', '05008051', '07FFC006']);
  });

  it('feeds the lookup', () => {
    const catalogue = createHmsCatalogue(file);

    expect(catalogue.hms('0300-9600-0003-0001', 'de')).toBe('P2S-Türtext');
    expect(catalogue.printError(0x07ff_c006, 'de')).toBe('Nur deutsch');
    // Only a German reader falls back to English, not the other way round.
    expect(catalogue.printError(0x07ff_c006, 'en')).toBeNull();
  });

  it('refuses a list that is not in the packed shape', () => {
    expect(() => buildHmsCatalogue({ en, de: { device_hms: [] } })).toThrow();
    expect(() => buildHmsCatalogue({ en: null, de })).toThrow();
  });

  it('fetches the list of a language from the pinned commit', () => {
    expect(haBambulabListUrl('de')).toBe(
      `https://raw.githubusercontent.com/greghesp/ha-bambulab/${HA_BAMBULAB.ref}` +
        '/custom_components/bambu_lab/pybambu/hms_error_text/hms_de.json.gz',
    );
  });
});
