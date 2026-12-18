// The print records (AP-27): one per print, of a queue job or of a print started at the printer's screen, newest
// first. For the touch panel and the app (admin); not for the slicer.

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { unavailable } from '../lib/errors.ts';
import { createRouter, errorResponses, jsonContent } from '../lib/openapi.ts';
import type { PrintHistory } from '../services/history/service.ts';
import { HistoryPageSchema, HistoryQuerySchema } from '../shared/history.ts';

/** The kinds of token that read the history. */
export const HISTORY_ROLES = ['admin', 'panel'] as const;

export type HistoryRouteDeps = {
  /** `null`: no print records (tests of other areas). */
  history: PrintHistory | null;
};

export function historyRoutes({ history }: HistoryRouteDeps) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/history',
      ...allow(...HISTORY_ROLES),
      tags: ['History'],
      summary: 'The print records',
      description:
        'One record per print, newest first: a job of the queue (from the sent start command on, also one that ' +
        'ended before it reached the printer) or a print started at the printer’s screen (`source: printer`, no ' +
        'file data). Times, duration, result, the outcome a person gave with the plate confirmation, how far it ' +
        'got, and per filament of the file the slicer’s grams and the slot and spool it was fed from at the start. ' +
        'A record that runs has `result: null`. Page with `limit` and `before` (the `next_before` of a page).',
      request: { query: HistoryQuerySchema },
      responses: {
        200: jsonContent(HistoryPageSchema, 'The records'),
        400: errorResponses[400],
        503: errorResponses[503],
      },
    }),
    (c) => {
      if (!history) throw unavailable((m) => m.history.off);
      const { limit, before } = c.req.valid('query');
      return c.json(history.page(limit, before), 200);
    },
  );

  return app;
}
