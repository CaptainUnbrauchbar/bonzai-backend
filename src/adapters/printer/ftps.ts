// FTPS upload to the printer's USB stick via `basic-ftp` (AP-21; scope section 4 item 3). Not wired yet: the queue
// runner (AP-24) will call it.
//
// Seen at the P2S in spike B (`spikes/README.md`):
//   - Implicit TLS on port 990, user `bblp`, password = access code, self-signed certificate; no SNI with an IP
//     host (never pass `servername` in `secureOptions`).
//   - Control channel TLS 1.2 (vsFTPd 3.0.5), data channel TLS 1.3, and the data channel worked without TLS session
//     reuse. `basic-ftp` 6.2 offers the control session on every passive data connection anyway; the fake server
//     of the tests checks that it is offered, not that the printer needs it.
//   - Only the root of the stick is writable; any path outside it gets `553`.
//   - `AVBL` is unknown (`500`): the free space comes from the status report (`ipcam.tl_external_free_kb`).
//   - The stick is FAT32 (it strips trailing dots and spaces), and `basic-ftp` reads no time from `LIST`.
//
// What the adapter does with that: streams from disk (`createReadStream`), checks the size with `SIZE`, deletes a
// partial file after a failed upload, deletes only bridge files (`bonzai-<job id>-<stem>.gcode.3mf`, oldest job id
// first) and never the file being printed, runs one call at a time, and never logs the host, IP address, access
// code or raw network error messages that may contain the address.

import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import { Client, FTPError } from 'basic-ftp';
import type { PrinterConfig } from '../../config.ts';
import { AppError, conflict, unavailable, validationError } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import type { PrinterStateName } from '../../shared/printer.ts';

export const FTPS_DEFAULT_PORT = 990;
export const FTPS_DEFAULT_TIMEOUT_MS = 30_000;
export const BRIDGE_FILE_PREFIX = 'bonzai-';
export const DEFAULT_STICK_KEEP_FILES = 5;
/** A reported free space older than this counts as unknown. */
export const FREE_SPACE_MAX_AGE_MS = 30_000;
/** Headroom kept free on the FAT32 USB stick in addition to the uploaded file size. */
export const MIN_FREE_SPACE_MARGIN_BYTES = 16 * 1024 * 1024;

export type StickFile = {
  name: string;
  size: number;
  isDirectory: boolean;
  /** `null` against the P2S (`basic-ftp` reads no time from vsFTPd's `LIST`); cleanup never relies on it. */
  modifiedAt: Date | null;
};

export type StickSpaceInfo = {
  /** `false`: definitely no stick; `true`: stick present; `null`: not reported yet. */
  usb_stick: boolean | null;
  /** Free bytes reported via MQTT (`usb_stick_space.free_bytes`), since the firmware does not support `AVBL`. */
  free_bytes: number | null;
  /**
   * When the bridge received the report that carried `free_bytes`. The value counts as unknown (no room is made,
   * the upload is tried and a full stick answers `552`) when this is `null`, older than `FREE_SPACE_MAX_AGE_MS`, or
   * not after the end of this uploader's last write or deletion.
   */
  reported_at: Date | null;
};

export type UploadProgress = {
  bytes_sent: number;
  total_bytes: number;
  percent: number;
};

/**
 * What the printer is doing, so that the bridge never deletes or overwrites the file it prints. Required on every
 * call that writes or deletes on the stick.
 */
export type PrinterActivity = {
  /**
   * `state` of the latest printer snapshot. Anything but `idle`, `finished` or `failed` counts as busy, `unknown`
   * included: while busy nothing is deleted to make room and `activeFile` is never overwritten.
   */
  state: PrinterStateName;
  /**
   * Stick name of the job the printer runs or ran last, from that job's stored remote name (never from the MQTT
   * report); `null` when there is none. No call ever deletes it.
   */
  activeFile: string | null;
};

export type UploadToStickOptions = {
  localPath: string;
  /** Plain filename in the root of the USB stick (no folders), normally from `remoteFileNameForJob`. */
  remoteName: string;
  /** Stick presence and free space from the printer's status report. */
  stick: StickSpaceInfo;
  printer: PrinterActivity;
  /** Further names cleanup must keep, for example files of queued jobs already on the stick. */
  protectedNames?: readonly string[];
  /**
   * Bridge files that survive the cleanup after an upload besides the protected ones (the new upload, the active
   * file, `protectedNames`). Default: 5.
   */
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
  printer: PrinterActivity;
  /** Bridge files to keep besides the protected ones. Default: 5. */
  keepFiles?: number;
  protectedNames?: readonly string[];
};

/** Input of the pure policy `selectFilesForCleanup`. */
export type CleanupPolicy = {
  keepFiles?: number;
  /** Never selected: the active file, the upload in progress, files of queued jobs. */
  protectedNames?: readonly string[];
  /** Counts as the newest file whatever its job id (the file being uploaded). */
  newest?: string;
  /** Bytes to free by deleting the oldest bridge files even below `keepFiles`. */
  needBytes?: number;
};

export interface PrinterFileUploader {
  upload(options: UploadToStickOptions): Promise<UploadResult>;
  listRoot(): Promise<StickFile[]>;
  /** Deletes one bridge file; refuses user files and `printer.activeFile`. */
  remove(remoteName: string, printer: PrinterActivity): Promise<void>;
  cleanupOldFiles(options: CleanupOptions): Promise<{ deleted: string[]; freed_bytes: number }>;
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

const NOT_BUSY_STATES: ReadonlySet<PrinterStateName> = new Set(['idle', 'finished', 'failed']);

/** `true` unless the printer is `idle`, `finished` or `failed`; `unknown` counts as busy. */
export function isPrinterBusy(state: PrinterStateName): boolean {
  return !NOT_BUSY_STATES.has(state);
}

/** The names no cleanup may delete: `printer.activeFile`, the caller's extra names and the file being uploaded. */
export function protectedNamesFor(
  printer: PrinterActivity,
  extra: readonly string[] = [],
  uploading?: string,
): string[] {
  const names = [...extra];
  if (printer.activeFile !== null) names.push(printer.activeFile);
  if (uploading !== undefined) names.push(uploading);
  return names;
}

/**
 * Pure cleanup policy: selects the oldest bridge files beyond `keepFiles`, plus more of the oldest if `needBytes`
 * requires it. Age is the upload sequence, the job id in `bonzai-<id>-…` (higher = newer; `newest` counts as newest
 * of all), because the P2S's `LIST` gives no usable time. Never selects directories, user files or
 * `protectedNames`.
 */
export function selectFilesForCleanup(files: readonly StickFile[], policy: CleanupPolicy = {}): StickFile[] {
  const keepFiles = Math.max(0, policy.keepFiles ?? DEFAULT_STICK_KEEP_FILES);
  const needBytes = Math.max(0, policy.needBytes ?? 0);
  const protectedSet = new Set(policy.protectedNames ?? []);
  const rank = (name: string) => (name === policy.newest ? Number.POSITIVE_INFINITY : jobIdFromName(name));

  const candidates = files
    .filter((file) => !file.isDirectory && isBridgeManagedFile(file.name) && !protectedSet.has(file.name))
    .sort((a, b) => {
      const ra = rank(a.name);
      const rb = rank(b.name);
      if (ra !== rb) return ra < rb ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  const excessCount = Math.max(0, candidates.length - keepFiles);
  const selected = candidates.slice(0, excessCount);
  let freed = sumSizes(selected);

  if (needBytes > 0 && freed < needBytes) {
    for (const file of candidates.slice(excessCount)) {
      selected.push(file);
      freed += Math.max(0, file.size);
      if (freed >= needBytes) break;
    }
  }

  return selected;
}

function sumSizes(files: readonly StickFile[]): number {
  return files.reduce((sum, f) => sum + Math.max(0, f.size), 0);
}

/** `stick.free_bytes` if it is fresh (see `StickSpaceInfo.reported_at`), else `null`. */
export function freshFreeBytes(stick: StickSpaceInfo, nowMs: number, lastChangeMs: number): number | null {
  if (stick.free_bytes === null || stick.reported_at === null) return null;
  const reportedMs = stick.reported_at.getTime();
  if (!Number.isFinite(reportedMs) || nowMs - reportedMs > FREE_SPACE_MAX_AGE_MS) return null;
  return reportedMs > lastChangeMs ? stick.free_bytes : null;
}

/**
 * Bytes an upload must free first: `0` when the free space is unknown or enough. Throws `stickFull` while the
 * printer is busy, since deleting to make room waits until it is idle.
 */
export function bytesToFree(freeBytes: number | null, requiredBytes: number, busy: boolean): number {
  if (freeBytes === null || freeBytes >= requiredBytes) return 0;
  if (busy) throw unavailable((m) => m.ftps.stickFull);
  return requiredBytes - freeBytes;
}

/**
 * The files to delete so that `needBytes` become free. Throws `stickFull` when even all of the candidates would not
 * suffice, so that nothing is deleted for an upload that cannot fit anyway.
 */
export function selectFilesToFree(
  files: readonly StickFile[],
  policy: CleanupPolicy & { needBytes: number },
): StickFile[] {
  const selected = selectFilesForCleanup(files, policy);
  if (sumSizes(selected) < policy.needBytes) throw unavailable((m) => m.ftps.stickFull);
  return selected;
}

/**
 * Runs the calls one after another in call order, each once the previous one settled. One per uploader: two
 * uploads or an upload and a cleanup at once would plan against the same listing and free space.
 */
export function createSerialQueue(): <T>(run: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>) => {
    const result = tail.then(run, run);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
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
  async function connect(client: Client): Promise<void> {
    await client.access({
      host: printer.host,
      port,
      user: 'bblp',
      password: printer.accessCode,
      secure: 'implicit',
      // Self-signed certificate; no `servername` so Node sends no SNI on local IP addresses (scope 4.3).
      secureOptions: { rejectUnauthorized: false },
    });
  }

  async function withClient<T>(action: string, run: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client(timeoutMs);
    try {
      await connect(client);
      return await run(client);
    } catch (err) {
      throw mapFtpsError(err, log, action);
    } finally {
      client.close();
    }
  }

  /**
   * Best effort after a failed upload: deletes what may have arrived of `name`, on a fresh connection when the
   * control connection died with the upload. Logs codes only; never throws.
   */
  async function removePartialUpload(client: Client, name: string): Promise<void> {
    if (!client.closed) {
      try {
        await client.remove(name);
        log.info('Removed partial upload from printer USB stick', { remote_name: name });
        return;
      } catch (err) {
        // 550: nothing arrived. Any other FTP reply: the connection works, so a second try would not help.
        if (err instanceof FTPError) {
          if (err.code !== 550) log.warn('Partial upload not removed', { err_code: `FTP_${err.code}` });
          return;
        }
      }
    }
    const fresh = new Client(timeoutMs);
    try {
      await connect(fresh);
      await fresh.remove(name);
      log.info('Removed partial upload from printer USB stick', { remote_name: name });
    } catch (err) {
      if (err instanceof FTPError && err.code === 550) return;
      log.warn('Partial upload not removed', {
        err_code: err instanceof FTPError ? `FTP_${err.code}` : (errorCodeOf(err) ?? 'UNKNOWN'),
      });
    } finally {
      fresh.close();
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

  async function deleteWithClient(
    client: Client,
    files: readonly StickFile[],
  ): Promise<{ deleted: string[]; freed_bytes: number }> {
    const deleted: string[] = [];
    let freedBytes = 0;
    for (const file of files) {
      await client.remove(file.name);
      deleted.push(file.name);
      freedBytes += Math.max(0, file.size);
    }
    if (deleted.length > 0) {
      log.info('Cleaned old files on printer USB stick', { count: deleted.length, freed_bytes: freedBytes });
    }
    return { deleted, freed_bytes: freedBytes };
  }

  async function cleanupWithClient(
    client: Client,
    policy: CleanupPolicy,
  ): Promise<{ deleted: string[]; freed_bytes: number }> {
    return deleteWithClient(client, selectFilesForCleanup(await listWithClient(client), policy));
  }

  const serial = createSerialQueue();
  /** End of the last call that wrote or deleted on the stick: an older free space no longer holds. */
  let lastChangeMs = Number.NEGATIVE_INFINITY;
  async function changing<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } finally {
      lastChangeMs = nowMs();
    }
  }

  return {
    listRoot: () => serial(() => withClient('list', listWithClient)),

    remove: async (remoteName, printer) => {
      const safe = validateRemoteRootName(remoteName);
      if (!isBridgeManagedFile(safe)) throw validationError((m) => m.ftps.notBridgeFile);
      if (safe === printer.activeFile) throw conflict((m) => m.ftps.fileInUse);
      await serial(() => changing(() => withClient('remove', (client) => client.remove(safe))));
    },

    cleanupOldFiles: ({ printer, keepFiles, protectedNames }) =>
      serial(() =>
        changing(() =>
          withClient('cleanup', (client) =>
            cleanupWithClient(client, {
              keepFiles,
              protectedNames: protectedNamesFor(printer, protectedNames),
            }),
          ),
        ),
      ),

    // The whole upload runs in the queue: its free-space decision must see what the previous call changed.
    upload: (options) => serial(() => uploadNow(options)),
  };

  async function uploadNow({
    localPath,
    remoteName,
    stick,
    printer,
    protectedNames = [],
    keepFiles = DEFAULT_STICK_KEEP_FILES,
    onProgress,
  }: UploadToStickOptions): Promise<UploadResult> {
    const safeName = validateRemoteRootName(remoteName);
    const busy = isPrinterBusy(printer.state);
    // Overwriting the file being printed would corrupt the print.
    if (busy && safeName === printer.activeFile) throw conflict((m) => m.ftps.fileInUse);
    const localSize = readLocalFileSize(localPath);

    if (stick.usb_stick === false) {
      throw unavailable((m) => m.ftps.noStick);
    }

    // Free space from the MQTT report (AVBL returns 500 on this firmware); throws before connecting when busy.
    const freeBytes = freshFreeBytes(stick, nowMs(), lastChangeMs);
    const needBytes = bytesToFree(freeBytes, localSize + freeSpaceMarginBytes, busy);
    const policy: CleanupPolicy = {
      keepFiles,
      protectedNames: protectedNamesFor(printer, protectedNames, safeName),
      newest: safeName,
    };
    const startedAt = nowMs();

    return changing(() =>
      withClient('upload', async (client) => {
        const cleanedFiles: string[] = [];

        if (needBytes > 0) {
          // Plans first and deletes only when that makes enough room (else `stickFull` with nothing deleted).
          const toFree = selectFilesToFree(await listWithClient(client), { ...policy, needBytes });
          cleanedFiles.push(...(await deleteWithClient(client, toFree)).deleted);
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
        } catch (err) {
          await removePartialUpload(client, safeName);
          throw err;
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

        // Best-effort housekeeping: keeps `keepFiles` older bridge files besides the protected ones.
        try {
          const post = await cleanupWithClient(client, policy);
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
      }),
    );
  }
}
