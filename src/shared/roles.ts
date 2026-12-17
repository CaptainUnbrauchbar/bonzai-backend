// Tokens by purpose. A token is one of three kinds, and every route names the kinds that may call it.

export const ROLES = ['admin', 'panel', 'slicer'] as const;

/**
 * - `admin`: the app in the admin's browser – everything.
 * - `panel`: the touch panel at the printer – no file upload, no G-code, no settings.
 * - `slicer`: OrcaSlicer – the upload, and reading the printer state and watching the camera for the page in its
 *   Device tab (`/device`): OrcaSlicer holds one key per printer preset and sends that key from the page, so a
 *   read-only kind of its own could not be set up there. Nothing that controls the printer.
 */
export type Role = (typeof ROLES)[number];
