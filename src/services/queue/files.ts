// Local storage for uploaded `.gcode.3mf` files and extracted plate thumbnail PNGs under `DATA_DIR`.
// Files are streamed to disk with a size limit and addressed by relative paths (`files/...`, `thumbnails/...`)
// that never leave the bridge. No Hono imports.

import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebStream } from 'node:stream/web';
import { AppError, payloadTooLarge } from '../../lib/errors.ts';

/** Default upload limit: 256 MiB. */
export const DEFAULT_MAX_UPLOAD_BYTES = 256 * 1024 * 1024;

export type SavedUpload = {
  /** Sanitised original name for display and the printer's stick. */
  filename: string;
  /** Path relative to `DATA_DIR` (`files/<uuid>.gcode.3mf`). */
  filePath: string;
  /** Absolute path on disk for parsing / FTPS upload. */
  fullPath: string;
  sizeBytes: number;
};

export type JobFileStore = {
  readonly maxUploadBytes: number;
  saveUpload(stream: ReadableStream<Uint8Array>, originalName: string): Promise<SavedUpload>;
  /** Streams a Node `Readable` straight to disk up to `maxUploadBytes`, removing partial files on error. */
  saveNodeUpload(stream: Readable, originalName: string): Promise<SavedUpload>;
  saveThumbnail(pngBytes: Buffer): string;
  resolvePath(relativePath: string): string;
  readThumbnail(relativePath: string): Buffer | null;
  removeFile(relativePath: string): void;
};

/** Keeps only the base name and harmless printable characters, avoiding path separators and control chars. */
export function sanitizeFilename(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/'))
    .replace(/[^A-Za-z0-9._ -]+/g, '_')
    .trim();
  if (base === '' || base === '.' || base === '..') return 'upload.gcode.3mf';
  return base;
}

export function createJobFileStore(dataDir: string, options: { maxUploadBytes?: number } = {}): JobFileStore {
  const root = resolve(dataDir);
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const maxMb = Math.max(1, Math.round((maxUploadBytes / (1024 * 1024)) * 10) / 10);

  const safeResolve = (relativePath: string): string => {
    const full = resolve(root, relativePath);
    const rel = relative(root, full);
    if (rel === '' || rel.startsWith('..') || rel.includes(':')) {
      throw new Error(`Refused path outside data directory: ${relativePath}`);
    }
    return full;
  };

  async function saveNodeStream(nodeStream: Readable, originalName: string): Promise<SavedUpload> {
    const filename = sanitizeFilename(originalName);
    const id = randomUUID();
    const filePath = `files/${id}.gcode.3mf`;
    const fullPath = safeResolve(filePath);
    mkdirSync(join(root, 'files'), { recursive: true });

    let sizeBytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.length;
        if (sizeBytes > maxUploadBytes) {
          callback(payloadTooLarge((m) => m.queue.fileTooLarge(maxMb)));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(nodeStream, limiter, createWriteStream(fullPath));
    } catch (err) {
      rmSync(fullPath, { force: true });
      if (err instanceof AppError) throw err;
      throw err;
    }

    return { filename, filePath, fullPath, sizeBytes };
  }

  return {
    maxUploadBytes,

    saveUpload: (stream, originalName) =>
      saveNodeStream(Readable.fromWeb(stream as unknown as NodeWebStream<Uint8Array>), originalName),

    saveNodeUpload: (stream, originalName) => saveNodeStream(stream, originalName),

    saveThumbnail: (pngBytes) => {
      const id = randomUUID();
      const thumbnailPath = `thumbnails/${id}.png`;
      const fullPath = safeResolve(thumbnailPath);
      mkdirSync(join(root, 'thumbnails'), { recursive: true });
      writeFileSync(fullPath, pngBytes);
      return thumbnailPath;
    },

    resolvePath: safeResolve,

    readThumbnail: (relativePath) => {
      const fullPath = safeResolve(relativePath);
      if (!existsSync(fullPath)) return null;
      return readFileSync(fullPath);
    },

    removeFile: (relativePath) => {
      const fullPath = safeResolve(relativePath);
      rmSync(fullPath, { force: true });
    },
  };
}
