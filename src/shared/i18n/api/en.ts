// API texts in English: the source catalog. `de.ts` must have the same shape (a missing key is a type error).
// Texts for people never stand in the code; add them here first, then in `de.ts`.

export const en = {
  errors: {
    unknownPath: (method: string, path: string) => `There is no ${method} ${path}.`,
    invalidInput: (details: string) => `Invalid input: ${details}`,
    invalidJson: 'The request body is not valid JSON.',
    unsupportedContentType: 'The request needs the header Content-Type: application/json.',
    requestFailed: 'The request failed.',
    internal: 'Something went wrong in the bridge. Its log has the details.',
    tokenRequired: 'This request needs a token: Authorization: Bearer <token>.',
    invalidToken: 'The token is not valid.',
    tokenNotAllowed: 'This kind of token may not do that.',
    originNotAllowed: 'Requests from this web page are not accepted.',
  },
  /** Texts for the schemas' own zod messages, by key. */
  validation: {},
};

export type ApiMessages = typeof en;
