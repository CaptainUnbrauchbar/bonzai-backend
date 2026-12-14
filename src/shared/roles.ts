// Tokens by purpose. A token is one of three kinds, and every route names the kinds that may call it.

export const ROLES = ['admin', 'panel', 'slicer'] as const;

/**
 * - `admin`: the app in the admin's browser – everything.
 * - `panel`: the touch panel at the printer – no file upload, no G-code, no settings.
 * - `slicer`: OrcaSlicer – the upload only.
 */
export type Role = (typeof ROLES)[number];
