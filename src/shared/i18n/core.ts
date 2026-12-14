// The bridge's own i18n core, the same as in printing-queue-app: no library, two languages. Everything the bridge
// produces for people (API errors, later HMS texts and the touch panel) exists in every language listed here.

export const LANGUAGES = ['en', 'de'] as const;
export type Language = (typeof LANGUAGES)[number];

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
}

/**
 * First supported language from an `Accept-Language` header (weights `q` respected, `de-AT` → `de`), otherwise
 * `fallback`. The app sends its active language; scripts without the header get the default of the instance.
 */
export function pickLanguage(header: string | null | undefined, fallback: Language): Language {
  if (!header) return fallback;
  const ranked = header
    .split(',')
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';');
      const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined);
      return {
        base: tag.trim().toLowerCase().split('-')[0] ?? '',
        q: q === undefined ? 1 : Number(q),
        index,
      };
    })
    .filter((entry) => entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  return ranked.map((entry) => entry.base).find(isLanguage) ?? fallback;
}
