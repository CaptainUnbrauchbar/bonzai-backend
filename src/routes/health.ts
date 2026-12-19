// Health check: is the bridge running, in which version, with real hardware or with mocks, which build of the touch
// panel it serves, and whether it has the texts of the printer's codes.

import { createRoute } from '@hono/zod-openapi';
import type { Config } from '../config.ts';
import { allow } from '../lib/auth.ts';
import type { HmsCatalogue } from '../services/hms/catalogue.ts';
import { createRouter, jsonContent } from '../lib/openapi.ts';
import { HealthSchema } from '../shared/schemas.ts';
import { VERSION } from '../version.ts';
import { panelBuild } from './panel.ts';

export function healthRoutes(config: Config, hms: HmsCatalogue) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/health',
      ...allow('admin', 'panel', 'slicer'),
      tags: ['Bridge'],
      summary: 'Health check',
      description: 'Answers as soon as the bridge accepts requests. Says nothing about the printer.',
      responses: { 200: jsonContent(HealthSchema, 'The bridge is running') },
    }),
    (c) =>
      c.json(
        {
          status: 'ok' as const,
          version: VERSION,
          mock_hardware: config.mockHardware,
          panel_build: panelBuild(),
          hms_texts: {
            loaded: hms.source !== null,
            ref: hms.source?.ref ?? null,
            hms: hms.size.hms,
            print_error: hms.size.print_error,
          },
        },
        200,
      ),
  );

  return app;
}
