// A raw HTTP/1.1 client for tests that must send like a browser: the whole body first, the answer read only
// afterwards. Node's own client reads an early answer at once, so it cannot show what a browser meets.

import { connect, type Socket } from 'node:net';

export type BrowserLikeRequest = {
  port: number;
  path: string;
  /** Header lines besides `Host` and the length (`Content-Length`, or `Transfer-Encoding: chunked`). */
  headers: string[];
  chunked: boolean;
  /** Announced in `Content-Length` (not chunked); default: all the chunks. */
  contentLength?: number;
  chunks: number;
  chunkBytes: number;
  /** Pause after each chunk. */
  intervalMs: number;
  /** How long to wait for the whole answer once everything is sent. Default 3 s. */
  answerWaitMs?: number;
};

export type BrowserLikeResult = {
  /** The first error of the connection, if any (a reset, a broken pipe), or `closed` when the server closed it. */
  sendError: string | null;
  /** How many bytes of the body went out before the end or the first error. */
  sent: number;
  /** The status line of the answer and its JSON body; `null` when no whole answer came. */
  status: string | null;
  head: string | null;
  body: unknown;
  /** Milliseconds from the head going out to the server closing the connection; `null` when it stayed open. */
  closedAfterMs: number | null;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function write(socket: Socket, data: Buffer | string): Promise<void> {
  return new Promise((resolve, reject) => socket.write(data, (error) => (error ? reject(error) : resolve())));
}

/** The answer in `received`, once its head and `Content-Length` bytes of body are there; `null` before. */
function parseResponse(received: Buffer): { status: string; head: string; body: unknown } | null {
  const text = received.toString('latin1');
  const headEnd = text.indexOf('\r\n\r\n');
  if (headEnd < 0) return null;
  const head = text.slice(0, headEnd);
  const length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(head)?.[1] ?? NaN);
  const body = received.subarray(headEnd + 4);
  if (!Number.isFinite(length) || body.length < length) return null;
  const raw = body.subarray(0, length).toString('utf8');
  let parsed: unknown = raw;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not JSON: the text as it is.
  }
  return { status: head.split('\r\n')[0] ?? '', head, body: parsed };
}

export async function sendLikeABrowser(request: BrowserLikeRequest): Promise<BrowserLikeResult> {
  const { port, path, headers, chunked, chunks, chunkBytes, intervalMs, answerWaitMs = 3000 } = request;
  const socket = connect(port, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  const received: Buffer[] = [];
  let sendError: string | null = null;
  let closedAt: number | null = null;
  socket.on('data', (data: Buffer) => received.push(data));
  socket.on('error', (error: NodeJS.ErrnoException) => {
    sendError ??= error.code ?? error.message;
  });
  socket.on('close', () => {
    closedAt ??= Date.now();
  });

  const length = chunked
    ? 'Transfer-Encoding: chunked'
    : `Content-Length: ${request.contentLength ?? chunks * chunkBytes}`;
  const head = [`POST ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...headers, length, '', ''].join('\r\n');
  const piece = Buffer.alloc(chunkBytes, 0x41);
  const startedAt = Date.now();
  let sent = 0;
  try {
    await write(socket, head);
    for (let i = 0; i < chunks; i++) {
      if (closedAt !== null) throw new Error('closed');
      await write(
        socket,
        chunked
          ? Buffer.concat([Buffer.from(`${chunkBytes.toString(16)}\r\n`), piece, Buffer.from('\r\n')])
          : piece,
      );
      sent += chunkBytes;
      await sleep(intervalMs);
    }
    if (chunked && closedAt === null) await write(socket, '0\r\n\r\n');
  } catch (error) {
    sendError ??= (error as NodeJS.ErrnoException).code ?? (error as Error).message;
  }

  let parsed = parseResponse(Buffer.concat(received));
  for (let waited = 0; !parsed && closedAt === null && waited < answerWaitMs; waited += 20) {
    await sleep(20);
    parsed = parseResponse(Buffer.concat(received));
  }
  // A moment for a close that follows the answer.
  if (parsed && closedAt === null) await sleep(50);
  socket.destroy();
  return {
    sendError,
    sent,
    status: parsed?.status ?? null,
    head: parsed?.head ?? null,
    body: parsed?.body ?? null,
    closedAfterMs: closedAt === null ? null : closedAt - startedAt,
  };
}
