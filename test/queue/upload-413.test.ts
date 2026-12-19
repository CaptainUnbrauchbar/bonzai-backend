// POST /api/jobs over a real HTTP connection: a client that is still sending a file over the limit receives the 413
// (to-do `upload-413-drain-body`). A browser reads the answer only once it has sent the whole body; a server that
// answers and closes before that leaves it with a network error instead (Chrome even sent the upload three times).

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createJobFileStore } from '../../src/services/queue/files.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { TEST_TOKENS, testApp } from '../helpers.ts';
import { sendLikeABrowser } from '../raw-http.ts';

let dataDir: string;
let db: Database;
let queue: QueueService;
let server: ServerType;
let port: number;

/** The file limit of these tests: 1 KiB, so the body limit is 1 KiB plus the 64 KiB for the form. */
const FILE_LIMIT = 1024;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'bonzai-upload-413-'));
  db = openDatabase(':memory:');
  migrate(db);
  queue = createQueueService({ db, log: silentLogger });
  const jobFiles = createJobFileStore(dataDir, { maxUploadBytes: FILE_LIMIT });
  const app = testApp({}, silentLogger, undefined, { queue, jobFiles });
  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const UPLOAD_HEADERS = [
  `Authorization: Bearer ${TEST_TOKENS.admin}`,
  'Content-Type: multipart/form-data; boundary=----bonzai',
];

describe('POST /api/jobs over a real connection, a body over the limit', () => {
  // About 1.3 s of sending: longer than the half second for which the HTTP server reads on by itself after an
  // answer, which is where a client that was still sending used to be cut off with a reset.
  const SLOW = { chunks: 16, chunkBytes: 64 * 1024, intervalMs: 80 };

  it.each([
    ['with Content-Length', false],
    ['chunked, without Content-Length', true],
  ])('%s: the client sends it all, then reads the 413; nothing is kept', async (_name, chunked) => {
    const result = await sendLikeABrowser({
      port,
      path: '/api/jobs',
      headers: UPLOAD_HEADERS,
      chunked,
      ...SLOW,
    });

    expect(result.sendError).toBeNull();
    expect(result.sent).toBe(SLOW.chunks * SLOW.chunkBytes);
    expect(result.status).toBe('HTTP/1.1 413 Payload Too Large');
    expect((result.body as ErrorResponse).error).toMatchObject({
      code: 'payload_too_large',
      message: 'The uploaded file exceeds the limit of 1 MiB.',
    });
    expect(queue.jobs()).toEqual([]);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('answers at once and closes the connection when Content-Length announces more than it would read', async () => {
    // 2 GiB announced: past the bound of 1 GiB beyond the limit, so nothing is read before the answer.
    const result = await sendLikeABrowser({
      port,
      path: '/api/jobs',
      headers: UPLOAD_HEADERS,
      chunked: false,
      contentLength: 2 * 1024 * 1024 * 1024,
      chunks: 1,
      chunkBytes: 1024,
      intervalMs: 0,
    });

    expect(result.status).toBe('HTTP/1.1 413 Payload Too Large');
    expect(result.head).toMatch(/\r\nconnection: close/i);
    expect(result.closedAfterMs).not.toBeNull();
  });
});

// The same over `POST /api/files/local` (the slicer upload, streamed with busboy), to-do `slicer-413-drain-body`.
describe('POST /api/files/local over a real connection, a body over the limit', () => {
  const SLICER_HEADERS = [
    `X-API-Key: ${TEST_TOKENS.slicer}`,
    'Content-Type: multipart/form-data; boundary=----bonzai',
  ];
  const SLOW = { chunks: 16, chunkBytes: 64 * 1024, intervalMs: 80 };

  it.each([
    ['with Content-Length', false],
    ['chunked, without Content-Length', true],
  ])('%s: the client sends it all, then reads the 413; nothing is kept', async (_name, chunked) => {
    const result = await sendLikeABrowser({
      port,
      path: '/api/files/local',
      headers: SLICER_HEADERS,
      chunked,
      ...SLOW,
    });

    expect(result.sendError).toBeNull();
    expect(result.sent).toBe(SLOW.chunks * SLOW.chunkBytes);
    expect(result.status).toBe('HTTP/1.1 413 Payload Too Large');
    expect(result.head).not.toMatch(/\r\nconnection: close/i);
    expect((result.body as ErrorResponse).error).toMatchObject({
      code: 'payload_too_large',
      message: 'The uploaded file exceeds the limit of 1 MiB.',
    });
    expect(queue.jobs()).toEqual([]);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it('answers at once and closes the connection when Content-Length announces more than it would read', async () => {
    const result = await sendLikeABrowser({
      port,
      path: '/api/files/local',
      headers: SLICER_HEADERS,
      chunked: false,
      contentLength: 2 * 1024 * 1024 * 1024,
      chunks: 1,
      chunkBytes: 1024,
      intervalMs: 0,
    });

    expect(result.status).toBe('HTTP/1.1 413 Payload Too Large');
    expect(result.head).toMatch(/\r\nconnection: close/i);
    expect(result.closedAfterMs).not.toBeNull();
  });
});
