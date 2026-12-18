// The draining body limit (src/lib/body-limit.ts) on a real HTTP server: a body over the limit is read to its end
// before the 413, within a bound in bytes and in time; past the bound the connection is closed.

import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drainingBodyLimit } from '../src/lib/body-limit.ts';
import { sendLikeABrowser } from './raw-http.ts';

const LIMIT = 1024;
const DRAIN_BYTES = 256 * 1024;
const DRAIN_MS = 400;

let server: ServerType;
let port: number;
/** What the handler behind the limit saw: the length of each body it got. */
let handled: number[];

beforeEach(async () => {
  handled = [];
  const app = new Hono();
  app.post(
    '/upload',
    drainingBodyLimit({
      maxSize: LIMIT,
      drainBytes: DRAIN_BYTES,
      drainMs: DRAIN_MS,
      onError: (c) => c.json({ error: 'too large' }, 413),
    }),
    async (c) => {
      const body = new Uint8Array(await c.req.arrayBuffer());
      handled.push(body.byteLength);
      return c.json({ length: body.byteLength }, 200);
    },
  );
  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const send = (options: {
  chunked: boolean;
  chunks: number;
  chunkBytes: number;
  intervalMs: number;
  contentLength?: number;
}) =>
  sendLikeABrowser({
    port,
    path: '/upload',
    headers: ['Content-Type: application/octet-stream'],
    ...options,
  });

describe('drainingBodyLimit', () => {
  it.each([
    ['with Content-Length', false],
    ['chunked', true],
  ])('passes a body within the limit on whole (%s)', async (_name, chunked) => {
    const result = await send({ chunked, chunks: 4, chunkBytes: 256, intervalMs: 0 });

    expect(result.status).toBe('HTTP/1.1 200 OK');
    expect(result.body).toEqual({ length: 1024 });
    expect(handled).toEqual([1024]);
  });

  it.each([
    ['with Content-Length', false],
    ['chunked', true],
  ])(
    'reads a body over the limit to its end, then answers 413 and keeps the connection (%s)',
    async (_n, chunked) => {
      const result = await send({ chunked, chunks: 8, chunkBytes: 16 * 1024, intervalMs: 20 });

      expect(result.sendError).toBeNull();
      expect(result.sent).toBe(8 * 16 * 1024);
      expect(result.status).toBe('HTTP/1.1 413 Payload Too Large');
      expect(result.head).not.toMatch(/\r\nconnection: close/i);
      expect(result.closedAfterMs).toBeNull();
      expect(handled).toEqual([]);
    },
  );

  it.each([
    ['with Content-Length', false],
    ['chunked', true],
  ])('stops reading past the bound in bytes and closes the connection (%s)', async (_n, chunked) => {
    // 1 MiB: far past the limit and the 256 KiB read beyond it. The client still sending past the bound may lose
    // the answer to the reset: that is the price of the bound.
    const result = await send({ chunked, chunks: 16, chunkBytes: 64 * 1024, intervalMs: 10 });

    expect(result.closedAfterMs !== null || result.sendError !== null).toBe(true);
    if (result.status !== null) {
      expect(result.status).toBe('HTTP/1.1 413 Payload Too Large');
      expect(result.head).toMatch(/\r\nconnection: close/i);
    }
    expect(handled).toEqual([]);
  });

  it('answers at once and closes when Content-Length announces more than the bound', async () => {
    const result = await send({
      chunked: false,
      contentLength: 1024 * 1024,
      chunks: 1,
      chunkBytes: 1024,
      intervalMs: 0,
    });

    expect(result.status).toBe('HTTP/1.1 413 Payload Too Large');
    expect(result.head).toMatch(/\r\nconnection: close/i);
    expect(result.closedAfterMs).not.toBeNull();
    expect(handled).toEqual([]);
  });

  it('stops reading after the bound in time, answers 413 and closes the connection', async () => {
    // Within the bound in bytes (200 KiB), but trickling: 10 KiB every 100 ms for 2 s.
    const startedAt = Date.now();
    const result = await send({ chunked: false, chunks: 20, chunkBytes: 10 * 1024, intervalMs: 100 });

    expect(result.status).toBe('HTTP/1.1 413 Payload Too Large');
    expect(result.head).toMatch(/\r\nconnection: close/i);
    expect(result.closedAfterMs).not.toBeNull();
    expect(result.closedAfterMs as number).toBeGreaterThanOrEqual(DRAIN_MS - 50);
    expect(result.closedAfterMs as number).toBeLessThan(DRAIN_MS + 1500);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(handled).toEqual([]);
  });
});
