// A body limit whose 413 reaches a client that is still sending (to-do `upload-413-drain-body`). No services.
//
// Hono's `bodyLimit` answers 413 as soon as the limit is passed – before reading anything when `Content-Length`
// already says too much. A browser reads the answer only once it has sent the whole body, and the HTTP server
// (`@hono/node-server`) reads on for half a second after an answer and then closes the connection: a client still
// sending a large file then meets a reset instead of the 413, and Chrome even sends the upload again. So this limit
// reads the rest of a body over the limit and throws it away before it answers – within a bound in bytes and in
// time, so that nobody can keep the bridge reading. Past the bound it answers at once and closes the connection
// (`Connection: close`). A body within the limit is passed on as Hono's limit does: read in memory when it comes
// chunked, untouched when `Content-Length` vouches for it (Node's parser never lets a body run past it).

import type { Context, MiddlewareHandler } from 'hono';

/** How much of an upload beyond the limit is read and thrown away at most, so that the client hears the 413. */
export const UPLOAD_DRAIN_BYTES = 1024 * 1024 * 1024;
/** How long the rest of an upload over the limit is read at most before the connection is closed. */
export const UPLOAD_DRAIN_MS = 60_000;

export type DrainingBodyLimitOptions = {
  /** The largest body passed on, in bytes. */
  maxSize: number;
  /** How many bytes beyond `maxSize` are read and thrown away at most, so that the client hears the 413. */
  drainBytes: number;
  /** How long the rest of a body over the limit is read at most, in milliseconds. */
  drainMs: number;
  /** The answer to a body over the limit; it may throw the error the answer is made of. */
  onError: (c: Context) => Response | Promise<Response>;
};

/**
 * Reads and drops what is left of a body, at most `budget` bytes and `ms` milliseconds. `true` when the body ended
 * within both; `false` when a bound was reached or the body broke off.
 */
export async function discardRest(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  budget: number,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), ms);
  });
  let left = budget;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), expired]);
      if (next === 'expired') return false;
      if (next.done) return true;
      left -= next.value.byteLength;
      if (left < 0) return false;
    }
  } catch {
    // The client broke off: there is nobody left to answer.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function drainingBodyLimit({
  maxSize,
  drainBytes,
  drainMs,
  onError,
}: DrainingBodyLimitOptions): MiddlewareHandler {
  /** Answers a body over the limit once its rest is read (`read` bytes of it so far), or cuts it off at a bound. */
  const refuse = async (
    c: Context,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    read: number,
  ): Promise<Response> => {
    const ended = await discardRest(reader, maxSize + drainBytes - read, drainMs);
    if (!ended) {
      reader.cancel().catch(() => undefined);
      c.header('Connection', 'close');
    }
    return onError(c);
  };

  return async function drainingBodyLimit(c, next) {
    const body = c.req.raw.body;
    if (!body) return next();

    const headers = c.req.raw.headers;
    if (headers.has('content-length') && !headers.has('transfer-encoding')) {
      const declared = Number.parseInt(headers.get('content-length') || '0', 10);
      if (!(declared > maxSize)) return next();
      // More than the bound is announced: reading it would not let the client hear the answer in time anyway.
      if (declared > maxSize + drainBytes) {
        c.header('Connection', 'close');
        return onError(c);
      }
      return refuse(c, body.getReader(), 0);
    }

    // Chunked: count while reading, keep what is within the limit, and hand it on as the body.
    const reader = body.getReader();
    let size = 0;
    let buffer = new Uint8Array(0);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const offset = size;
      size += value.byteLength;
      if (size > maxSize) return refuse(c, reader, size);
      if (size > buffer.length) {
        const grown = new Uint8Array(Math.min(maxSize, Math.max(size, buffer.length * 2)));
        grown.set(buffer.subarray(0, offset));
        buffer = grown;
      }
      buffer.set(value, offset);
    }
    c.req.raw = new Request(c.req.raw, { body: buffer.subarray(0, size) });
    return next();
  };
}
