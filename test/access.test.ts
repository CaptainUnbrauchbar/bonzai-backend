import { createRoute, z } from '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
import { allow } from '../src/lib/auth.ts';
import { silentLogger } from '../src/lib/log.ts';
import { createTicketStore } from '../src/lib/tickets.ts';
import { createRouter, jsonContent } from '../src/lib/openapi.ts';
import { ROLES, type Role } from '../src/shared/roles.ts';
import type { ErrorResponse } from '../src/shared/schemas.ts';
import { APP_ORIGIN, as, TEST_TOKENS, testApp, testPrinter } from './helpers.ts';

const codeOf = async (res: Response) => ((await res.json()) as ErrorResponse).error.code;

describe('tokens', () => {
  it('refuses a request without a token', async () => {
    const res = await testApp().request('/api/health');

    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    expect(await res.json()).toEqual({
      error: {
        code: 'unauthorized',
        message: 'This request needs a token: Authorization: Bearer <token> or X-API-Key: <token>.',
      },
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

  it.each(ROLES)('accepts the %s token in X-API-Key, as OrcaSlicer sends it', async (role) => {
    const res = await testApp().request('/api/health', { headers: { 'X-API-Key': TEST_TOKENS[role] } });

    expect(res.status).toBe(200);
  });

  it.each([
    ['an unknown token', 'not-one-of-the-three-tokens-0123456789'],
    ['a token that only starts right', 'test-slicer-token-0123456789abcdefgh'],
    ['an empty header', ''],
    ['two words', `${TEST_TOKENS.admin} ${TEST_TOKENS.admin}`],
    ['a bearer header in it', `Bearer ${TEST_TOKENS.admin}`],
  ])('refuses %s in X-API-Key', async (_name, key) => {
    const res = await testApp().request('/api/health', { headers: { 'X-API-Key': key } });

    expect(res.status).toBe(401);
    expect(await codeOf(res)).toBe('unauthorized');
  });

  it('accepts both headers when they carry the same token', async () => {
    const res = await testApp().request('/api/health', {
      headers: as('slicer', { 'X-API-Key': TEST_TOKENS.slicer }),
    });

    expect(res.status).toBe(200);
  });

  it.each([
    ['admin in Authorization, slicer in X-API-Key', as('admin', { 'X-API-Key': TEST_TOKENS.slicer })],
    ['slicer in Authorization, admin in X-API-Key', as('slicer', { 'X-API-Key': TEST_TOKENS.admin })],
    [
      'a valid token and an unknown one',
      as('admin', { 'X-API-Key': 'not-one-of-the-three-tokens-0123456789' }),
    ],
  ])('refuses two different tokens in the two headers (%s)', async (_name, headers) => {
    const res = await testApp().request('/api/health', { headers });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: {
        code: 'unauthorized',
        message: 'Authorization and X-API-Key carry different tokens. Send one token.',
      },
    });
  });

  it('refuses a malformed Authorization header even beside a valid X-API-Key', async () => {
    const res = await testApp().request('/api/health', {
      headers: { Authorization: 'Basic dGVzdDp0ZXN0', 'X-API-Key': TEST_TOKENS.admin },
    });

    expect(res.status).toBe(401);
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
    expect(security).toEqual([{ bearer: [] }, { api_key: [] }]);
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

  it.each(all)(
    '$method $path decides the same with the token in X-API-Key',
    async ({ method, url, roles }) => {
      const app = testApp();

      for (const role of ROLES) {
        const res = await app.request(url, { method, headers: { 'X-API-Key': TEST_TOKENS[role] } });
        if (roles.includes(role)) {
          expect([401, 403], `${role} is named`).not.toContain(res.status);
        } else {
          expect(res.status, `${role} is not named`).toBe(403);
        }
      }
    },
  );

  // The slicer's key travels with OrcaSlicer's upload and its Device tab page: it may upload, read the printer and
  // watch the camera, and nothing that controls anything. A route that adds the slicer belongs on this list.
  it('let the slicer upload, read the printer and watch the camera, and nothing else', () => {
    const slicer = all
      .filter(({ roles }) => roles.includes('slicer'))
      .map(({ method, path }) => `${method} ${path}`)
      .sort();

    expect(slicer).toEqual([
      'GET /api/camera',
      'GET /api/camera/live',
      'GET /api/health',
      'GET /api/printer',
      'GET /api/printer/live',
      'GET /api/version',
      'POST /api/camera/live/ticket',
      'POST /api/files/local',
      'POST /api/printer/live/ticket',
    ]);
  });
});

/** The app with one more route only for the admin, a WebSocket path a ticket can be issued for. */
function appWithAdminSocket(tickets: ReturnType<typeof createTicketStore>) {
  const router = createRouter();
  router.openapi(
    createRoute({
      method: 'get',
      path: '/api/test/admin-socket',
      ...allow('admin'),
      tags: ['Test'],
      summary: 'Only for the admin',
      responses: { 200: jsonContent(z.object({ done: z.boolean() }), 'Done') },
    }),
    (c) => c.json({ done: true }, 200),
  );
  const app = testApp({}, silentLogger, testPrinter(), { tickets });
  app.route('/', router);
  return app;
}

describe('the live WebSocket and its ticket', () => {
  it('are for the admin, the panel and the slicer (the OrcaSlicer page)', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/printer']?.get?.['x-roles']).toEqual(['admin', 'panel', 'slicer']);
    expect(doc.paths['/api/printer/live']?.get?.['x-roles']).toEqual(['admin', 'panel', 'slicer']);
    expect(doc.paths['/api/printer/live/ticket']?.post?.['x-roles']).toEqual(['admin', 'panel', 'slicer']);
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
    const app = appWithAdminSocket(tickets);
    const slicer = tickets.issue('slicer', '/api/test/admin-socket').ticket;
    const admin = tickets.issue('admin', '/api/test/admin-socket').ticket;

    expect(
      (await app.request(`/api/test/admin-socket?ticket=${slicer}`, { headers: handshake })).status,
    ).toBe(403);
    expect((await app.request(`/api/test/admin-socket?ticket=${admin}`, { headers: handshake })).status).toBe(
      200,
    );
  });

  it("take the slicer's ticket, which OrcaSlicer's page fetches with X-API-Key", async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });

    const fetched = await app.request('/api/printer/live/ticket', {
      method: 'POST',
      headers: { 'X-API-Key': TEST_TOKENS.slicer },
    });
    expect(fetched.status).toBe(200);
    const { ticket } = (await fetched.json()) as { ticket: string };

    const res = await app.request(`/api/printer/live?ticket=${ticket}`, { headers: handshake });
    expect([401, 403]).not.toContain(res.status);
    expect(tickets.size).toBe(0);
  });

  it('let X-API-Key win over a ticket in a handshake, as Authorization does, and leave the ticket unused', async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });
    const { ticket } = tickets.issue('admin', '/api/printer/live');

    const res = await app.request(`/api/printer/live?ticket=${ticket}`, {
      headers: { ...handshake, 'X-API-Key': 'not-one-of-the-three-tokens-0123456789' },
    });

    expect(res.status).toBe(401);
    expect(tickets.size).toBe(1);
    const ok = await app.request(`/api/printer/live?ticket=${ticket}`, {
      headers: { ...handshake, 'X-API-Key': TEST_TOKENS.panel },
    });
    expect([401, 403]).not.toContain(ok.status);
    expect(tickets.size).toBe(1);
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
  it('are for the admin, the panel and the slicer (the OrcaSlicer page)', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/camera']?.get?.['x-roles']).toEqual(['admin', 'panel', 'slicer']);
    expect(doc.paths['/api/camera/live']?.get?.['x-roles']).toEqual(['admin', 'panel', 'slicer']);
    expect(doc.paths['/api/camera/live/ticket']?.post?.['x-roles']).toEqual(['admin', 'panel', 'slicer']);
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

  it("take the slicer's camera ticket", async () => {
    const tickets = createTicketStore();
    const app = testApp({}, silentLogger, testPrinter(), { tickets });
    const { ticket } = tickets.issue('slicer', '/api/camera/live');

    const res = await app.request(`/api/camera/live?ticket=${ticket}`, { headers: handshake });

    // No camera in the test configuration: past the token and the kind, the route answers 503.
    expect(res.status).toBe(503);
    expect(tickets.size).toBe(0);
  });
});

describe('the touch panel', () => {
  // The panel token sits behind the kiosk proxy on the server: it runs the queue, the plate and the slots at the
  // printer, and never uploads a file, sends G-code, changes settings or the print speed. A route that adds the
  // panel belongs on this list.
  it('may do what it needs at the printer and nothing else', async () => {
    const panel = (await operations())
      .filter(({ roles }) => roles.includes('panel'))
      .map(({ method, path }) => `${method} ${path}`);

    expect(panel).not.toContain('POST /api/jobs');
    expect(panel).not.toContain('POST /api/files/local');
    expect(panel).not.toContain('POST /api/printer/speed');
    // The link to a print request is the app's bookkeeping.
    expect(panel).not.toContain('PUT /api/jobs/{id}/request');
    for (const operation of [
      'PATCH /api/jobs/{id}',
      'DELETE /api/jobs/{id}',
      'POST /api/jobs/{id}/release',
      'POST /api/jobs/{id}/hold',
      'POST /api/jobs/{id}/move',
      'POST /api/jobs/{id}/requeue',
    ]) {
      expect(panel).toContain(operation);
    }
  });
});

describe('queue and plate routes', () => {
  it('let the panel run the queue but never upload a file, and never grant the slicer queue access', async () => {
    const doc = await documentOf(testApp());

    // Admin only: the upload of a file (the slicer uploads through POST /api/files/local), the print speed
    expect(doc.paths['/api/jobs']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/files/local']?.post?.['x-roles']).toEqual(['slicer', 'admin']);
    expect(doc.paths['/api/printer/speed']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/jobs/{id}/request']?.put?.['x-roles']).toEqual(['admin']);

    // Admin and panel: queue management at the printer (owner, 2026-12-18); releasing never touches the plate
    expect(doc.paths['/api/jobs/{id}']?.delete?.['x-roles']).toEqual(['admin', 'panel']);
    // Slots chosen by hand and print options of a job on hold (to-do `bridge-job-edit-api`)
    expect(doc.paths['/api/jobs/{id}']?.patch?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/release']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/hold']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/move']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/requeue']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    // Power off after the print (AP-44, the owner's decision of 2026-12-19): set in the app and on the panel
    expect(doc.paths['/api/jobs/{id}/power-off-after']?.put?.['x-roles']).toEqual(['admin', 'panel']);

    // Admin and panel: reading queue/jobs/plate, confirming plate, setting/detecting plate type, ignoring warnings, cancelling active job
    expect(doc.paths['/api/plate']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/plate/confirm']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/plate/type']?.put?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/plate/detect']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/printer/ignore']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/queue']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/thumbnail']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/cancel']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/jobs/{id}/preflight']?.post?.['x-roles']).toEqual(['admin', 'panel']);
  });
});

describe('NFC routes', () => {
  it('are for the admin and the panel; the mock reader is for the admin only', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/nfc']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/nfc/write']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/nfc/write']?.delete?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/nfc/mock/tag']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/nfc/mock/tag']?.delete?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/nfc/mock/reader']?.put?.['x-roles']).toEqual(['admin']);
  });
});

describe('slot routes', () => {
  it('are for the admin and the panel, never the slicer', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/slots']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/slots/{ams_id}/{tray_id}']?.put?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/slots/{ams_id}/{tray_id}']?.delete?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/slots/{ams_id}/{tray_id}/check']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/slots/{ams_id}/{tray_id}/reread']?.post?.['x-roles']).toEqual(['admin', 'panel']);
  });

  it('let only the admin take spools out of the simulated AMS and push them in', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/slots/mock/{ams_id}/{tray_id}/insert']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/slots/mock/{ams_id}/{tray_id}/remove']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/ams/mock/{ams_id}/drying/start']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/ams/mock/{ams_id}/drying/stop']?.post?.['x-roles']).toEqual(['admin']);
  });
});

describe('load window routes', () => {
  it('are for the admin and the panel, never the slicer', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/spool-load']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/spool-load']?.post?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/spool-load']?.delete?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/spool-load/slot']?.put?.['x-roles']).toEqual(['admin', 'panel']);
  });
});

describe('extended printer control routes (AP-42)', () => {
  it('are for the admin only: the panel never gets G-code, and none of the others yet', async () => {
    const doc = await documentOf(testApp());

    for (const path of [
      '/api/printer/temperature',
      '/api/printer/fan',
      '/api/printer/airduct',
      '/api/printer/gcode',
      '/api/printer/load',
      '/api/printer/unload',
    ]) {
      expect(doc.paths[path]?.post?.['x-roles'], path).toEqual(['admin']);
    }
  });
});

describe('history and outbox routes', () => {
  it('give the history to the admin and the panel, the outbox to the admin only, and neither to the slicer', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/history']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/outbox']?.get?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/outbox/{id}/retry']?.post?.['x-roles']).toEqual(['admin']);
    expect(doc.paths['/api/outbox/{id}']?.delete?.['x-roles']).toEqual(['admin']);
  });
});

describe('plug routes', () => {
  it('are for the admin and the panel, never the slicer', async () => {
    const doc = await documentOf(testApp());

    expect(doc.paths['/api/plug']?.get?.['x-roles']).toEqual(['admin', 'panel']);
    expect(doc.paths['/api/plug/switch']?.post?.['x-roles']).toEqual(['admin', 'panel']);
  });
});

describe('routes outside the OpenAPI document', () => {
  it('do not exist, apart from the document itself, the device page and the touch panel', async () => {
    const app = testApp();
    const documented = new Set((await operations()).map(({ method, path }) => `${method} ${path}`));

    const undocumented = app.routes
      .filter((route) => route.method !== 'ALL')
      .map((route) => `${route.method} ${route.path.replace(/:([^/]+)/g, '{$1}')}`)
      .filter((route) => !documented.has(route));

    // The device page (OrcaSlicer) and the touch panel (kiosk) are no API: outside /api, without a token.
    expect([...new Set(undocumented)].sort()).toEqual([
      'GET /api/openapi.json',
      'GET /device',
      'GET /device/',
      'GET /device/assets/{name}',
      'GET /panel',
      'GET /panel/',
      'GET /panel/assets/{name}',
    ]);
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
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('X-API-Key');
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
