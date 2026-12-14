// API texts in German, informal "du". Same shape as `en.ts`.

import type { ApiMessages } from './en.ts';

export const de = {
  errors: {
    unknownPath: (method: string, path: string) => `${method} ${path} gibt es nicht.`,
    invalidInput: (details: string) => `Ungültige Eingabe: ${details}`,
    invalidJson: 'Der Inhalt der Anfrage ist kein gültiges JSON.',
    unsupportedContentType: 'Die Anfrage braucht den Header Content-Type: application/json.',
    requestFailed: 'Die Anfrage ist fehlgeschlagen.',
    internal: 'In der Bridge ist etwas schiefgegangen. Details stehen in ihrem Log.',
    tokenRequired: 'Diese Anfrage braucht ein Token: Authorization: Bearer <Token>.',
    invalidToken: 'Das Token ist nicht gültig.',
    tokenNotAllowed: 'Mit dieser Art von Token geht das nicht.',
    originNotAllowed: 'Anfragen von dieser Webseite werden nicht angenommen.',
  },
  validation: {},
} satisfies ApiMessages;
