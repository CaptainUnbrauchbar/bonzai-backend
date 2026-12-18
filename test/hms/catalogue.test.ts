import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createHmsCatalogue,
  HMS_CATALOGUE_FILE,
  HMS_CATALOGUE_MAX_BYTES,
  loadHmsCatalogue,
} from '../../src/services/hms/catalogue.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { capturingLogger } from '../helpers.ts';
import { TEST_TEXTS, testHmsFile } from './fixtures.ts';

describe('the HMS catalogue', () => {
  const catalogue = createHmsCatalogue(testHmsFile());

  it('gives the text of an HMS code in the language asked for, with or without dashes, in any case', () => {
    expect(catalogue.hms('0300-9600-0003-0001', 'en')).toBe(TEST_TEXTS.door.en);
    expect(catalogue.hms('0300-9600-0003-0001', 'de')).toBe(TEST_TEXTS.door.de);
    expect(catalogue.hms('0300960000030001', 'de')).toBe(TEST_TEXTS.door.de);
    expect(catalogue.hms('07ff-2000-0002-0002', 'en')).toBe(TEST_TEXTS.externalEmpty.en);
  });

  it('falls back to English where the catalogue has no German text', () => {
    expect(catalogue.hms('07FF-2000-0002-0002', 'de')).toBe(TEST_TEXTS.externalEmpty.en);
  });

  it('has no text for an unknown or malformed code: the code is then shown alone', () => {
    expect(catalogue.hms('0C00-0300-0002-0001', 'en')).toBeNull();
    expect(catalogue.hms('0300-9600-0003', 'en')).toBeNull();
    expect(catalogue.hms('not a code', 'de')).toBeNull();
    expect(catalogue.hms('constructor', 'en')).toBeNull();
  });

  it('gives the text of a numeric print_error code', () => {
    expect(catalogue.printError(83_918_929, 'en')).toBe(TEST_TEXTS.wrongPlate.en);
    expect(catalogue.printError(83_918_929, 'de')).toBe(TEST_TEXTS.wrongPlate.de);
    expect(catalogue.printError(0x07ff_c006, 'de')).toBe(TEST_TEXTS.feed.de);
    expect(catalogue.printError(0x07ff_8007, 'en')).toBeNull();
  });

  it('has no text for 0, a negative, a fractional or a value beyond 32 bits', () => {
    for (const code of [0, -1, 1.5, 0x1_0000_0000, Number.NaN]) {
      expect(catalogue.printError(code, 'en')).toBeNull();
    }
  });

  it('knows our own texts of the codes confirmed on the P2S without a file', () => {
    const own = createHmsCatalogue();

    expect(own.printError(50_348_044, 'en')).toBe(API_MESSAGES.en.hms.printErrors['0300400C']);
    expect(own.printError(50_348_044, 'de')).toBe(API_MESSAGES.de.hms.printErrors['0300400C']);
    expect(own.printError(83_918_946, 'de')).toBe(API_MESSAGES.de.hms.printErrors['05008062']);
    expect(own.hms('0300-9600-0003-0001', 'en')).toBeNull();
    expect(own.source).toBeNull();
    expect(own.size).toEqual({ hms: 0, print_error: 0 });
  });

  it("prefers the file's text in the language asked for, then our own, then the file's English", () => {
    const file = testHmsFile();
    file.print_error['05008062'] = ['Test: marker unread', null];
    const mixed = createHmsCatalogue(file);

    // The file's text wins over our own.
    expect(mixed.printError(83_918_929, 'de')).toBe(TEST_TEXTS.wrongPlate.de);
    // Without a German text in the file, our German text comes before the file's English one.
    expect(mixed.printError(83_918_946, 'de')).toBe(API_MESSAGES.de.hms.printErrors['05008062']);
    expect(mixed.printError(83_918_946, 'en')).toBe('Test: marker unread');
    // Our own text where the file has none.
    expect(mixed.printError(50_348_044, 'en')).toBe(API_MESSAGES.en.hms.printErrors['0300400C']);
  });

  it('says where its texts came from and how many there are', () => {
    expect(catalogue.source).toMatchObject({ name: 'test', ref: 'test-ref', date: '2026-12-18' });
    expect(catalogue.size).toEqual({ hms: 2, print_error: 2 });
  });
});

describe('loading the HMS catalogue', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const fileWith = (content: string | null): string => {
    const dir = mkdtempSync(join(tmpdir(), 'hms-'));
    dirs.push(dir);
    const path = join(dir, HMS_CATALOGUE_FILE);
    if (content !== null) writeFileSync(path, content);
    return path;
  };

  it('reads a valid file and says what it loaded, without the path', () => {
    const { log, lines } = capturingLogger();
    const path = fileWith(JSON.stringify(testHmsFile()));

    const catalogue = loadHmsCatalogue(path, log);

    expect(catalogue.hms('0300-9600-0003-0001', 'de')).toBe(TEST_TEXTS.door.de);
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: 'info',
        msg: 'HMS texts loaded',
        hms: 2,
        print_error: 2,
        ref: 'test-ref',
      }),
    );
    expect(JSON.stringify(lines)).not.toContain(path);
  });

  it('runs on without a file: our own texts alone, and a hint how to fetch the texts', () => {
    const { log, lines } = capturingLogger();

    const catalogue = loadHmsCatalogue(fileWith(null), log);

    expect(catalogue.size).toEqual({ hms: 0, print_error: 0 });
    expect(catalogue.printError(50_348_044, 'en')).toBe(API_MESSAGES.en.hms.printErrors['0300400C']);
    expect(lines).toContainEqual(expect.objectContaining({ level: 'info', hint: 'npm run hms:fetch' }));
  });

  it('warns about a file over the size limit without reading it, and runs on with our own texts', () => {
    const { log, lines } = capturingLogger();
    const content = JSON.stringify(testHmsFile());
    const bytes = Buffer.byteLength(content);

    const catalogue = loadHmsCatalogue(fileWith(content), log, { maxBytes: bytes - 1 });

    expect(catalogue.source).toBeNull();
    expect(catalogue.hms('0300-9600-0003-0001', 'en')).toBeNull();
    expect(lines).toContainEqual(expect.objectContaining({ level: 'warn', bytes, max_bytes: bytes - 1 }));
    expect(HMS_CATALOGUE_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(loadHmsCatalogue(fileWith(content), log, { maxBytes: bytes }).source).not.toBeNull();
  });

  it.each([
    ['not JSON', '{"format":'],
    ['another format', JSON.stringify({ ...testHmsFile(), format: 2 })],
    ['a malformed code', JSON.stringify({ ...testHmsFile(), hms: { '0300-9600': ['a', 'b'] } })],
    ['an empty text', JSON.stringify({ ...testHmsFile(), print_error: { '05008051': ['', 'b'] } })],
  ])('warns about a file with %s and runs on with our own texts', (_label, content) => {
    const { log, lines } = capturingLogger();

    const catalogue = loadHmsCatalogue(fileWith(content), log);

    expect(catalogue.source).toBeNull();
    expect(catalogue.printError(83_918_929, 'en')).toBe(API_MESSAGES.en.hms.printErrors['05008051']);
    expect(lines).toContainEqual(expect.objectContaining({ level: 'warn', file: HMS_CATALOGUE_FILE }));
  });
});
