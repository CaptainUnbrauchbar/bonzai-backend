// Reading and writing a card with the reader's storage-card commands, against tags in memory.

import { describe, expect, it } from 'vitest';
import {
  cardOf,
  damagedTagBytes,
  emulatedMifareClassic,
  emulatedNtag,
  MIFARE_CLASSIC_1K_ATR,
  NTAG_ATR,
  uriTagBytes,
  type EmulatedTag,
} from '../../src/adapters/nfc/emulated-tag.ts';
import { fromHex, hex, openSpoolTagBytes } from '../../src/services/nfc/ndef.ts';
import { atrKind, inspectTag, VerifyError, writeOpenSpool } from '../../src/services/nfc/tag.ts';
import type { OpenSpoolRecord } from '../../src/shared/nfc.ts';

const RECORD: OpenSpoolRecord = {
  type: 'PETG',
  color_hex: '00AAFF',
  brand: 'Generic',
  min_temp: 230,
  max_temp: 250,
};
const UID = fromHex('04A1B2C3D4E5F6');
const PLACED = '2026-12-18T12:00:00Z';

const writes = (tag: EmulatedTag) => tag.commands.filter((c) => c.kind === 'write').map((c) => c.page);

describe('the ATR', () => {
  it('tells an NTAG (MIFARE Ultralight family) from a MIFARE Classic and from other cards', () => {
    expect(hex(NTAG_ATR, ' ')).toBe('3B 8F 80 01 80 4F 0C A0 00 00 03 06 03 00 03 00 00 00 00 68');
    expect(atrKind(NTAG_ATR)).toBe('ultralight');
    expect(atrKind(MIFARE_CLASSIC_1K_ATR)).toBe('mifare_classic_1k');
    expect(atrKind(fromHex('3B8F8001804F0CA0000003060300020000000069'))).toBe('mifare_classic_4k');
    expect(atrKind(fromHex('3B8180018080'))).toBe('iso14443_4');
    expect(atrKind(null)).toBe('unknown');
    expect(atrKind(new Uint8Array(0))).toBe('unknown');
  });
});

describe('inspecting a tag', () => {
  it('reads a blank NTAG215: empty, writable', async () => {
    const tag = emulatedNtag({ uid: UID });
    expect(await inspectTag(cardOf(tag), PLACED)).toEqual({
      uid: '04A1B2C3D4E5F6',
      kind: 'empty',
      chip: 'ntag215',
      atr: hex(NTAG_ATR),
      data_area_bytes: 496,
      writable: true,
      refusal: null,
      openspool: null,
      placed_at: PLACED,
    });
    expect(writes(tag)).toEqual([]);
  });

  it('reads OpenSpool data, also from an NTAG216', async () => {
    const tag = emulatedNtag({ model: 'ntag216', content: openSpoolTagBytes(RECORD) });
    expect(await inspectTag(cardOf(tag), PLACED)).toMatchObject({
      kind: 'openspool',
      chip: 'ntag216',
      data_area_bytes: 872,
      writable: true,
      openspool: {
        version: '1.0',
        type: 'PETG',
        color_hex: '00AAFF',
        brand: 'Generic',
        min_temp: 230,
        max_temp: 250,
      },
    });
  });

  it('reports other and damaged content', async () => {
    expect(await inspectTag(cardOf(emulatedNtag({ content: uriTagBytes() })), PLACED)).toMatchObject({
      kind: 'ntag_other_content',
      writable: true,
    });
    expect(await inspectTag(cardOf(emulatedNtag({ content: damagedTagBytes() })), PLACED)).toMatchObject({
      kind: 'ntag_other_content',
    });
  });

  it('reports why a tag would not be written', async () => {
    const inspect = (tag: EmulatedTag) => inspectTag(cardOf(tag), PLACED);
    expect(await inspect(emulatedNtag({ locked: true }))).toMatchObject({
      writable: false,
      refusal: 'locked',
    });
    expect(await inspect(emulatedNtag({ dynamicallyLocked: true }))).toMatchObject({ refusal: 'locked' });
    expect(await inspect(emulatedNtag({ readOnly: true }))).toMatchObject({ refusal: 'read_only' });
    expect(await inspect(emulatedNtag({ unformatted: true }))).toMatchObject({
      kind: 'empty',
      chip: 'ntag_or_ultralight',
      refusal: 'not_formatted',
    });
    // An NTAG213 can hold a short record, so it is writable; whether a given one fits is checked when writing.
    expect(await inspect(emulatedNtag({ model: 'ntag213' }))).toMatchObject({
      chip: 'ntag213',
      writable: true,
    });
  });

  it('reads nothing but the UID of a MIFARE Classic – no authentication, no block read', async () => {
    const classic = emulatedMifareClassic({ uid: fromHex('A1B2C3D4') });
    expect(await inspectTag(cardOf(classic), PLACED)).toEqual({
      uid: 'A1B2C3D4',
      kind: 'foreign',
      chip: 'mifare_classic_1k',
      atr: hex(MIFARE_CLASSIC_1K_ATR),
      data_area_bytes: null,
      writable: false,
      refusal: 'foreign',
      openspool: null,
      placed_at: PLACED,
    });
    expect(classic.commands).toEqual([{ kind: 'uid' }]);
  });

  it('takes a tag that fails to answer as unreadable', async () => {
    const tag = emulatedNtag();
    tag.remove();
    expect(await inspectTag(cardOf(tag), PLACED)).toMatchObject({
      uid: null,
      kind: 'unreadable',
      refusal: 'unreadable',
    });

    const half = emulatedNtag({
      beforeCommand: (c) => {
        if (c.kind === 'read' && c.page === 4) throw new Error('gone');
      },
    });
    expect(await inspectTag(cardOf(half), PLACED)).toMatchObject({ kind: 'unreadable', chip: 'ntag215' });
  });

  it('takes a foreign chip whose UID cannot be read as unreadable, keeping the chip', async () => {
    const classic = emulatedMifareClassic();
    classic.remove();
    expect(await inspectTag(cardOf(classic), PLACED)).toMatchObject({
      uid: null,
      kind: 'unreadable',
      chip: 'mifare_classic_1k',
      writable: false,
      refusal: 'unreadable',
    });
  });

  it('refuses an NTAG whose CC declares a data area of no NTAG21x', async () => {
    expect(await inspectTag(cardOf(emulatedNtag({ model: 'ntag213', ccSize: 0x20 })), PLACED)).toMatchObject({
      chip: 'ntag_or_ultralight',
      data_area_bytes: 256,
      writable: false,
      refusal: 'unsupported',
    });
  });
});

describe('writing OpenSpool data', () => {
  it('writes the pages from 4 on of a blank NTAG215, one after the other, and reads them back', async () => {
    const tag = emulatedNtag();
    expect(await writeOpenSpool(cardOf(tag), RECORD)).toMatchObject({ type: 'PETG', color_hex: '00AAFF' });
    const pages = Math.ceil(openSpoolTagBytes(RECORD).length / 4);
    expect(writes(tag)).toEqual(Array.from({ length: pages }, (_, i) => 4 + i));
    expect(await inspectTag(cardOf(tag), PLACED)).toMatchObject({
      kind: 'openspool',
      openspool: { brand: 'Generic' },
    });
  });

  it('never touches UID, lock, CC or configuration pages, and leaves no lock bit set', async () => {
    const tag = emulatedNtag({ content: uriTagBytes() });
    const before = tag.memory();
    await writeOpenSpool(cardOf(tag), RECORD);
    const after = tag.memory();
    expect(hex(after.subarray(0, 16))).toBe(hex(before.subarray(0, 16)));
    expect(hex(after.subarray(0x82 * 4))).toBe(hex(before.subarray(0x82 * 4)));
    expect(writes(tag).every((page) => page >= 4 && page <= 127)).toBe(true);
  });

  it('refuses locked, read-only, unformatted, foreign and too small tags without writing', async () => {
    const cases: [EmulatedTag, string][] = [
      [emulatedNtag({ locked: true }), 'locked'],
      [emulatedNtag({ dynamicallyLocked: true }), 'locked'],
      [emulatedNtag({ readOnly: true }), 'read_only'],
      [emulatedNtag({ unformatted: true }), 'not_formatted'],
      [emulatedMifareClassic(), 'foreign'],
      [emulatedNtag({ model: 'ntag213' }), 'too_small'],
      // An NTAG213 whose CC claims 256 bytes: written by the CC, pages 40 on would be its lock and configuration.
      [emulatedNtag({ model: 'ntag213', ccSize: 0x20 }), 'unsupported'],
    ];
    for (const [tag, reason] of cases) {
      await expect(
        writeOpenSpool(cardOf(tag), { ...RECORD, brand: 'A rather long brand name for a sticker' }),
      ).rejects.toMatchObject({
        reason,
      });
      expect(writes(tag), reason).toEqual([]);
    }
  });

  it('notices a tag that does not keep what was written', async () => {
    const tag = emulatedNtag({ ignoreWrites: true });
    await expect(writeOpenSpool(cardOf(tag), RECORD)).rejects.toBeInstanceOf(VerifyError);
  });

  it('fails on a refused page write', async () => {
    const tag = emulatedNtag({ failWriteAt: 10 });
    await expect(writeOpenSpool(cardOf(tag), RECORD)).rejects.toMatchObject({ name: 'TagIoError' });
    expect(writes(tag).at(-1)).toBe(10);
  });
});
