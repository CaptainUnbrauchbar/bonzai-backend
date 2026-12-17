import { createRoute, z } from '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { allow } from '../src/lib/auth.ts';
import { silentLogger } from '../src/lib/log.ts';
import { createTicketStore } from '../src/lib/tickets.ts';
import { createRouter, jsonContent } from '../src/lib/openapi.ts';
import { ROLES, type Role } from '../src/shared/roles.ts';
import type { ErrorResponse } from '../src/shared/schemas.ts';
import { APP_ORIGIN, as, testApp, testPrinter } from './helpers.ts';

const codeOf = async (res: Response) => ((await res.json()) as ErrorResponse).error.code;

describe('tokens', () => {
  it('refuses a request without a token', async () => {
    const res = await testApp().request('/api/health');

    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    expect(await res.json()).toEqual({
      error: { code: 'unauthorized', message: 'This request needs a token: Authorization: Bearer <token>.' },
    });
  });

  it.each([
    ['an unknown token', 'Bearer not-one-of-the-three-tokens-0123456789'],
    ['a token that only starts right', 'Bearer test-admin-token-0123456789abcdefghi'],
    ['another scheme', 'Basic dGVzdDp0ZXN0'],
    ['no token after the scheme', 'Bearer'],
  ])('refuses %s', async (_name, header) => {
    const res = await testApp().request('/api/health', { headers: { Authorization: header } });

    expect(res.status).toBe(401);
    expect(await codeOf(res)).toBe('unauthorized');
  });

  it.each(ROLES)('accepts the %s token', async (role) => {
    const res = await testApp().request('/api/health', { headers: as(role) });

    expect(res.status).toBe(200);
  });

  it('does not tell a caller without a token which paths exist', async () => {
    const app = testApp();

    expect((await app.request('/api/does-not-exist')).status).toBe(401);
    expect((await app.request('/api/does-not-exist', { headers: as() })).status).toBe(404);
  });

  it('keeps the OpenAPI document behind a token as well', async () => {
    const app = testApp();

    expect((await app.request('/api/openapi.json')).status).toBe(401);
    expect((await app.request('/api/openapi.json', { headers: as('panel') })).status).toBe(200);
  });

  it('refuses the kinds of token a route does not name', async () => {
    const router = createRouter();
    router.openapi(
      createRoute({
        method: 'post',
        path: '/api/test/admin-only',
        ...allow('admin'),
        tags: ['Test'],
        summary: 'Only for the admin',
        responses: { 200: jsonContent(z.object({ done: z.boolean() }), 'Done') },
      }),
      (c) => c.json({ done: true }, 200),
    );
    const app = testApp();
    app.route('/', router);
    const call = (role: Role) => app.request('/api/test/admin-only', { method: 'POST', headers: as(role) });

    expect((await call('admin')).status).toBe(200);
    for (const role of ['panel', 'slicer'] as const) {
      const res = await call(role);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: { code: 'forbidden', message: 'This kind of token may not do that.' },
      });
    }
  });
});

type Operation = { 'x-roles'?: Role[]; security?: Record<string, string[]>[] };
type OpenApiDocument = { paths: Record<string, Record<string, Operation>> };

async function documentOf(app: ReturnType<typeof testApp>): Promise<OpenApiDocument> {
  return (await (await app.request('/api/openapi.json', { headers: as() })).json()) as OpenApiDocument;
}

/** Every operation of the document as method, path with sample parameters, and the kinds it accepts. */
async function operations() {
  const app = testApp();
  const doc = await documentOf(app);
  return Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({
      method: method.toUpperCase(),
      path,
      url: path.replace(/\{[^}]+\}/g, '1'),
      roles: operation['x-roles'] ?? [],
      security: operation.security ?? [],
    })),
  );
}

describe('every route of the OpenAPI document', async () => {
  const all = await operations();

  it('exists', () => {
    expect(all.length).toBeGreaterThan(0);
  });

  it.each(all)('$method $path names the kinds of token it accepts', ({ roles, security }) => {
    expect(roles.length).toBeGreaterThan(0);
    expect(roles.every((role) => ROLES.includes(role))).toBe(true);
    expect(security).toEqual([{ bearer: [] }]);
  });

  it.each(all)('$method $path refuses a request without a token', async ({ method, url }) => {
    const res = await testApp().request(url, { method });

    expect(res.status).toBe(401);
  });

  it.each(all)('$method $path refuses every other kind of token', async ({ method, url, roles }) => {
    const app = testApp();

    for (const role of ROLES) {
      const res = await app.request(url, { method, headers: as(role) });
      if (roles.includes(role)) {
        expect([401, 403], `${role} is named`).not.toContain(res.status);
      } else {
        expect(res.status, `${role} is not named`).toBe(403);
      }
    }
  });
});

describe('the live WebSocket and its ticket', () => {
  it('are for the admin and the panel only', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/printer/live']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/live/ticket']?.post?.['x-roles']).toEqual(['admin', 'panel']);
  });

  const handshake = { Upgrade: 'websocket', Connection: 'Upgrade' };

  it('take a ticket in place of a token in a WebSocket handshake only, and leave it unused otherwise', async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });
    const { ticket } = tickets.issue('admin', '/api/printer/live');

    expect((await app.request(`/api/printer/live?ticket=${ticket}`)).status).toBe(401);
    expect(tickets.size).toBe(1);
    // Past the token check: what answers is the upgrade, which needs the real server (test/live-socket.test.ts).
    const res = await app.request(`/api/printer/live?ticket=${ticket}`, { headers: handshake });
    expect([401, 403]).not.toContain(res.status);
    expect(tickets.size).toBe(0);
  });

  it('give a ticket the rights of the kind of token that fetched it, and no more', async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });
    const { ticket } = tickets.issue('slicer', '/api/printer/live');

    const res = await app.request(`/api/printer/live?ticket=${ticket}`, { headers: handshake });

    expect(res.status).toBe(403);
  });

  it('refuse a ticket on another path, also in a handshake', async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });
    const { ticket } = tickets.issue('admin', '/api/printer/live');

    const res = await app.request(`/api/health?ticket=${ticket}`, { headers: handshake });

    expect(res.status).toBe(401);
    expect(((await res.json()) as ErrorResponse).error.message).toContain('ticket');
  });
});

describe('the camera, its WebSocket and its ticket', () => {
  it('are for the admin and the panel only', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/camera']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/camera/live']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/camera/live/ticket']?.post?.['x-roles']).toEqual(['admin', 'panel']);
  });

  const handshake = { Upgrade: 'websocket', Connection: 'Upgrade' };

  it('take a camera ticket on the camera path only', async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });
    const camera = tickets.issue('admin', '/api/camera/live').ticket;
    const live = tickets.issue('admin', '/api/printer/live').ticket;

    expect((await app.request(`/api/printer/live?ticket=${camera}`, { headers: handshake })).status).toBe(
      401,
    );
    expect((await app.request(`/api/camera/live?ticket=${live}`, { headers: handshake })).status).toBe(401);
    expect(tickets.size).toBe(0);
  });

  it('give a camera ticket the rights of the kind of token that fetched it', async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });
    const { ticket } = tickets.issue('slicer', '/api/camera/live');

    const res = await app.request(`/api/camera/live?ticket=${ticket}`, { headers: handshake });

    expect(res.status).toBe(403);
  });
});

describe('queue and plate routes', () => {
  it('never grant the panel file upload or queue management, and never grant the slicer queue access', async () => {
    const doc = await documentOf(testApp());

    // Admin only: upload and queue management
    expect(doc.paths['/api/jobs']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/jobs/{id}']?.delete?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/jobs/{id}/release']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/jobs/{id}/hold']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/jobs/{id}/move']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/jobs/{id}/requeue']?.post?.['x-roles']).toEqual(['admin']);

    // Admin and panel: reading queue/jobs/plate, confirming plate, setting plate type, cancelling active job
    expect(doc.paths['/api/plate']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/plate/confirm']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/plate/type']?.put?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/queue']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/thumbnail']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/cancel']?.post?.['x-roles']).toEqual(['admin', 'panel']);
  });
});

describe('routes outside the OpenAPI document', () => {
  it('do not exist, apart from the document itself', async () => {
    const app = testApp();
    const documented = new Set((await operations()).map(({ method, path }) => `${method} ${path}`));

    const undocumented = app.routes
      .filter((route) => route.method !== 'ALL')
      .map((route) => `${route.method} ${route.path.replace(/:([^/]+)/g, '{$1}')}`)
      .filter((route) => !documented.has(route));

    expect([...new Set(undocumented)]).toEqual(['GET /api/openapi.json']);
  });
});

describe('origins', () => {
  const preflight = (origin: string) =>
    testApp().request('/api/health', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });

  it("answers the preflight of the app's origin without a token", async () => {
    const res = await preflight(APP_ORIGIN);

    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(APP_ORIGIN);
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });

  it('gives the preflight of another origin nothing to go on', async () => {
    const res = await preflight('https://evil.example');

    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it("accepts a request from the app's origin and says so", async () => {
    const res = await testApp().request('/api/health', {
      headers: as('admin', { Origin: APP_ORIGIN }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(APP_ORIGIN);
  });

  it('lets the app read an error answer too', async () => {
    const res = await testApp().request('/api/health', { headers: { Origin: APP_ORIGIN } });

    expect(res.status).toBe(401);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(APP_ORIGIN);
  });

  it.each(['https://evil.example', 'null', 'http://127.0.0.1:9999'])(
    'refuses a request from %s even with a valid token',
    async (origin) => {
      const res = await testApp().request('/api/health', {
        headers: as('admin', { Origin: origin }),
      });

      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('forbidden');
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    },
  );

  it.each(['http://127.0.0.1:8787', 'http://localhost:8787'])(
    'accepts the page the bridge itself serves on loopback (%s)',
    async (origin) => {
      const res = await testApp().request('/api/health', {
        headers: as('panel', { Origin: origin }),
      });

      expect(res.status).toBe(200);
    },
  );

  it('accepts a request without an Origin header: a script or the slicer', async () => {
    const res = await testApp().request('/api/health', { headers: as('slicer') });

    expect(res.status).toBe(200);
  });
});
