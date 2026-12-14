import { createRoute, z } from '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { createRouter, errorResponses, jsonContent } from '../src/lib/openapi.ts';
import type { ErrorResponse } from '../src/shared/schemas.ts';
import { VERSION } from '../src/version.ts';
import { as, testConfig } from './helpers.ts';

type OpenApiDocument = {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Record<string, { summary?: string; tags?: string[] }>>;
  components?: { schemas?: Record<string, unknown> };
};

describe('GET /api/openapi.json', () => {
  it('describes the API from the schemas of the routes', async () => {
    const res = await createApp(testConfig()).request('/api/openapi.json', { headers: as() });
    const doc = (await res.json()) as OpenApiDocument;

    expect(res.status).toBe(200);
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info).toMatchObject({ title: 'Bonzai Backend API', version: VERSION });
    expect(doc.paths['/api/health']?.get).toMatchObject({ summary: 'Health check', tags: ['Bridge'] });
    expect(doc.components?.schemas).toHaveProperty('Health');
  });

  it('gives every operation a summary and a tag', async () => {
    const res = await createApp(testConfig()).request('/api/openapi.json', { headers: as() });
    const doc = (await res.json()) as OpenApiDocument;

    for (const [path, operations] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        expect(operation.summary, `${method} ${path}`).toBeTruthy();
        expect(operation.tags?.length, `${method} ${path}`).toBeGreaterThan(0);
      }
    }
  });
});

describe('validation of a request', () => {
  // A route only for this test: the hook of `createRouter` turns zod's error into the uniform answer.
  function appWithPlateRoute() {
    const router = createRouter();
    router.openapi(
      createRoute({
        method: 'get',
        path: '/api/test/plates/{plate}',
        tags: ['Test'],
        summary: 'A plate',
        request: { params: z.object({ plate: z.coerce.number().int().min(1) }) },
        responses: {
          200: jsonContent(z.object({ plate: z.number() }), 'The plate'),
          400: errorResponses[400],
        },
      }),
      (c) => c.json({ plate: c.req.valid('param').plate }, 200),
    );
    const app = createApp(testConfig());
    app.route('/', router);
    return app;
  }

  it('passes valid input on, converted', async () => {
    const res = await appWithPlateRoute().request('/api/test/plates/2', { headers: as() });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ plate: 2 });
  });

  it('answers invalid input with 400 and the field concerned', async () => {
    const res = await appWithPlateRoute().request('/api/test/plates/0', {
      headers: as('admin', { 'Accept-Language': 'de' }),
    });
    const { error } = (await res.json()) as ErrorResponse;

    expect(res.status).toBe(400);
    expect(error.code).toBe('validation_error');
    expect(error.message).toMatch(/^Ungültige Eingabe: plate: /);
    expect(error.details).toHaveLength(1);
    expect(error.details?.[0]?.path).toBe('plate');
  });
});
