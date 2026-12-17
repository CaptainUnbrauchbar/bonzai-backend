// FTPS upload to the printer's USB stick via `basic-ftp` (AP-21; scope section 4 item 3).
//
// Protocol rules confirmed on the P2S (spike B, 2026-12-16):
//   - Implicit TLS on port 990 (`secure: 'implicit'`), user `bblp`, password = access code, self-signed cert
//     (`rejectUnauthorized: false`), no SNI (never pass `servername` in `secureOptions`).
//   - TLS session reuse on passive data connections is handled by `basic-ftp` 6.2 (`tls.connect({ session })`).
//   - Only the root directory of the inserted USB stick is writable; any path outside root gets `553`.
//   - `AVBL` is NOT supported on this firmware (returns `500`): free space comes from the printer's MQTT status
//     report (`ipcam.tl_external_free_kb`).
//   - Streamed directly from disk (`createReadStream`); size verified with `SIZE` afterwards; old bridge-managed
//     `bonzai-*.gcode.3mf` files cleaned up without touching user files or directories.
//   - Never logs the host, IP address, access code or raw network error messages that may contain the address.

import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import { Client, FTPError } from 'basic-ftp';
import type { PrinterConfig } from '../../config.ts';
import { AppError, unavailable, validationError } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';

export const FTPS_DEFAULT_PORT = 990;
export const FTPS_DEFAULT_TIMEOUT_MS = 30_000;
export const BRIDGE_FILE_PREFIX = 'bonzai-';
export const DEFAULT_STICK_KEEP_FILES = 5;
/** Headroom kept free on the FAT32 USB stick in addition to the uploaded file size. */
export const MIN_FREE_SPACE_MARGIN_BYTES = 16 * 1024 * 1024;

export type StickFile = {
  name: string;
  size: number;
  isDirectory: boolean;
  modifiedAt: Date | null;
};

export type StickSpaceInfo = {
  /** `false`: definitely no stick; `true`: stick present; `null`: not reported yet. */
  usb_stick: boolean | null;
  /** Free bytes reported via MQTT (`usb_stick_space.free_bytes`), since the firmware does not support `AVBL`. */
  free_bytes: number | null;
};

export type UploadProgress = {
  bytes_sent: number;
  total_bytes: number;
  percent: number;
};

export type UploadToStickOptions = {
  localPath: string;
  /** Plain filename in the root of the USB stick (no folders). */
  remoteName: string;
  /** Stick presence and free space from the printer's status report. */
  stick?: StickSpaceInfo;
  /** Filenames that cleanup must never remove (for example a file still referenced by an active print). */
  protectedNames?: readonly string[];
  /** Number of bridge-managed `.gcode.3mf` files to retain on the stick (excluding current upload). Default: 5. */
  keepFiles?: number;
  onProgress?: (progress: UploadProgress) => void;
};

export type UploadResult = {
  remote_name: string;
  size_bytes: number;
  verified: true;
  cleaned_files: string[];
  duration_ms: number;
};

export type CleanupOptions = {
  keepFiles?: number;
  protectedNames?: readonly string[];
  /** Extra bytes to free by deleting oldest bridge files even below `keepFiles` (protected files stay safe). */
  needBytes?: number;
};

export interface PrinterFileUploader {
  upload(options: UploadToStickOptions): Promise<UploadResult>;
  listRoot(): Promise<StickFile[]>;
  remove(remoteName: string): Promise<void>;
  cleanupOldFiles(options?: CleanupOptions): Promise<{ deleted: string[]; freed_bytes: number }>;
}

const VALID_ROOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/;
const BRIDGE_FILE_RE = /^bonzai-(\d+)-.+\.gcode\.3mf$/;
const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ECONNABORTED',
  'ENOTFOUND',
  'ERR_SOCKET_CLOSED',
]);

/**
 * Ensures `name` is a safe plain file name in the root of the USB stick (anything with a path gets 553). Refuses
 * instead of repairing: a leading or trailing space or a trailing dot would be stripped by FAT32, so the stick would
 * hold a different name than the bridge records.
 */
export function validateRemoteRootName(name: string): string {
  if (
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    /[. ]$/.test(name) ||
    !VALID_ROOT_NAME.test(name)
  ) {
    throw validationError((m) => m.ftps.invalidRemoteName);
  }
  return name;
}

/**
 * Builds a FAT32-safe root filename for a job: `bonzai-<job id>-<stem>.gcode.3mf`. The job id is the upload
 * sequence that cleanup orders by (higher = newer); the stem falls back to the job id when nothing usable is left.
 */
export function remoteFileNameForJob(jobId: number, originalFilename: string): string {
  if (!Number.isSafeInteger(jobId) || jobId < 0) throw validationError((m) => m.ftps.invalidRemoteName);
  const trimEdges = (value: string) => value.replace(/^[._-]+|[._-]+$/g, '');
  const cleaned = trimEdges(
    basename(originalFilename.replace(/\\/g, '/'))
      .replace(/\.gcode\.3mf$/i, '')
      .replace(/\.3mf$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .replace(/\.{2,}/g, '.'),
  );
  const stem = trimEdges(cleaned.slice(0, 48)) || String(jobId);
  return validateRemoteRootName(`${BRIDGE_FILE_PREFIX}${jobId}-${stem}.gcode.3mf`);
}

/**
 * Only files the bridge uploaded match `bonzai-<job id>-<stem>.gcode.3mf`; user files (also `bonzai-notes.gcode.3mf`)
 * and directories stay untouched.
 */
export function isBridgeManagedFile(name: string): boolean {
  return BRIDGE_FILE_RE.test(name);
}

function jobIdFromName(name: string): number {
  const m = BRIDGE_FILE_RE.exec(name);
  return m?.[1] ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Pure cleanup policy: selects oldest bridge-managed `.gcode.3mf` files beyond `keepFiles`, plus additional
 * oldest bridge files if `needBytes` requires more free space. Never selects directories, user files or
 * `protectedNames`.
 */
export function selectFilesForCleanup(
  files: readonly StickFile[],
  options: CleanupOptions = {},
): StickFile[] {
  const keepFiles = Math.max(0, options.keepFiles ?? DEFAULT_STICK_KEEP_FILES);
  const needBytes = Math.max(0, options.needBytes ?? 0);
  const protectedSet = new Set(options.protectedNames ?? []);

  const candidates = files
    .filter((file) => !file.isDirectory && isBridgeManagedFile(file.name) && !protectedSet.has(file.name))
    .sort((a, b) => {
      const timeDiff = (a.modifiedAt?.getTime() ?? 0) - (b.modifiedAt?.getTime() ?? 0);
      if (timeDiff !== 0) return timeDiff;
      const idDiff = jobIdFromName(a.name) - jobIdFromName(b.name);
      if (idDiff !== 0) return idDiff;
      return a.name.localeCompare(b.name);
    });

  const excessCount = Math.max(0, candidates.length - keepFiles);
  const selected = candidates.slice(0, excessCount);
  let freed = selected.reduce((sum, f) => sum + Math.max(0, f.size), 0);

  if (needBytes > 0 && freed < needBytes) {
    for (const file of candidates.slice(excessCount)) {
      selected.push(file);
      freed += Math.max(0, file.size);
      if (freed >= needBytes) break;
    }
  }

  return selected;
}

/** Reads the local file size; throws a localised `validation_error` if missing or not a non-empty file. */
export function readLocalFileSize(localPath: string): number {
  try {
    const stat = statSync(localPath);
    if (!stat.isFile() || stat.size <= 0) throw validationError((m) => m.ftps.localFileMissing);
    return stat.size;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw validationError((m) => m.ftps.localFileMissing);
  }
}

function errorCodeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function mapFtpsError(err: unknown, log: Logger, action: string): AppError {
  if (err instanceof AppError) return err;

  if (err instanceof FTPError) {
    // Log ONLY the numeric FTP reply code, never raw messages or host details.
    log.warn('Printer FTPS command refused', { action, ftp_code: err.code });
    if (err.code === 553) return unavailable((m) => m.ftps.noStickOrPathRefused);
    if (err.code === 552 || err.code === 452) return unavailable((m) => m.ftps.stickFull);
    if (err.code === 530) return unavailable((m) => m.ftps.authFailed);
    if (err.code === 421 || err.code === 425 || err.code === 426) {
      return unavailable((m) => m.ftps.connectionLost);
    }
    return unavailable((m) => m.ftps.uploadFailed);
  }

  const code = errorCodeOf(err);
  const msg = err instanceof Error ? err.message : '';
  const isTimeout = /timeout|timed out|closed/i.test(msg);
  log.warn('Printer FTPS transport error', { action, err_code: code ?? (isTimeout ? 'TIMEOUT' : 'UNKNOWN') });

  if (isTimeout || (code !== undefined && CONNECTION_ERROR_CODES.has(code))) {
    return unavailable((m) => m.ftps.connectionLost);
  }
  return unavailable((m) => m.ftps.uploadFailed);
}

export type FtpsUploaderOptions = {
  printer: Pick<PrinterConfig, 'host' | 'accessCode'>;
  log: Logger;
  port?: number;
  timeoutMs?: number;
  freeSpaceMarginBytes?: number;
  nowMs?: () => number;
};

export function createFtpsUploader({
  printer,
  log,
  port = FTPS_DEFAULT_PORT,
  timeoutMs = FTPS_DEFAULT_TIMEOUT_MS,
  freeSpaceMarginBytes = MIN_FREE_SPACE_MARGIN_BYTES,
  nowMs = () => Date.now(),
}: FtpsUploaderOptions): PrinterFileUploader {
  async function withClient<T>(action: string, run: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client(timeoutMs);
    try {
      await client.access({
        host: printer.host,
        port,
        user: 'bblp',
        password: printer.accessCode,
        secure: 'implicit',
        // Self-signed certificate; no `servername` so Node sends no SNI on local IP addresses (scope 4.3).
        secureOptions: { rejectUnauthorized: false },
      });
      return await run(client);
    } catch (err) {
      throw mapFtpsError(err, log, action);
    } finally {
      client.close();
    }
  }

  async function listWithClient(client: Client): Promise<StickFile[]> {
    const raw = await client.list('/');
    return raw.map((info) => ({
      name: info.name,
      size: info.size,
      isDirectory: info.isDirectory,
      modifiedAt: info.modifiedAt ?? null,
    }));
  }

  async function cleanupWithClient(
    client: Client,
    options: CleanupOptions,
  ): Promise<{ deleted: string[]; freed_bytes: number }> {
    const files = await listWithClient(client);
    const toDelete = selectFilesForCleanup(files, options);
    const deleted: string[] = [];
    let freedBytes = 0;
    for (const file of toDelete) {
      await client.remove(file.name);
      deleted.push(file.name);
      freedBytes += Math.max(0, file.size);
    }
    if (deleted.length > 0) {
      log.info('Cleaned old files on printer USB stick', { count: deleted.length, freed_bytes: freedBytes });
    }
    return { deleted, freed_bytes: freedBytes };
  }

  return {
    listRoot: () => withClient('list', listWithClient),

    remove: async (remoteName) => {
      const safe = validateRemoteRootName(remoteName);
      await withClient('remove', (client) => client.remove(safe));
    },

    cleanupOldFiles: (options = {}) => withClient('cleanup', (client) => cleanupWithClient(client, options)),

    upload: async ({
      localPath,
      remoteName,
      stick,
      protectedNames = [],
      keepFiles = DEFAULT_STICK_KEEP_FILES,
      onProgress,
    }) => {
      const safeName = validateRemoteRootName(remoteName);
      const localSize = readLocalFileSize(localPath);

      if (stick?.usb_stick === false) {
        throw unavailable((m) => m.ftps.noStick);
      }

      const requiredBytes = localSize + freeSpaceMarginBytes;
      const startedAt = nowMs();

      return withClient('upload', async (client) => {
        const cleanedFiles: string[] = [];
        const protectedSet = [...protectedNames, safeName];

        // Pre-upload free-space check using MQTT report data (AVBL returns 500 on this firmware).
        if (
          stick?.free_bytes !== null &&
          stick?.free_bytes !== undefined &&
          stick.free_bytes < requiredBytes
        ) {
          const deficit = requiredBytes - stick.free_bytes;
          const pre = await cleanupWithClient(client, {
            keepFiles,
            protectedNames: protectedSet,
            needBytes: deficit,
          });
          cleanedFiles.push(...pre.deleted);
          if (stick.free_bytes + pre.freed_bytes < requiredBytes) {
            throw unavailable((m) => m.ftps.stickFull);
          }
        }

        if (onProgress) {
          client.trackProgress((info) => {
            const bytesSent = Math.min(info.bytes, localSize);
            const percent = Math.min(100, Math.floor((bytesSent / localSize) * 100));
            onProgress({ bytes_sent: bytesSent, total_bytes: localSize, percent });
          });
        }

        try {
          // Stream straight from disk into the root of the USB stick; never hold the file in memory.
          await client.uploadFrom(createReadStream(localPath), safeName);
        } finally {
          if (onProgress) client.trackProgress();
        }

        // Verify the remote file size matches the local file byte for byte.
        const remoteSize = await client.size(safeName);
        if (remoteSize !== localSize) {
          log.warn('Printer FTPS size verification failed', {
            remote_name: safeName,
            local_bytes: localSize,
            remote_bytes: remoteSize,
          });
          try {
            await client.remove(safeName);
          } catch {
            // Best-effort removal of partial/corrupt upload.
          }
          throw unavailable((m) => m.ftps.sizeMismatch);
        }

        // Best-effort post-upload housekeeping to keep at most `keepFiles` older bridge files on the stick.
        try {
          const post = await cleanupWithClient(client, { keepFiles, protectedNames: protectedSet });
          cleanedFiles.push(...post.deleted);
        } catch (err) {
          log.warn('Post-upload stick cleanup failed', {
            err_code: err instanceof FTPError ? `FTP_${err.code}` : (errorCodeOf(err) ?? 'UNKNOWN'),
          });
        }

        const durationMs = Math.max(0, nowMs() - startedAt);
        log.info('Uploaded file to printer USB stick', {
          remote_name: safeName,
          bytes: localSize,
          duration_ms: durationMs,
          cleaned: cleanedFiles.length,
        });

        return {
          remote_name: safeName,
          size_bytes: localSize,
          verified: true,
          cleaned_files: cleanedFiles,
          duration_ms: durationMs,
        };
      });
    },
  };
}
