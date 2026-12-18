// A fake of the app's HTTP API on 127.0.0.1 for the tests of the app client: the inventory routes the bridge uses,
// backed by the in-memory fake app, the intake for the outbox's deliveries under `/api/bridge/` (the fake app's
// receiver, once per `Idempotency-Key`), the app's token check and error format, and scripted answers (a status, a
// delay, a dropped connection) for the next requests.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AppRequestError } from '../../src/adapters/app/client.ts';
import { createFakeApp, type FakeAppControls, type SeedItem } from '../../src/adapters/app/fake.ts';

/** A made-up token in the app's form. */
export const FAKE_APP_TOKEN = 'pq_' + 'T0k3nT0k3nT0k3nT0k3nT0k3nT0k3nT0k3nT0k3nT0k';

export type ScriptStep =
  | { kind: 'status'; status: number; body?: unknown; raw?: string }
  | { kind: 'delay'; ms: number }
  | { kind: 'drop' };

export type FakeAppServer = {
  url: string;
  controls: FakeAppControls;
  /** Consumed one per request, before the request is answered normally. */
  script: ScriptStep[];
  requests: {
    method: string;
    url: string;
    authorization: string | undefined;
    language: string | undefined;
    idempotencyKey: string | undefined;
    bridgeTime: string | undefined;
    body: unknown;
  }[];
  /** `false`: the app ignores `limit` and `offset`, as before AP-32. */
  setPaging(paging: boolean): void;
  /** `false`: the token is valid but its person is no admin (403). */
  setAdmin(admin: boolean): void;
  close(): Promise<void>;
};

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? undefined : (JSON.parse(text) as unknown);
}

export async function startFakeAppServer(items?: readonly SeedItem[]): Promise<FakeAppServer> {
  const { inventory, delivery, controls } = createFakeApp({
    items,
    now: () => new Date('2026-12-18T10:00:00Z'),
  });
  const script: ScriptStep[] = [];
  const requests: FakeAppServer['requests'] = [];
  let admin = true;
  let paging = true;

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      authorization: req.headers.authorization,
      language: req.headers['accept-language'],
      idempotencyKey: req.headers['idempotency-key'] as string | undefined,
      bridgeTime: req.headers['x-bridge-time'] as string | undefined,
      body,
    });
    let step = script.shift();
    if (step?.kind === 'delay') {
      const { ms } = step;
      await new Promise((resolve) => setTimeout(resolve, ms));
      step = undefined;
    }
    if (step?.kind === 'drop') {
      req.socket.destroy();
      return;
    }
    if (step?.kind === 'status') {
      res.writeHead(step.status, { 'Content-Type': 'application/json' });
      res.end(step.raw ?? JSON.stringify(step.body ?? { error: { code: 'internal', message: 'Boom.' } }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${FAKE_APP_TOKEN}`) {
      return json(res, 401, { error: { code: 'unauthorized', message: 'Not signed in.' } });
    }
    if (!admin) return json(res, 403, { error: { code: 'forbidden', message: 'Admins only.' } });

    const url = new URL(req.url ?? '/', 'http://fake');
    const itemPath = /^\/api\/admin\/inventory\/items\/(\d+)$/.exec(url.pathname);
    const spoolFieldsPath = /^\/api\/admin\/inventory\/items\/(\d+)\/spool-fields$/.exec(url.pathname);
    try {
      if (req.method === 'GET' && url.pathname === '/api/admin/inventory/items') {
        const { items } = await inventory.listFilaments();
        const limit = url.searchParams.get('limit');
        if (!paging || limit === null) return json(res, 200, { items });
        const offset = Number(url.searchParams.get('offset') ?? '0');
        return json(res, 200, { items: items.slice(offset, offset + Number(limit)) });
      }
      if (req.method === 'POST' && url.pathname === '/api/admin/inventory/items') {
        return json(res, 201, await inventory.createItem(body as never));
      }
      if (itemPath && req.method === 'GET')
        return json(res, 200, await inventory.getItem(Number(itemPath[1])));
      // Only the key-only route: a PATCH of the whole item is not served, so a bridge that sent one would see 404.
      if (spoolFieldsPath && req.method === 'PATCH') {
        return json(res, 200, await inventory.setSpoolFields(Number(spoolFieldsPath[1]), body as never));
      }
      if (req.method === 'GET' && url.pathname === '/api/bridge/hello') {
        return json(res, 200, await delivery.hello());
      }
      const progressPath = /^\/api\/bridge\/requests\/(\d+)\/progress$/.exec(url.pathname);
      if (progressPath && req.method === 'PUT') {
        return json(res, 200, await delivery.putProgress(Number(progressPath[1]), body as never));
      }
      if (url.pathname.startsWith('/api/bridge/') && (req.method === 'POST' || req.method === 'PUT')) {
        const idempotencyKey = req.headers['idempotency-key'];
        if (typeof idempotencyKey !== 'string')
          return json(res, 400, {
            error: { code: 'validation_error', message: 'Idempotency-Key is missing.' },
          });
        await delivery.deliver({ method: req.method, path: url.pathname, body, idempotencyKey });
        return json(res, 202, { accepted: true });
      }
      return json(res, 404, { error: { code: 'not_found', message: 'Unknown path.' } });
    } catch (error) {
      if (error instanceof AppRequestError && error.status)
        return json(res, error.status, { error: error.appError });
      throw error;
    }
  }

  const server = createServer((req, res) => {
    answer(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: { code: 'internal', message: 'Fake failed.' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    controls,
    script,
    requests,
    setPaging(value) {
      paging = value;
    },
    setAdmin(value) {
      admin = value;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** An address where nothing listens: a server that was opened and closed again. */
export async function closedAddress(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}
