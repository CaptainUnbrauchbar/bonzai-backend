// The app client's progress snapshot over HTTP (contract 1, section 6): `PUT /api/bridge/requests/{id}/progress`,
// never sent again once the app may have seen it, the app's answer read, a 404 for a request the app does not have.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRequestError, createAppClient } from '../../src/adapters/app/client.ts';
import type { ProgressBody } from '../../src/shared/channel.ts';
import { FAKE_APP_TOKEN, startFakeAppServer, type FakeAppServer } from './fake-app-server.ts';

let server: FakeAppServer;

beforeEach(async () => {
  server = await startFakeAppServer();
});

afterEach(async () => {
  await server.close();
});

const client = () =>
  createAppClient({ url: server.url, token: FAKE_APP_TOKEN, timeoutMs: 1000, sleep: async () => undefined });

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
