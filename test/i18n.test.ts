import { describe, expect, it } from 'vitest';
import { API_MESSAGES } from '../src/shared/i18n/api/index.ts';
import { LANGUAGES, pickLanguage } from '../src/shared/i18n/core.ts';

describe('pickLanguage', () => {
  it.each([
    [undefined, 'en'],
    [null, 'en'],
    ['', 'en'],
    ['de', 'de'],
    ['de-AT', 'de'],
    ['DE', 'de'],
    ['fr, de;q=0.5', 'de'],
    ['en;q=0.2, de;q=0.9', 'de'],
    ['de;q=0, en', 'en'],
    ['fr-CH, it', 'en'],
    ['*', 'en'],
  ] as const)('%s → %s', (header, expected) => {
    expect(pickLanguage(header, 'en')).toBe(expected);
  });

  it('uses the fallback given', () => {
    expect(pickLanguage('fr', 'de')).toBe('de');
  });
});

describe('catalogs', () => {
  // The shape is checked by the compiler (`satisfies ApiMessages`); this guards against empty texts.
  function texts(node: unknown, path: string): [string, string][] {
    if (typeof node === 'string') return [[path, node]];
    if (typeof node === 'function')
      return [[path, String((node as (...args: unknown[]) => unknown)('A', 'B'))]];
    if (typeof node !== 'object' || node === null) return [];
    return Object.entries(node).flatMap(([key, value]) => texts(value, `${path}.${key}`));
  }

  it.each(LANGUAGES)('%s has a text for every entry', (lang) => {
    const all = texts(API_MESSAGES[lang], lang);

    expect(all.length).toBeGreaterThan(10);
    for (const [path, text] of all) expect(text.trim(), path).not.toBe('');
  });

  it('has the same entries in every language', () => {
    const paths = (lang: (typeof LANGUAGES)[number]) =>
      texts(API_MESSAGES[lang], '')
        .map(([path]) => path)
        .sort();

    expect(paths('de')).toEqual(paths('en'));
  });
});
