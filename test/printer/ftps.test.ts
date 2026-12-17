import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bytesToFree,
  createFtpsUploader,
  FREE_SPACE_MAX_AGE_MS,
  freshFreeBytes,
  isBridgeManagedFile,
  isPrinterBusy,
  protectedNamesFor,
  remoteFileNameForJob,
  selectFilesForCleanup,
  selectFilesToFree,
  validateRemoteRootName,
  type PrinterActivity,
  type StickFile,
  type StickSpaceInfo,
  type UploadProgress,
} from '../../src/adapters/printer/ftps.ts';
import { createMockFtpsUploader } from '../../src/adapters/printer/ftps-mock.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { capturingLogger } from '../helpers.ts';
import { FTPS_TEST_ACCESS_CODE, startFakeFtpsServer, type FakeFtpsServer } from './fake-ftps.ts';

const IDLE: PrinterActivity = { state: 'idle', activeFile: null };
const STICK: StickSpaceInfo = { usb_stick: true, free_bytes: null, reported_at: null };

// The uploaders under test read this clock; every fresh report is a second after the last call.
let clock = Date.parse('2026-12-17T12:00:00Z');
const nowMs = () => clock;
function freshStick(freeBytes: number): StickSpaceInfo {
  clock += 1000;
  return { usb_stick: true, free_bytes: freeBytes, reported_at: new Date(clock) };
}

let workDir: string;
let sampleFile: string;
let sampleBytes: Buffer;

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'bonzai-ftps-test-'));
  sampleBytes = Buffer.alloc(128 * 1024, 0x42);
  sampleFile = join(workDir, 'sample.gcode.3mf');
  writeFileSync(sampleFile, sampleBytes);
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

async function expectAppError(
  promise: Promise<unknown>,
  code: AppError['code'],
  status: AppError['status'],
): Promise<AppError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const appErr = err as AppError;
    expect(appErr.code).toBe(code);
    expect(appErr.status).toBe(status);
    return appErr;
  }
  throw new Error(`Expected AppError(${code}, ${status})`);
}

describe('filename and cleanup policy (pure)', () => {
  it('accepts plain root names and refuses subdirectories or traversal (which get 553 on the P2S)', () => {
    expect(validateRemoteRootName('bonzai-1-bracket.gcode.3mf')).toBe('bonzai-1-bracket.gcode.3mf');
    for (const bad of ['', 'cache/a.gcode.3mf', 'dir\\a.gcode.3mf', '../a.gcode.3mf', '.hidden.gcode.3mf']) {
      expect(() => validateRemoteRootName(bad)).toThrow(AppError);
    }
  });

  it('builds FAT32-safe root filenames marked with the bridge prefix', () => {
    const name = remoteFileNameForJob(42, 'C:\\path\\My Cool Part (v2).gcode.3mf');
    expect(name).toBe('bonzai-42-My_Cool_Part_v2.gcode.3mf');
    expect(isBridgeManagedFile(name)).toBe(true);
    expect(isBridgeManagedFile('user-file.gcode.3mf')).toBe(false);
    expect(isBridgeManagedFile('bonzai-note.txt')).toBe(false);
  });

  it('collapses runs of dots in the stem and falls back to the job id only when the stem is empty', () => {
    expect(remoteFileNameForJob(5, 'a..b.3mf')).toBe('bonzai-5-a.b.gcode.3mf');
    expect(remoteFileNameForJob(6, 'v1..2 final.gcode.3mf')).toBe('bonzai-6-v1.2_final.gcode.3mf');
    expect(remoteFileNameForJob(7, '...gcode.3mf')).toBe('bonzai-7-7.gcode.3mf');
    expect(remoteFileNameForJob(8, '(  ).3mf')).toBe('bonzai-8-8.gcode.3mf');
    // A stem cut at 48 characters never ends in a dot (FAT32 would strip it).
    const long = remoteFileNameForJob(9, `${'x'.repeat(47)}.y.gcode.3mf`);
    expect(long).toBe(`bonzai-9-${'x'.repeat(47)}.gcode.3mf`);
    expect(() => remoteFileNameForJob(-1, 'a.3mf')).toThrow(AppError);
    expect(() => remoteFileNameForJob(1.5, 'a.3mf')).toThrow(AppError);
  });

  it('counts only bonzai-<job id>-<stem>.gcode.3mf as bridge files', () => {
    expect(isBridgeManagedFile('bonzai-12-part.gcode.3mf')).toBe(true);
    for (const name of [
      'bonzai-notes.gcode.3mf',
      'bonzai-12-.gcode.3mf',
      'bonzai-x-part.gcode.3mf',
      'bonzai-12-part.3mf',
      'Bonzai-12-part.gcode.3mf',
    ]) {
      expect(isBridgeManagedFile(name), name).toBe(false);
    }
  });

  it('refuses names that FAT32 would change: trailing dots and leading or trailing spaces', () => {
    for (const bad of ['part.gcode.3mf.', 'part.gcode.3mf ', ' part.gcode.3mf', 'part. ']) {
      expect(() => validateRemoteRootName(bad), JSON.stringify(bad)).toThrow(AppError);
    }
    expect(validateRemoteRootName('my part.gcode.3mf')).toBe('my part.gcode.3mf');
  });

  it('selects oldest bridge files first, never touches user files, directories or protected files', () => {
    const stickFiles: StickFile[] = [
      { name: 'timelapse', size: 0, isDirectory: true, modifiedAt: new Date('2026-01-01T00:00:00Z') },
      {
        name: 'owners-file.gcode.3mf',
        size: 500_000,
        isDirectory: false,
        modifiedAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        name: 'bonzai-1-a.gcode.3mf',
        size: 100,
        isDirectory: false,
        modifiedAt: new Date('2026-12-10T00:00:00Z'),
      },
      {
        name: 'bonzai-2-b.gcode.3mf',
        size: 200,
        isDirectory: false,
        modifiedAt: new Date('2026-12-11T00:00:00Z'),
      },
      {
        name: 'bonzai-3-c.gcode.3mf',
        size: 300,
        isDirectory: false,
        modifiedAt: new Date('2026-12-12T00:00:00Z'),
      },
      {
        name: 'bonzai-4-d.gcode.3mf',
        size: 400,
        isDirectory: false,
        modifiedAt: new Date('2026-12-13T00:00:00Z'),
      },
    ];

    // Keep 2, protect bonzai-1-a → candidates are [2, 3, 4], oldest 1 deleted: bonzai-2-b.
    const byCount = selectFilesForCleanup(stickFiles, {
      keepFiles: 2,
      protectedNames: ['bonzai-1-a.gcode.3mf'],
    });
    expect(byCount.map((f) => f.name)).toEqual(['bonzai-2-b.gcode.3mf']);

    // Need 450 bytes → deletes bonzai-2-b (200) + bonzai-3-c (300) = 500 bytes, still protecting bonzai-1-a.
    const bySpace = selectFilesForCleanup(stickFiles, {
      keepFiles: 5,
      protectedNames: ['bonzai-1-a.gcode.3mf'],
      needBytes: 450,
    });
    expect(bySpace.map((f) => f.name)).toEqual(['bonzai-2-b.gcode.3mf', 'bonzai-3-c.gcode.3mf']);
  });

  it('orders by upload sequence (job id), not by time, and never selects the file a reprint is printing', () => {
    // basic-ftp reads no time from vsFTPd's LIST: every modifiedAt is null on the P2S.
    const stickFiles: StickFile[] = [10, 3, 7, 1, 12].map((id) => ({
      name: `bonzai-${id}-part.gcode.3mf`,
      size: 100,
      isDirectory: false,
      modifiedAt: null,
    }));
    const names = (files: StickFile[]) => files.map((f) => f.name);

    expect(names(selectFilesForCleanup(stickFiles, { keepFiles: 2 }))).toEqual([
      'bonzai-1-part.gcode.3mf',
      'bonzai-3-part.gcode.3mf',
      'bonzai-7-part.gcode.3mf',
    ]);

    // Job 3 is printed again after job 10 exists: its file is the active one and stays, even when space is short.
    const printer: PrinterActivity = { state: 'printing', activeFile: 'bonzai-3-part.gcode.3mf' };
    const policy = {
      keepFiles: 0,
      protectedNames: protectedNamesFor(printer, [], 'bonzai-12-part.gcode.3mf'),
    };
    expect(names(selectFilesForCleanup(stickFiles, policy))).toEqual([
      'bonzai-1-part.gcode.3mf',
      'bonzai-7-part.gcode.3mf',
      'bonzai-10-part.gcode.3mf',
    ]);

    // The file being uploaded counts as the newest whatever its job id (a job uploaded again).
    expect(
      names(selectFilesForCleanup(stickFiles, { keepFiles: 1, newest: 'bonzai-1-part.gcode.3mf' })),
    ).toEqual([
      'bonzai-3-part.gcode.3mf',
      'bonzai-7-part.gcode.3mf',
      'bonzai-10-part.gcode.3mf',
      'bonzai-12-part.gcode.3mf',
    ]);
  });

  it('counts every state but idle, finished and failed as busy, and frees no space while busy', () => {
    expect((['idle', 'finished', 'failed'] as const).map(isPrinterBusy)).toEqual([false, false, false]);
    expect((['preparing', 'printing', 'paused', 'unknown'] as const).map(isPrinterBusy)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(bytesToFree(null, 1000, true)).toBe(0);
    expect(bytesToFree(1000, 1000, true)).toBe(0);
    expect(bytesToFree(400, 1000, false)).toBe(600);
    expect(() => bytesToFree(400, 1000, true)).toThrow(AppError);
  });

  it('uses a reported free space only while fresh: at most 30 s old and after the last change', () => {
    const now = Date.parse('2026-12-17T12:00:00Z');
    const at = (ms: number): StickSpaceInfo => ({
      usb_stick: true,
      free_bytes: 500,
      reported_at: new Date(ms),
    });
    expect(freshFreeBytes(at(now - FREE_SPACE_MAX_AGE_MS), now, Number.NEGATIVE_INFINITY)).toBe(500);
    expect(freshFreeBytes(at(now - FREE_SPACE_MAX_AGE_MS - 1), now, Number.NEGATIVE_INFINITY)).toBeNull();
    expect(freshFreeBytes(at(now - 1000), now, now - 1000)).toBeNull();
    expect(freshFreeBytes(at(now - 999), now, now - 1000)).toBe(500);
    expect(freshFreeBytes({ usb_stick: true, free_bytes: 500, reported_at: null }, now, 0)).toBeNull();
    expect(freshFreeBytes(STICK, now, 0)).toBeNull();
  });

  it('plans the room first and selects nothing when even all candidates would not suffice', () => {
    const stickFiles: StickFile[] = [1, 2].map((id) => ({
      name: `bonzai-${id}-part.gcode.3mf`,
      size: 100,
      isDirectory: false,
      modifiedAt: null,
    }));
    expect(selectFilesToFree(stickFiles, { needBytes: 150 }).map((f) => f.name)).toEqual([
      'bonzai-1-part.gcode.3mf',
      'bonzai-2-part.gcode.3mf',
    ]);
    expect(() => selectFilesToFree(stickFiles, { needBytes: 201 })).toThrow(AppError);
  });
});

describe('createFtpsUploader against fake implicit-FTPS server', () => {
  let server: FakeFtpsServer;

  beforeEach(async () => {
    server = await startFakeFtpsServer({
      initialFiles: {
        timelapse: { data: Buffer.alloc(0), isDirectory: true, modifiedAt: new Date('2026-12-01T00:00:00Z') },
        'user-print.gcode.3mf': { data: Buffer.alloc(1024), modifiedAt: new Date('2026-12-01T00:00:00Z') },
        'bonzai-1-old.gcode.3mf': {
          data: Buffer.alloc(50_000),
          modifiedAt: new Date('2026-12-10T00:00:00Z'),
        },
        'bonzai-2-mid.gcode.3mf': {
          data: Buffer.alloc(50_000),
          modifiedAt: new Date('2026-12-11T00:00:00Z'),
        },
        'bonzai-3-new.gcode.3mf': {
          data: Buffer.alloc(50_000),
          modifiedAt: new Date('2026-12-12T00:00:00Z'),
        },
      },
    });
  });

  afterEach(async () => {
    await server.close();
  });

  it('uploads via implicit TLS without SNI, offers the TLS session on the data channel, streams with progress, verifies size and cleans old files', async () => {
    const { log, lines } = capturingLogger();
    const uploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
      port: server.port,
      log,
      freeSpaceMarginBytes: 1024,
      nowMs,
    });

    const progress: UploadProgress[] = [];
    const result = await uploader.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-4-part.gcode.3mf',
      stick: freshStick(10 * 1024 * 1024),
      printer: IDLE,
      keepFiles: 2,
      onProgress: (p) => progress.push(p),
    });

    expect(result).toMatchObject({
      remote_name: 'bonzai-4-part.gcode.3mf',
      size_bytes: sampleBytes.length,
      verified: true,
      cleaned_files: ['bonzai-1-old.gcode.3mf'],
    });

    // Exact bytes stored in root on fake printer, user file & timelapse directory untouched.
    expect(server.files.get('bonzai-4-part.gcode.3mf')?.data.equals(sampleBytes)).toBe(true);
    expect(server.files.has('bonzai-1-old.gcode.3mf')).toBe(false);
    expect(server.files.has('bonzai-2-mid.gcode.3mf')).toBe(true);
    expect(server.files.has('bonzai-3-new.gcode.3mf')).toBe(true);
    expect(server.files.has('user-print.gcode.3mf')).toBe(true);
    expect(server.files.has('timelapse')).toBe(true);

    // No SNI on control or data sockets; the session is offered on the data channel (the fake takes it); no AVBL.
    expect(server.controlServerNames.every((s) => !s)).toBe(true);
    expect(server.dataServerNames.every((s) => !s)).toBe(true);
    expect(server.dataSessionReused.some(Boolean)).toBe(true);
    expect(server.commands.some((c) => c.startsWith('AVBL'))).toBe(false);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)?.bytes_sent).toBe(sampleBytes.length);

    // Logs contain neither access code nor host IP.
    const serializedLogs = JSON.stringify(lines);
    expect(serializedLogs).not.toContain(FTPS_TEST_ACCESS_CODE);
    expect(serializedLogs).not.toContain('127.0.0.1');
  });

  it('frees space by cleaning oldest bridge files before upload, or refuses with stickFull when still tight', async () => {
    const uploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
      port: server.port,
      log: silentLogger,
      freeSpaceMarginBytes: 10_000,
      nowMs,
    });

    // Required: 131072 + 10000 = 141072 bytes. Free: 60000 → needs 81072 freed → deletes 2 oldest (100000 freed).
    const ok = await uploader.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-4-tight.gcode.3mf',
      stick: freshStick(60_000),
      printer: IDLE,
      keepFiles: 5,
    });
    expect(ok.cleaned_files).toEqual(['bonzai-1-old.gcode.3mf', 'bonzai-2-mid.gcode.3mf']);

    // Now only bonzai-3-new (50000) and bonzai-4-tight (131072) exist; free_bytes = 0 with bonzai-4-tight protected → not enough!
    const err = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-5-too-big.gcode.3mf',
        stick: freshStick(0),
        printer: IDLE,
        protectedNames: ['bonzai-4-tight.gcode.3mf'],
      }),
      'unavailable',
      503,
    );
    expect(err.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.stickFull);
    expect(err.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.ftps.stickFull);
    expect(server.files.has('bonzai-5-too-big.gcode.3mf')).toBe(false);
    // Deleting bonzai-3-new would not have made room, so nothing was deleted.
    expect(server.files.has('bonzai-3-new.gcode.3mf')).toBe(true);
    expect(server.commands.some((c) => c.startsWith('DELE bonzai-3'))).toBe(false);
  });

  it('deletes nothing for room on a stale free space: too old or reported before the last upload', async () => {
    const uploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
      port: server.port,
      log: silentLogger,
      freeSpaceMarginBytes: 1024,
      nowMs,
    });
    const beforeUpload = freshStick(0);
    clock += FREE_SPACE_MAX_AGE_MS + 1;
    const tooOld = await uploader.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-4-a.gcode.3mf',
      stick: beforeUpload,
      printer: IDLE,
    });
    expect(tooOld.cleaned_files).toEqual([]);

    // Reported at the moment the last upload ended, not after it (the clock did not move).
    const sameTime = { usb_stick: true, free_bytes: 0, reported_at: new Date(clock) };
    const stale = await uploader.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-5-b.gcode.3mf',
      stick: sameTime,
      printer: IDLE,
    });
    expect(stale.cleaned_files).toEqual([]);
    expect(server.commands.some((c) => c.startsWith('DELE'))).toBe(false);

    // A fresh report of the same value does make room.
    const fresh = await uploader.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-6-c.gcode.3mf',
      stick: freshStick(sampleBytes.length + 1024 - 1),
      printer: IDLE,
    });
    expect(fresh.cleaned_files).toEqual(['bonzai-1-old.gcode.3mf']);
  });

  it('protects the file being printed: no deleting for room while busy, never the active file, by job id', async () => {
    const uploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
      port: server.port,
      log: silentLogger,
      freeSpaceMarginBytes: 1024,
      nowMs,
    });
    for (let id = 4; id <= 10; id++) {
      server.files.set(`bonzai-${id}-part.gcode.3mf`, {
        data: Buffer.alloc(1000),
        modifiedAt: new Date('2026-12-01T00:00:00Z'),
      });
    }
    // Job 3 printed again after job 10 exists; its file looks newest by time, but only the job id counts.
    const printing: PrinterActivity = { state: 'printing', activeFile: 'bonzai-3-new.gcode.3mf' };
    const before = [...server.files.keys()].sort();

    // Busy and short of space: stickFull before anything is deleted or written.
    const full = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-11-next.gcode.3mf',
        stick: freshStick(1000),
        printer: printing,
      }),
      'unavailable',
      503,
    );
    expect(full.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.stickFull);
    expect([...server.files.keys()].sort()).toEqual(before);
    expect(server.commands.some((c) => c.startsWith('DELE') || c.startsWith('STOR'))).toBe(false);

    // Overwriting the printed file while busy is refused.
    await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-3-new.gcode.3mf',
        stick: STICK,
        printer: printing,
      }),
      'conflict',
      409,
    );

    // With room, the housekeeping keeps the 2 newest by job id besides the new upload and the active file.
    const ok = await uploader.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-11-next.gcode.3mf',
      stick: STICK,
      printer: printing,
      keepFiles: 2,
    });
    expect(ok.cleaned_files).toEqual([
      'bonzai-1-old.gcode.3mf',
      'bonzai-2-mid.gcode.3mf',
      'bonzai-4-part.gcode.3mf',
      'bonzai-5-part.gcode.3mf',
      'bonzai-6-part.gcode.3mf',
      'bonzai-7-part.gcode.3mf',
      'bonzai-8-part.gcode.3mf',
    ]);
    expect([...server.files.keys()].filter((n) => n.startsWith('bonzai-')).sort()).toEqual([
      'bonzai-10-part.gcode.3mf',
      'bonzai-11-next.gcode.3mf',
      'bonzai-3-new.gcode.3mf',
      'bonzai-9-part.gcode.3mf',
    ]);

    // cleanupOldFiles and remove() never delete the active file, and remove() only bridge files.
    const cleaned = await uploader.cleanupOldFiles({
      printer: { state: 'idle', activeFile: 'bonzai-3-new.gcode.3mf' },
      keepFiles: 0,
    });
    expect(cleaned.deleted.sort()).toEqual([
      'bonzai-10-part.gcode.3mf',
      'bonzai-11-next.gcode.3mf',
      'bonzai-9-part.gcode.3mf',
    ]);
    await expectAppError(
      uploader.remove('bonzai-3-new.gcode.3mf', { state: 'idle', activeFile: 'bonzai-3-new.gcode.3mf' }),
      'conflict',
      409,
    );
    await expectAppError(uploader.remove('user-print.gcode.3mf', IDLE), 'validation_error', 400);
    expect(server.files.has('bonzai-3-new.gcode.3mf')).toBe(true);
    expect(server.files.has('user-print.gcode.3mf')).toBe(true);
    await uploader.remove('bonzai-3-new.gcode.3mf', IDLE);
    expect(server.files.has('bonzai-3-new.gcode.3mf')).toBe(false);
  });

  it('verifies remote size after upload and deletes corrupt/truncated remote file on mismatch', async () => {
    server.setFault('wrong_size');
    const uploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
      port: server.port,
      log: silentLogger,
      freeSpaceMarginBytes: 1024,
      nowMs,
    });

    const err = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-9-bad.gcode.3mf',
        stick: STICK,
        printer: IDLE,
      }),
      'unavailable',
      503,
    );
    expect(err.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.sizeMismatch);
    expect(err.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.ftps.sizeMismatch);
    // Partial/corrupt file was removed after mismatch.
    expect(server.files.has('bonzai-9-bad.gcode.3mf')).toBe(false);
  });

  it('returns clear localised errors for no stick (report & 553), 552 full, bad auth and lost connection', async () => {
    const { log, lines } = capturingLogger();
    const uploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
      port: server.port,
      log,
      freeSpaceMarginBytes: 1024,
      nowMs,
    });

    // No stick from report (does not even open FTPS).
    const noStick = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-10-a.gcode.3mf',
        stick: { usb_stick: false, free_bytes: null, reported_at: null },
        printer: IDLE,
      }),
      'unavailable',
      503,
    );
    expect(noStick.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.noStick);
    expect(noStick.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.ftps.noStick);

    // FTP 553 refusal
    server.setFault('refuse_553');
    const err553 = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-10-b.gcode.3mf',
        stick: STICK,
        printer: IDLE,
      }),
      'unavailable',
      503,
    );
    expect(err553.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.noStickOrPathRefused);

    // FTP 552 disk full
    server.setFault('refuse_552');
    const err552 = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-10-c.gcode.3mf',
        stick: STICK,
        printer: IDLE,
      }),
      'unavailable',
      503,
    );
    expect(err552.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.stickFull);

    // Connection dropped mid-upload
    server.setFault('drop_mid_upload');
    const errDrop = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-10-d.gcode.3mf',
        stick: STICK,
        printer: IDLE,
      }),
      'unavailable',
      503,
    );
    expect(errDrop.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.connectionLost);
    // The fake keeps what arrived, as vsFTPd does; the adapter deleted it on the same connection.
    expect(server.files.has('bonzai-10-d.gcode.3mf')).toBe(false);
    expect(server.commands).toContain('DELE bonzai-10-d.gcode.3mf');

    // Bad access code → 530 authFailed
    server.setFault(null);
    const badAuthUploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: 'wrong-secret-code' },
      port: server.port,
      log,
    });
    const errAuth = await expectAppError(
      badAuthUploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-10-e.gcode.3mf',
        stick: STICK,
        printer: IDLE,
      }),
      'unavailable',
      503,
    );
    expect(errAuth.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.authFailed);

    // Connection refused (closed server) → connectionLost, and logs never leak host or secrets.
    const deadPort = server.port;
    await server.close();
    const errRefused = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-10-f.gcode.3mf',
        stick: STICK,
        printer: IDLE,
      }),
      'unavailable',
      503,
    );
    expect(errRefused.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.connectionLost);
    expect(deadPort).toBeGreaterThan(0);

    const logText = JSON.stringify(lines);
    expect(logText).not.toContain(FTPS_TEST_ACCESS_CODE);
    expect(logText).not.toContain('wrong-secret-code');
    expect(logText).not.toContain('127.0.0.1');
  });
});

describe('createFtpsUploader with calls at the same time', () => {
  it('runs uploads, cleanups and removals one after another, in call order', async () => {
    const server = await startFakeFtpsServer();
    try {
      const uploader = createFtpsUploader({
        printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
        port: server.port,
        log: silentLogger,
      });
      const results = await Promise.allSettled([
        uploader.upload({
          localPath: sampleFile,
          remoteName: 'bonzai-31-a.gcode.3mf',
          stick: STICK,
          printer: IDLE,
        }),
        uploader.upload({
          localPath: join(workDir, 'missing.gcode.3mf'),
          remoteName: 'bonzai-30-missing.gcode.3mf',
          stick: STICK,
          printer: IDLE,
        }),
        uploader.upload({
          localPath: sampleFile,
          remoteName: 'bonzai-32-b.gcode.3mf',
          stick: STICK,
          printer: IDLE,
        }),
        uploader.cleanupOldFiles({ printer: IDLE, keepFiles: 1 }),
        uploader.remove('bonzai-32-b.gcode.3mf', IDLE),
      ]);

      expect(results.map((r) => r.status)).toEqual([
        'fulfilled',
        'rejected',
        'fulfilled',
        'fulfilled',
        'fulfilled',
      ]);
      // A failed call does not stop the queue; never two connections at once.
      expect(server.maxConcurrentControl).toBe(1);
      // In call order: the cleanup saw both uploads (deleting a, keeping b), the removal came last.
      expect(results[3]).toMatchObject({ value: { deleted: ['bonzai-31-a.gcode.3mf'] } });
      expect(server.files.size).toBe(0);
    } finally {
      await server.close();
    }
  });
});

describe('createFtpsUploader after a failed upload', () => {
  it('deletes the partial file on a fresh connection when the control connection died too', async () => {
    const server = await startFakeFtpsServer();
    try {
      server.setFault('drop_control_mid_upload');
      const { log, lines } = capturingLogger();
      const uploader = createFtpsUploader({
        printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
        port: server.port,
        log,
      });

      await expectAppError(
        uploader.upload({
          localPath: sampleFile,
          remoteName: 'bonzai-20-drop.gcode.3mf',
          stick: STICK,
          printer: IDLE,
        }),
        'unavailable',
        503,
      );

      expect(server.files.has('bonzai-20-drop.gcode.3mf')).toBe(false);
      expect(server.commands).toContain('DELE bonzai-20-drop.gcode.3mf');
      // A second login was needed for the deletion.
      expect(server.commands.filter((c) => c.startsWith('USER')).length).toBe(2);
      const logText = JSON.stringify(lines);
      expect(logText).toContain('Removed partial upload');
      expect(logText).not.toContain('127.0.0.1');
      expect(logText).not.toContain(FTPS_TEST_ACCESS_CODE);
    } finally {
      await server.close();
    }
  });
});

describe('createMockFtpsUploader', () => {
  it('streams local files, reports progress, cleans up old files and injects faults', async () => {
    const mock = createMockFtpsUploader({
      freeSpaceMarginBytes: 1024,
      now: () => new Date(clock),
      initialFiles: [
        {
          name: 'bonzai-1-old.gcode.3mf',
          size: 1000,
          isDirectory: false,
          modifiedAt: new Date('2026-12-10T00:00:00Z'),
        },
        {
          name: 'bonzai-2-old.gcode.3mf',
          size: 1000,
          isDirectory: false,
          modifiedAt: new Date('2026-12-11T00:00:00Z'),
        },
      ],
    });

    const events: UploadProgress[] = [];
    const res = await mock.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-3-new.gcode.3mf',
      stick: freshStick(5 * 1024 * 1024),
      printer: IDLE,
      keepFiles: 1,
      onProgress: (p) => events.push(p),
    });

    expect(res).toMatchObject({
      remote_name: 'bonzai-3-new.gcode.3mf',
      size_bytes: sampleBytes.length,
      verified: true,
      cleaned_files: ['bonzai-1-old.gcode.3mf'],
    });
    expect(events.at(-1)?.percent).toBe(100);
    expect((await mock.listRoot()).map((f) => f.name).sort()).toEqual([
      'bonzai-2-old.gcode.3mf',
      'bonzai-3-new.gcode.3mf',
    ]);

    mock.setFault('no_stick');
    await expectAppError(
      mock.upload({ localPath: sampleFile, remoteName: 'bonzai-4-x.gcode.3mf', stick: STICK, printer: IDLE }),
      'unavailable',
      503,
    );
    mock.setFault(null);
    // Too little room even after deleting every candidate: stickFull, nothing deleted.
    await expectAppError(
      mock.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-4-x.gcode.3mf',
        stick: freshStick(0),
        printer: IDLE,
      }),
      'unavailable',
      503,
    );
    // Busy: no deleting for room, and the active file is never removed.
    const printing: PrinterActivity = { state: 'paused', activeFile: 'bonzai-2-old.gcode.3mf' };
    await expectAppError(
      mock.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-4-x.gcode.3mf',
        stick: freshStick(sampleBytes.length + 1024 - 1),
        printer: printing,
      }),
      'unavailable',
      503,
    );
    await expectAppError(mock.remove('bonzai-2-old.gcode.3mf', printing), 'conflict', 409);
    expect(await mock.cleanupOldFiles({ printer: printing, keepFiles: 0 })).toEqual({
      deleted: ['bonzai-3-new.gcode.3mf'],
      freed_bytes: sampleBytes.length,
    });
    expect((await mock.listRoot()).map((f) => f.name)).toEqual(['bonzai-2-old.gcode.3mf']);

    mock.setFault('size_mismatch');
    await expectAppError(
      mock.upload({ localPath: sampleFile, remoteName: 'bonzai-4-x.gcode.3mf', stick: STICK, printer: IDLE }),
      'unavailable',
      503,
    );
  });
});
