// API texts of all languages.

import type { Language } from '../core.ts';
import { de } from './de.ts';
import { en, type ApiMessages } from './en.ts';

export type { ApiMessages };

export const API_MESSAGES: Record<Language, ApiMessages> = { en, de };

/** Text from the catalog; evaluated only later, with the language of the request or of the recipient. */
export type Msg = (m: ApiMessages) => string;

/** Keys of the schemas' own zod messages. */
export type ValidationKey = keyof ApiMessages['validation'];
