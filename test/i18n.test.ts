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
  it.each(LANGUAGES)('%s has a text for every error', (lang) => {
    for (const [key, entry] of Object.entries(API_MESSAGES[lang].errors)) {
      const text = typeof entry === 'function' ? (entry as (...args: string[]) => string)('A', 'B') : entry;
      expect(text, `${lang}.errors.${key}`).not.toBe('');
    }
  });
});
