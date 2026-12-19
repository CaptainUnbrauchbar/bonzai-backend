// The bridge's access to the app (to-do `bridge-app-access`): the state of the connection, a refresh of the spool
// copy, lookups and a search in the copy, and creating and linking spools in the app. For the touch panel and the
// app (admin); not for the slicer. Lookups and the search answer from the copy, so they work without the internet.

import { createRoute } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { allow } from '../lib/auth.ts';
import { requestLanguage, requestMessages } from '../lib/language.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import type { Outbox } from '../services/outbox/service.ts';
import type { SpoolService } from '../services/spools/service.ts';
import type { Language } from '../shared/i18n/core.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';
import {
  AppAccessStatusSchema,
  NfcUidParamSchema,
  SpoolConflictSchema,
  SpoolCreateSchema,
  SpoolIdParamSchema,
  SpoolLinkSchema,
  SpoolListSchema,
  SpoolSchema,
  SpoolSearchQuerySchema,
  TrayUuidParamSchema,
  type AppAccessStatus,
} from '../shared/spools.ts';
import { outboxSummary } from './outbox.ts';

/** The kinds of token that use the app access: the panel sets spools up, the admin may too. */
export const SPOOL_ROLES = ['admin', 'panel'] as const;

export type SpoolRouteDeps = {
  spools: SpoolService;
  /** Its summary is part of the app access's state; `null`: none. */
  outbox?: Outbox | null;
  defaultLanguage: Language;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };
const conflictContent = { 'application/json': { schema: SpoolConflictSchema } };

const appErrors = {
  503: {
    description:
      'App access is off, or the app cannot be reached, refuses the token or answers with an error (`unavailable`)',
    content: errorContent,
  },
  504: { description: 'The app did not answer in time (`timeout`)', content: errorContent },
} as const;

const CONFLICT_DESCRIPTION =
  'Refused, with the reason in `details[0].path`: `spools.nfc_uid_taken` or `spools.tray_uuid_taken` (another ' +
  'spool has the tag UID or Bambu spool ID; `spool` is that spool if the copy knows it), `spools.already_linked` ' +
  '(the spool has another one; `spool` is the spool itself; send `replace: true`), `spools.conflict` (another ' +
  'conflict in the app)';

export function spoolRoutes({ spools, outbox = null, defaultLanguage }: SpoolRouteDeps) {
  const app = createRouter();
  const language = (c: Context) => requestLanguage(c, defaultLanguage);

  function status(c: Context): AppAccessStatus {
    const m = requestMessages(c, defaultLanguage);
    const state = spools.state();
    return {
      configured: state.configured,
      source: state.source,
      missing_variable: state.missingVariable,
      reachable: state.reachable,
      refreshing: state.refreshing,
      last_attempt_at: state.lastAttemptAt,
      last_success_at: state.lastSuccessAt,
      spool_count: state.spoolCount,
      sync_interval_minutes: state.syncIntervalMinutes,
      last_error: state.lastError
        ? {
            code: state.lastError.code,
            message: m.spools.failures[state.lastError.code],
            at: state.lastError.at,
          }
        : null,
      outbox: outbox ? outboxSummary(outbox.status(), m) : null,
    };
  }

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/app-access',
      ...allow(...SPOOL_ROLES),
      tags: ['Spools'],
      summary: 'State of the access to the app',
      description:
        'Whether the bridge has access to the app (`APP_URL` and `APP_API_TOKEN`, or the fake app of mock ' +
        'hardware), whether the app was reachable at the last request, the last refresh of the spool copy and ' +
        'the number of spools in it, why the last refresh failed, and what waits in the outbox for the app and ' +
        'why (paused while the app refuses the token). Never names the token.',
      responses: { 200: jsonContent(AppAccessStatusSchema, 'The state') },
    }),
    (c) => c.json(status(c), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/app-access/refresh',
      ...allow(...SPOOL_ROLES),
      tags: ['Spools'],
      summary: 'Refresh the spool copy now',
      description:
        'Reads all filament spools from the app and replaces the copy with them, and answers the state ' +
        'afterwards. A refresh under way may have read its list before the change the caller knows of, so one ' +
        'more follows it (shared by every caller that asks meanwhile). When it fails the copy stays as it was. ' +
        'A copy that changed sends the slots list again on the live feed. The app calls it after it changed a ' +
        "filament spool (a weighing, an edit, a booking, a delete); the panel's AMS view has it as its refresh.",
      responses: { 200: jsonContent(AppAccessStatusSchema, 'Refreshed; the state'), ...appErrors },
    }),
    async (c) => {
      await spools.refresh({ after: true });
      return c.json(status(c), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/spools',
      ...allow(...SPOOL_ROLES),
      tags: ['Spools'],
      summary: 'Search the spool copy',
      description:
        'The spools of the copy whose name, material, colour, colour code or maker contain every word of `q`, ' +
        "by name – for the panel's “link an existing spool” dialog. Answers from the copy, without the app.",
      request: { query: SpoolSearchQuerySchema },
      responses: {
        200: jsonContent(SpoolListSchema, 'The spools found'),
        400: errorResponses[400],
        503: errorResponses[503],
      },
    }),
    (c) => {
      const { q, limit } = c.req.valid('query');
      return c.json(spools.search(q, limit), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/spools/by-nfc-uid/{uid}',
      ...allow(...SPOOL_ROLES),
      tags: ['Spools'],
      summary: 'The spool of a tag',
      description:
        'The spool of the copy whose NFC tag has this UID. Answers from the copy, without the app.',
      request: { params: NfcUidParamSchema },
      responses: {
        200: jsonContent(SpoolSchema, 'The spool'),
        400: errorResponses[400],
        404: { description: 'No spool has this tag (`not_found`)', content: errorContent },
        503: errorResponses[503],
      },
    }),
    (c) => c.json(spools.byNfcUid(c.req.valid('param').uid), 200),
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/spools/by-tray-uuid/{uuid}',
      ...allow(...SPOOL_ROLES),
      tags: ['Spools'],
      summary: 'The spool of an original Bambu spool',
      description:
        'The spool of the copy with this Bambu spool ID (`tray_uuid` as the AMS reports it). Answers from the ' +
        'copy, without the app.',
      request: { params: TrayUuidParamSchema },
      responses: {
        200: jsonContent(SpoolSchema, 'The spool'),
        400: errorResponses[400],
        404: { description: 'No spool has this ID (`not_found`)', content: errorContent },
        503: errorResponses[503],
      },
    }),
    (c) => c.json(spools.byTrayUuid(c.req.valid('param').uuid), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/spools',
      ...allow(...SPOOL_ROLES),
      tags: ['Spools'],
      summary: 'Create a spool in the app',
      description:
        'Creates a filament spool in the app’s inventory (category Filament) with its tag UID or Bambu spool ID ' +
        'and puts it into the copy at once. Writing the tag is a request of its own (`POST /api/nfc/write`). An ' +
        'error of the app’s validation comes back as 400 with the app’s fields in `details` (`app.<field>`).',
      request: { body: jsonBody(SpoolCreateSchema) },
      responses: {
        201: jsonContent(SpoolSchema, 'Created'),
        400: errorResponses[400],
        409: { description: CONFLICT_DESCRIPTION, content: conflictContent },
        ...appErrors,
      },
    }),
    async (c) => c.json(await spools.create(c.req.valid('json'), { language: language(c) }), 201),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/spools/{id}/link',
      ...allow(...SPOOL_ROLES),
      tags: ['Spools'],
      summary: 'Link a spool of the app to a tag or a Bambu spool',
      description:
        'Gives a spool of the app the tag UID and/or the Bambu spool ID (and optionally the filament ID) and puts it ' +
        'into the copy at once. Only these keys change in the app, through its key-only route (app v1.8.1 or ' +
        'newer; an older app is 503 `unavailable` and nothing changes), so every other value stays as the app has ' +
        'it. A spool that already has another one is refused unless `replace` is `true`; one that already has ' +
        'these values is answered unchanged.',
      request: { params: SpoolIdParamSchema, body: jsonBody(SpoolLinkSchema) },
      responses: {
        200: jsonContent(SpoolSchema, 'Linked'),
        400: errorResponses[400],
        404: {
          description: 'The app has no filament spool with this ID (`not_found`)',
          content: errorContent,
        },
        409: { description: CONFLICT_DESCRIPTION, content: conflictContent },
        ...appErrors,
      },
    }),
    async (c) =>
      c.json(await spools.link(c.req.valid('param').id, c.req.valid('json'), { language: language(c) }), 200),
  );

  return app;
}
