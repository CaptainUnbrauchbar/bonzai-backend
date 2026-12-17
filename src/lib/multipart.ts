// Streaming `multipart/form-data` upload parser using `busboy` (MIT), no Hono imports.
//
// Streams the uploaded file part straight to disk through `JobFileStore.saveNodeUpload` without buffering the
// whole archive in memory. Enforces both the file size limit and a total-body cap (for chunked transfers without
// `Content-Length`), and removes any partial or saved file on every failure path.
//
// A request that cannot be read is the caller's fault (400). An error of the bridge's own disk while the file is
// written (a full disk, `ENOSPC`; a folder it may not write) is not: it is thrown as it is, so that `app.onError`
// logs it and answers 500.

import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeWebStream } from 'node:stream/web';
import busboy from 'busboy';
import type { JobFileStore, SavedUpload } from '../services/queue/files.ts';
import { AppError, payloadTooLarge, validationError } from './errors.ts';

/** Room beside the uploaded file for multipart boundaries, headers and small text fields. */
export const MULTIPART_FORM_OVERHEAD_BYTES = 64 * 1024;
const MAX_FIELDS = 32;
const MAX_FIELD_BYTES = 8 * 1024;

export type StreamingMultipartOptions = {
  body: ReadableStream<Uint8Array> | null;
  contentType: string;
  contentLength?: string | null;
  files: JobFileStore;
  fileField?: string;
};

export type StreamingMultipartResult = {
  saved: SavedUpload;
  fields: Map<string, string>;
};

/** An error of the file system while the upload is written (Node's system errors carry the failed `syscall`). */
function isDiskError(err: unknown): err is Error {
  return err instanceof Error && typeof (err as NodeJS.ErrnoException).syscall === 'string';
}

/** What a failed save becomes: an `AppError` stays, a disk error is thrown as it is, anything else is a bad request. */
function saveFailure(err: unknown): Error {
  if (err instanceof AppError || isDiskError(err)) return err;
  return validationError((m) => m.slicer.invalidMultipart);
}

export async function parseStreamingMultipartUpload({
  body,
  contentType,
  contentLength,
  files,
  fileField = 'file',
}: StreamingMultipartOptions): Promise<StreamingMultipartResult> {
  const lowerCt = contentType.toLowerCase();
  if (!lowerCt.startsWith('multipart/form-data') || !/boundary\s*=/i.test(contentType)) {
    throw new AppError('validation_error', 415, (m) => m.queue.multipartRequired);
  }

  const maxFileBytes = files.maxUploadBytes;
  const maxTotalBytes = maxFileBytes + MULTIPART_FORM_OVERHEAD_BYTES;
  const maxMb = Math.max(1, Math.round((maxFileBytes / (1024 * 1024)) * 10) / 10);

  if (contentLength !== undefined && contentLength !== null && contentLength.trim() !== '') {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxTotalBytes) {
      throw payloadTooLarge((m) => m.queue.fileTooLarge(maxMb));
    }
  }

  if (!body) {
    throw validationError((m) => m.queue.fileRequired);
  }

  const fields = new Map<string, string>();
  let savePromise: Promise<SavedUpload> | null = null;
  let savedFile: SavedUpload | null = null;
  let failure: Error | null = null;

  const source = Readable.fromWeb(body as unknown as NodeWebStream<Uint8Array>);
  let totalRead = 0;
  const totalLimiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      totalRead += chunk.length;
      if (totalRead > maxTotalBytes) {
        callback(payloadTooLarge((m) => m.queue.fileTooLarge(maxMb)));
        return;
      }
      callback(null, chunk);
    },
  });

  let bb: ReturnType<typeof busboy>;
  try {
    bb = busboy({
      headers: { 'content-type': contentType },
      limits: {
        // busboy emits 'limit' when bytes reach `fileSize`; +1 lets an exact-size upload succeed while
        // `saveNodeUpload` also enforces `sizeBytes > maxUploadBytes` byte-for-byte.
        fileSize: maxFileBytes + 1,
        files: 1,
        fields: MAX_FIELDS,
        fieldSize: MAX_FIELD_BYTES,
      },
    });
  } catch {
    source.destroy();
    throw new AppError('validation_error', 415, (m) => m.queue.multipartRequired);
  }

  const fail = (err: Error) => {
    if (!failure) failure = err;
    source.destroy();
    totalLimiter.destroy();
    bb.destroy();
  };

  const cleanupSaved = async () => {
    if (savePromise) {
      try {
        const res = await savePromise;
        files.removeFile(res.filePath);
      } catch {
        // `saveNodeUpload` already deleted its partial file on write error.
      }
      savePromise = null;
      savedFile = null;
    } else if (savedFile) {
      files.removeFile(savedFile.filePath);
      savedFile = null;
    }
  };

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    bb.on('field', (name, value, info) => {
      if (info.nameTruncated || info.valueTruncated) {
        fail(validationError((m) => m.slicer.invalidMultipart));
        return;
      }
      if (!fields.has(name)) fields.set(name, value);
    });

    bb.on('file', (name, fileStream, info) => {
      if (name !== fileField) {
        fileStream.resume();
        return;
      }
      if (savePromise !== null) {
        fileStream.resume();
        fail(validationError((m) => m.slicer.tooManyFiles));
        return;
      }
      fileStream.on('limit', () => {
        fileStream.resume();
        fail(payloadTooLarge((m) => m.queue.fileTooLarge(maxMb)));
      });
      const filename = info.filename || 'upload.gcode.3mf';
      savePromise = files.saveNodeUpload(fileStream, filename).then((saved) => {
        savedFile = saved;
        return saved;
      });
      // Prevent unhandled rejection if `saveNodeUpload` rejects before we await it after `close`.
      savePromise.catch((err: unknown) => {
        fail(saveFailure(err));
      });
    });

    bb.on('filesLimit', () => fail(validationError((m) => m.slicer.tooManyFiles)));
    bb.on('fieldsLimit', () => fail(validationError((m) => m.slicer.invalidMultipart)));
    bb.on('error', () => fail(validationError((m) => m.slicer.invalidMultipart)));

    source.on('error', (err: unknown) => {
      if (!failure) {
        fail(err instanceof AppError ? err : validationError((m) => m.slicer.invalidMultipart));
      }
    });
    totalLimiter.on('error', (err: unknown) => {
      if (!failure) {
        fail(err instanceof AppError ? err : validationError((m) => m.slicer.invalidMultipart));
      }
    });

    bb.on('close', done);
    source.pipe(totalLimiter).pipe(bb);
  });

  if (failure) {
    await cleanupSaved();
    throw failure;
  }

  if (!savePromise) {
    throw validationError((m) => m.queue.fileRequired);
  }

  let saved: SavedUpload;
  try {
    saved = await savePromise;
  } catch (err) {
    await cleanupSaved();
    throw saveFailure(err);
  }

  // Re-check in case a late limit/error fired while the write stream flushed.
  if (failure) {
    files.removeFile(saved.filePath);
    throw failure;
  }

  return { saved, fields };
}
