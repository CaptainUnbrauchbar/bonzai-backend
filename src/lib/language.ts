// Language of a request: `Accept-Language` (the app sends its active language); without the header (scripts) the
// default language of the instance from the configuration.

import type { Context } from 'hono';
import { API_MESSAGES, type ApiMessages } from '../shared/i18n/api/index.ts';
import { pickLanguage, type Language } from '../shared/i18n/core.ts';

export function requestLanguage(c: Context, fallback: Language): Language {
  return pickLanguage(c.req.header('Accept-Language'), fallback);
}

/** API texts in the language of the request. */
export function requestMessages(c: Context, fallback: Language): ApiMessages {
  return API_MESSAGES[requestLanguage(c, fallback)];
}
