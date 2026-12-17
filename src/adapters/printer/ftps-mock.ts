// In-memory mock of `PrinterFileUploader`, for tests and for `MOCK_HARDWARE=true` once the queue runner (AP-24) uses
// the uploader. Applies the same filename validation, protection of the printed file, free-space planning,
// streaming progress and cleanup policy as the real FTPS adapter without opening any network connection.

import { createReadStream } from 'node:fs';
import { conflict, unavailable, validationError } from '../../lib/errors.ts';
import {
  DEFAULT_STICK_KEEP_FILES,
  MIN_FREE_SPACE_MARGIN_BYTES,
  bytesToFree,
  createSerialQueue,
  freshFreeBytes,
  isBridgeManagedFile,
  isPrinterBusy,
  protectedNamesFor,
  readLocalFileSize,
  selectFilesForCleanup,
  selectFilesToFree,
  validateRemoteRootName,
  type CleanupPolicy,
  type PrinterFileUploader,
  type StickFile,
  type UploadResult,
  type UploadToStickOptions,
} from './ftps.ts';

export type MockFtpsFault = 'no_stick' | 'stick_full' | 'connection_lost' | 'size_mismatch' | null;

export type MockFtpsOptions = {
  initialFiles?: readonly StickFile[];
  freeSpaceMarginBytes?: number;
  now?: () => Date;
  /** Optional fault injection for tests. */
  fault?: MockFtpsFault;
};

export function createMockFtpsUploader(options: MockFtpsOptions = {}): PrinterFileUploader & {
  setFault(fault: MockFtpsFault): void;
} {
  const files = new Map<string, StickFile>();
  for (const file of options.initialFiles ?? []) files.set(file.name, { ...file });
  const margin = options.freeSpaceMarginBytes ?? MIN_FREE_SPACE_MARGIN_BYTES;
  const now = options.now ?? (() => new Date());
  let fault: MockFtpsFault = options.fault ?? null;

  const deleteFiles = (toDelete: readonly StickFile[]) => {
    let freedBytes = 0;
    for (const file of toDelete) {
      files.delete(file.name);
      freedBytes += Math.max(0, file.size);
    }
    return { deleted: toDelete.map((f) => f.name), freed_bytes: freedBytes };
  };

  const serial = createSerialQueue();
  let lastChangeMs = Number.NEGATIVE_INFINITY;
  const changing = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } finally {
      lastChangeMs = now().getTime();
    }
  };

  const cleanup = (policy: CleanupPolicy) => deleteFiles(selectFilesForCleanup([...files.values()], policy));

  const uploadNow = async ({
    localPath,
    remoteName,
    stick,
    printer,
    protectedNames = [],
    keepFiles = DEFAULT_STICK_KEEP_FILES,
    onProgress,
  }: UploadToStickOptions): Promise<UploadResult> => {
    const safeName = validateRemoteRootName(remoteName);
    const busy = isPrinterBusy(printer.state);
    if (busy && safeName === printer.activeFile) throw conflict((m) => m.ftps.fileInUse);
    const localSize = readLocalFileSize(localPath);

    if (fault === 'no_stick' || stick.usb_stick === false) throw unavailable((m) => m.ftps.noStick);
    if (fault === 'connection_lost') throw unavailable((m) => m.ftps.connectionLost);
    if (fault === 'stick_full') throw unavailable((m) => m.ftps.stickFull);

    const freeBytes = freshFreeBytes(stick, now().getTime(), lastChangeMs);
    const needBytes = bytesToFree(freeBytes, localSize + margin, busy);
    const policy: CleanupPolicy = {
      keepFiles,
      protectedNames: protectedNamesFor(printer, protectedNames, safeName),
      newest: safeName,
    };
    const cleanedFiles: string[] = [];
    if (needBytes > 0) {
      const toFree = selectFilesToFree([...files.values()], { ...policy, needBytes });
      cleanedFiles.push(...deleteFiles(toFree).deleted);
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
    cleanedFiles.push(...cleanup(policy).deleted);

    return {
      remote_name: safeName,
      size_bytes: localSize,
      verified: true,
      cleaned_files: cleanedFiles,
      duration_ms: 0,
    };
  };

  return {
    setFault: (next) => {
      fault = next;
    },

    listRoot: () => serial(async () => [...files.values()].map((f) => ({ ...f }))),

    remove: async (remoteName, printer) => {
      const safe = validateRemoteRootName(remoteName);
      if (!isBridgeManagedFile(safe)) throw validationError((m) => m.ftps.notBridgeFile);
      if (safe === printer.activeFile) throw conflict((m) => m.ftps.fileInUse);
      await serial(() =>
        changing(async () => {
          files.delete(safe);
        }),
      );
    },

    cleanupOldFiles: ({ printer, keepFiles, protectedNames }) =>
      serial(() =>
        changing(async () =>
          cleanup({ keepFiles, protectedNames: protectedNamesFor(printer, protectedNames) }),
        ),
      ),

    upload: (options) => serial(() => changing(() => uploadNow(options))),
  };
}
