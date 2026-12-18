// The app client's calls to the channel over HTTP (contract 1): the progress snapshot (section 6,
// `PUT /api/bridge/requests/{id}/progress`) – never sent again once the app may have seen it, the app's answer read, a
// 404 for a request the app does not have – and the bridge's clock in `X-Bridge-Time` on every call to `/api/bridge/*`.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRequestError, createAppClient, type AppClientOptions } from '../../src/adapters/app/client.ts';
import type { ProgressBody } from '../../src/shared/channel.ts';
import { FAKE_APP_TOKEN, startFakeAppServer, type FakeAppServer } from './fake-app-server.ts';

let server: FakeAppServer;

beforeEach(async () => {
  server = await startFakeAppServer();
});

afterEach(async () => {
  await server.close();
});

const client = (overrides: Partial<AppClientOptions> = {}) =>
  createAppClient({
    url: server.url,
    token: FAKE_APP_TOKEN,
    timeoutMs: 1000,
    sleep: async () => undefined,
    ...overrides,
  });

const SNAPSHOT: ProgressBody = {
  job_id: 41,
  state: 'printing',
  percent: 42,
  layer: 120,
  total_layers: 300,
  remaining_minutes: 95,
  expected_end_at: '2026-12-18T15:38:00Z',
  captured_at: '2026-12-18T14:03:00Z',
};

describe('putProgress', () => {
  it('puts the snapshot to the request’s path, without an idempotency key, and reads the answer', async () => {
    expect(await client().putProgress(7, SNAPSHOT)).toEqual({ stored: true });
    expect(await client().putProgress(7, { ...SNAPSHOT, captured_at: '2026-12-18T14:02:00Z' })).toEqual({
      stored: false,
      reason: 'older',
    });

    expect(server.requests.map((request) => [request.method, request.url, request.idempotencyKey])).toEqual([
      ['PUT', '/api/bridge/requests/7/progress', undefined],
      ['PUT', '/api/bridge/requests/7/progress', undefined],
    ]);
    expect(server.requests[0]?.body).toEqual(SNAPSHOT);
  });

  it('never sends a snapshot again after a 5xx: it is dropped', async () => {
    server.script.push({ kind: 'status', status: 503 });

    const error = await client()
      .putProgress(7, SNAPSHOT)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppRequestError);
    expect(server.requests).toHaveLength(1);
  });

  it('reports the 404 of a request the app does not have', async () => {
    server.script.push({
      kind: 'status',
      status: 404,
      body: { error: { code: 'not_found', message: 'No.' } },
    });

    const error = (await client()
      .putProgress(7, SNAPSHOT)
      .catch((e: unknown) => e)) as AppRequestError;

    expect(error).toMatchObject({ failure: 'not_found', status: 404 });
  });
});

describe('X-Bridge-Time', () => {
  it('carries the bridge’s clock on every call to the channel, set anew for each attempt, and never elsewhere', async () => {
    let seconds = 0;
    const app = client({ now: () => new Date(Date.UTC(2026, 11, 18, 14, 3, seconds++)) });

    await app.hello();
    // A delivery that meets a 503 goes again: the repeat carries the clock of its own attempt.
    server.script.push({ kind: 'status', status: 503 });
    await app.deliver({
      method: 'POST',
      path: '/api/bridge/events',
      body: { events: [] },
      idempotencyKey: '0193e3a2-7c1e-4b3a-9d5e-2f1d3b4c5a6e',
    });
    await app.deliver({
      method: 'POST',
      path: '/api/bridge/bookings',
      body: { bookings: [] },
      idempotencyKey: '0193e3a2-7c1e-4b3a-9d5e-2f1d3b4c5a6f',
    });
    await app.putProgress(7, SNAPSHOT);
    await app.listFilaments();
    await app.getItem(1);

    expect(
      server.requests.map((request) => [request.method, request.url.split('?')[0], request.bridgeTime]),
    ).toEqual([
      ['GET', '/api/bridge/hello', '2026-12-18T14:03:00Z'],
      ['POST', '/api/bridge/events', '2026-12-18T14:03:01Z'],
      ['POST', '/api/bridge/events', '2026-12-18T14:03:02Z'],
      ['POST', '/api/bridge/bookings', '2026-12-18T14:03:03Z'],
      ['PUT', '/api/bridge/requests/7/progress', '2026-12-18T14:03:04Z'],
      ['GET', '/api/admin/inventory/items', undefined],
      ['GET', '/api/admin/inventory/items/1', undefined],
    ]);
  });
});
