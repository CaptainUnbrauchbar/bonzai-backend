// The printer as the app and the touch panel see it: one snapshot, read on demand. Changes as they happen follow
// over a WebSocket (step 1.10).

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { createRouter, jsonContent } from '../lib/openapi.ts';
import type { PrinterService } from '../services/printer/snapshot.ts';
import { PrinterSnapshotSchema } from '../shared/printer.ts';

export function printerRoutes(printer: PrinterService) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/printer',
      ...allow('admin', 'panel'),
      tags: ['Printer'],
      summary: 'Printer snapshot',
      description:
        'The state of the printer as the bridge knows it right now: connection, state, current print, ' +
        'temperatures, AMS, external spool, plate, firmware. A value the bridge does not know is `null`. ' +
        '`source` says whether a real printer or a simulation stands behind it; `schema_version` changes with ' +
        'every change an existing reader could misread. Provisional until the state model is built against ' +
        'recordings of the real printer.',
      responses: { 200: jsonContent(PrinterSnapshotSchema, 'The snapshot') },
    }),
    (c) => c.json(printer.snapshot(), 200),
  );

  return app;
}
