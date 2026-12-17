// In-memory mock of `PrinterFileUploader` for `MOCK_HARDWARE=true` and unit tests.
// Applies the exact same filename validation, free-space checks, streaming progress and cleanup policy as the
// real FTPS adapter without opening any network connection.

import { createReadStream } from 'node:fs';
import { unavailable } from '../../lib/errors.ts';
import {
  DEFAULT_STICK_KEEP_FILES,
  MIN_FREE_SPACE_MARGIN_BYTES,
  readLocalFileSize,
  selectFilesForCleanup,
  validateRemoteRootName,
  type CleanupOptions,
  type PrinterFileUploader,
  type StickFile,
  type UploadToStickOptions,
} from './ftps.ts';

export type MockFtpsOptions = {
  initialFiles?: readonly StickFile[];
  freeSpaceMarginBytes?: number;
  now?: () => Date;
  /** Optional fault injection for tests. */
  fault?: 'no_stick' | 'stick_full' | 'connection_lost' | 'size_mismatch' | null;
};

export function createMockFtpsUploader(options: MockFtpsOptions = {}): PrinterFileUploader & {
  setFault(fault: MockFtpsOptions['fault']): void;
} {
  const files = new Map<string, StickFile>();
  for (const file of options.initialFiles ?? []) files.set(file.name, { ...file });
  const margin = options.freeSpaceMarginBytes ?? MIN_FREE_SPACE_MARGIN_BYTES;
  const now = options.now ?? (() => new Date());
  let fault: MockFtpsOptions['fault'] = options.fault ?? null;

  const cleanup = (opts: CleanupOptions = {}) => {
    const toDelete = selectFilesForCleanup([...files.values()], opts);
    let freedBytes = 0;
    for (const file of toDelete) {
      files.delete(file.name);
      freedBytes += Math.max(0, file.size);
    }
    return { deleted: toDelete.map((f) => f.name), freed_bytes: freedBytes };
  };

  return {
    setFault: (next) => {
      fault = next;
    },

    listRoot: async () => [...files.values()].map((f) => ({ ...f })),

    remove: async (remoteName) => {
      const safe = validateRemoteRootName(remoteName);
      files.delete(safe);
    },

    cleanupOldFiles: async (opts) => cleanup(opts),

    upload: async ({
      localPath,
      remoteName,
      stick,
      protectedNames = [],
      keepFiles = DEFAULT_STICK_KEEP_FILES,
      onProgress,
    }: UploadToStickOptions) => {
      const safeName = validateRemoteRootName(remoteName);
      const localSize = readLocalFileSize(localPath);

      if (fault === 'no_stick' || stick?.usb_stick === false) throw unavailable((m) => m.ftps.noStick);
      if (fault === 'connection_lost') throw unavailable((m) => m.ftps.connectionLost);
      if (fault === 'stick_full') throw unavailable((m) => m.ftps.stickFull);

      const cleanedFiles: string[] = [];
      const protectedSet = [...protectedNames, safeName];
      const requiredBytes = localSize + margin;

      if (stick?.free_bytes !== null && stick?.free_bytes !== undefined && stick.free_bytes < requiredBytes) {
        const pre = cleanup({
          keepFiles,
          protectedNames: protectedSet,
          needBytes: requiredBytes - stick.free_bytes,
        });
        cleanedFiles.push(...pre.deleted);
        if (stick.free_bytes + pre.freed_bytes < requiredBytes) {
          throw unavailable((m) => m.ftps.stickFull);
        }
      }

      // Stream the file to exercise real disk reads and progress callbacks.
      let sent = 0;
      for await (const chunk of createReadStream(localPath)) {
        sent += (chunk as Buffer).length;
        if (onProgress) {
          onProgress({
            bytes_sent: Math.min(sent, localSize),
            total_bytes: localSize,
            percent: Math.min(100, Math.floor((Math.min(sent, localSize) / localSize) * 100)),
          });
        }
      }

      if (fault === 'size_mismatch') throw unavailable((m) => m.ftps.sizeMismatch);

      files.set(safeName, { name: safeName, size: localSize, isDirectory: false, modifiedAt: now() });
      const post = cleanup({ keepFiles, protectedNames: protectedSet });
      cleanedFiles.push(...post.deleted);

      return {
        remote_name: safeName,
        size_bytes: localSize,
        verified: true,
        cleaned_files: cleanedFiles,
        duration_ms: 0,
      };
    },
  };
}
