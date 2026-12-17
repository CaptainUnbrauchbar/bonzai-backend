import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createFtpsUploader,
  isBridgeManagedFile,
  remoteFileNameForJob,
  selectFilesForCleanup,
  validateRemoteRootName,
  type StickFile,
  type UploadProgress,
} from '../../src/adapters/printer/ftps.ts';
import { createMockFtpsUploader } from '../../src/adapters/printer/ftps-mock.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { capturingLogger } from '../helpers.ts';
import { FTPS_TEST_ACCESS_CODE, startFakeFtpsServer, type FakeFtpsServer } from './fake-ftps.ts';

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

  it('uploads via implicit TLS without SNI, reuses TLS session, streams with progress, verifies size and cleans old files', async () => {
    const { log, lines } = capturingLogger();
    const uploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
      port: server.port,
      log,
      freeSpaceMarginBytes: 1024,
    });

    const progress: UploadProgress[] = [];
    const result = await uploader.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-4-part.gcode.3mf',
      stick: { usb_stick: true, free_bytes: 10 * 1024 * 1024 },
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

    // No SNI sent on control or data sockets; TLS session reused on data channel; AVBL never sent.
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
    });

    // Required: 131072 + 10000 = 141072 bytes. Free: 60000 → needs 81072 freed → deletes 2 oldest (100000 freed).
    const ok = await uploader.upload({
      localPath: sampleFile,
      remoteName: 'bonzai-4-tight.gcode.3mf',
      stick: { usb_stick: true, free_bytes: 60_000 },
      keepFiles: 5,
    });
    expect(ok.cleaned_files).toEqual(['bonzai-1-old.gcode.3mf', 'bonzai-2-mid.gcode.3mf']);

    // Now only bonzai-3-new (50000) and bonzai-4-tight (131072) exist; free_bytes = 0 with bonzai-4-tight protected → not enough!
    const err = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-5-too-big.gcode.3mf',
        stick: { usb_stick: true, free_bytes: 0 },
        protectedNames: ['bonzai-4-tight.gcode.3mf'],
      }),
      'unavailable',
      503,
    );
    expect(err.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.stickFull);
    expect(err.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.ftps.stickFull);
    expect(server.files.has('bonzai-5-too-big.gcode.3mf')).toBe(false);
  });

  it('verifies remote size after upload and deletes corrupt/truncated remote file on mismatch', async () => {
    server.setFault('wrong_size');
    const uploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: FTPS_TEST_ACCESS_CODE },
      port: server.port,
      log: silentLogger,
      freeSpaceMarginBytes: 1024,
    });

    const err = await expectAppError(
      uploader.upload({ localPath: sampleFile, remoteName: 'bonzai-9-bad.gcode.3mf' }),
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
    });

    // No stick from report (does not even open FTPS).
    const noStick = await expectAppError(
      uploader.upload({
        localPath: sampleFile,
        remoteName: 'bonzai-10-a.gcode.3mf',
        stick: { usb_stick: false, free_bytes: null },
      }),
      'unavailable',
      503,
    );
    expect(noStick.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.noStick);
    expect(noStick.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.ftps.noStick);

    // FTP 553 refusal
    server.setFault('refuse_553');
    const err553 = await expectAppError(
      uploader.upload({ localPath: sampleFile, remoteName: 'bonzai-10-b.gcode.3mf' }),
      'unavailable',
      503,
    );
    expect(err553.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.noStickOrPathRefused);

    // FTP 552 disk full
    server.setFault('refuse_552');
    const err552 = await expectAppError(
      uploader.upload({ localPath: sampleFile, remoteName: 'bonzai-10-c.gcode.3mf' }),
      'unavailable',
      503,
    );
    expect(err552.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.stickFull);

    // Connection dropped mid-upload
    server.setFault('drop_mid_upload');
    const errDrop = await expectAppError(
      uploader.upload({ localPath: sampleFile, remoteName: 'bonzai-10-d.gcode.3mf' }),
      'unavailable',
      503,
    );
    expect(errDrop.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.connectionLost);

    // Bad access code → 530 authFailed
    server.setFault(null);
    const badAuthUploader = createFtpsUploader({
      printer: { host: '127.0.0.1', accessCode: 'wrong-secret-code' },
      port: server.port,
      log,
    });
    const errAuth = await expectAppError(
      badAuthUploader.upload({ localPath: sampleFile, remoteName: 'bonzai-10-e.gcode.3mf' }),
      'unavailable',
      503,
    );
    expect(errAuth.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.ftps.authFailed);

    // Connection refused (closed server) → connectionLost, and logs never leak host or secrets.
    const deadPort = server.port;
    await server.close();
    const errRefused = await expectAppError(
      uploader.upload({ localPath: sampleFile, remoteName: 'bonzai-10-f.gcode.3mf' }),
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

describe('createMockFtpsUploader', () => {
  it('streams local files, reports progress, cleans up old files and injects faults', async () => {
    const mock = createMockFtpsUploader({
      freeSpaceMarginBytes: 1024,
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
      stick: { usb_stick: true, free_bytes: 5 * 1024 * 1024 },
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
      mock.upload({ localPath: sampleFile, remoteName: 'bonzai-4-x.gcode.3mf' }),
      'unavailable',
      503,
    );
    mock.setFault('size_mismatch');
    await expectAppError(
      mock.upload({ localPath: sampleFile, remoteName: 'bonzai-4-x.gcode.3mf' }),
      'unavailable',
      503,
    );
  });
});
