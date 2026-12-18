// The OpenSpool/NDEF code against the spike's test vector (spikes/nfc/test-vector.json, which the Python and Node
// variants of spike C share), plus reading what a tag holds.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MIN_OPENSPOOL_BYTES,
  TagError,
  assertNoLockBits,
  bytesNeeded,
  dynamicLockPage,
  fromHex,
  hex,
  mimeRecord,
  ndefRecord,
  ndefTlv,
  ntagModel,
  openSpoolJson,
  openSpoolTagBytes,
  pageWrites,
  parseCapabilityContainer,
  readTagContent,
} from '../../src/services/nfc/ndef.ts';
import type { OpenSpoolRecord } from '../../src/shared/nfc.ts';

interface Vector {
  input: { type: string; colorHex: string; brand: string; minTemp: number; maxTemp: number };
  json: string;
  tagBytesHex: string;
  blankNtag215: {
    existingHex: string;
    dataAreaBytes: number;
    firstPage: number;
    lastPage: number;
    lastPageHex: string;
  };
  lockControlTlv: { existingHex: string; dataAreaBytes: number; firstPage: number; firstPageHex: string };
}

const vector = JSON.parse(
  readFileSync(new URL('../../spikes/nfc/test-vector.json', import.meta.url), 'utf8'),
) as Vector;
const record: OpenSpoolRecord = {
  type: vector.input.type,
  color_hex: vector.input.colorHex,
  brand: vector.input.brand,
  min_temp: vector.input.minTemp,
  max_temp: vector.input.maxTemp,
};

/** The data area of a blank NTAG215 after the planned writes. */
function written(content: Uint8Array, existingHex = vector.blankNtag215.existingHex): Uint8Array {
  const area = new Uint8Array(496);
  area.set(fromHex(existingHex));
  for (const w of pageWrites(content, 496, fromHex(existingHex))) area.set(w.data, (w.page - 4) * 4);
  return area;
}

describe('OpenSpool record', () => {
  it('has the OpenSpool fields in order, compact, values as strings', () => {
    expect(openSpoolJson(record)).toBe(vector.json);
    expect(Object.keys(JSON.parse(vector.json) as object)).toEqual([
      'protocol',
      'version',
      'type',
      'color_hex',
      'brand',
      'min_temp',
      'max_temp',
    ]);
  });

  it('gives the tag bytes of the test vector: NDEF TLV, short MIME record, terminator', () => {
    const bytes = openSpoolTagBytes(record);
    expect(hex(bytes)).toBe(vector.tagBytesHex);
    expect(bytes[0]).toBe(0x03);
    expect(bytes[1]).toBe(bytes.length - 3);
    expect(bytes[2]).toBe(0xd2);
    expect(bytes[3]).toBe(16);
    expect(bytes.at(-1)).toBe(0xfe);
  });

  it('normalises the colour and refuses what would not be OpenSpool', () => {
    expect(JSON.parse(openSpoolJson({ ...record, color_hex: '#ffaa00' })).color_hex).toBe('FFAA00');
    expect(() => openSpoolJson({ ...record, color_hex: 'FFAA' })).toThrow(TagError);
    expect(() => openSpoolJson({ ...record, min_temp: 230, max_temp: 220 })).toThrow(TagError);
    expect(() => openSpoolJson({ ...record, brand: 'Ünicode' })).toThrow(TagError);
  });

  it('uses the long forms for long payloads', () => {
    const long = mimeRecord('application/json', new Uint8Array(300));
    expect(long[0]).toBe(0xc2);
    expect([...long.subarray(2, 6)]).toEqual([0, 0, 1, 44]);
    expect([...ndefTlv(long).subarray(0, 4)]).toEqual([
      0x03,
      0xff,
      (long.length >> 8) & 0xff,
      long.length & 0xff,
    ]);
  });

  it('knows the smallest record there can be', () => {
    expect(MIN_OPENSPOOL_BYTES).toBeLessThan(144);
    expect(MIN_OPENSPOOL_BYTES).toBeGreaterThan(100);
  });
});

describe('page writes', () => {
  it('start at page 4 of a blank NTAG215 and stay in the data area', () => {
    const v = vector.blankNtag215;
    const writes = pageWrites(openSpoolTagBytes(record), v.dataAreaBytes, fromHex(v.existingHex));
    expect(writes[0]?.page).toBe(v.firstPage);
    expect(writes.at(-1)?.page).toBe(v.lastPage);
    expect(hex(writes.at(-1)?.data ?? new Uint8Array())).toBe(v.lastPageHex);
    for (const w of writes) {
      expect(w.page).toBeGreaterThanOrEqual(4);
      expect(w.page).toBeLessThanOrEqual(4 + v.dataAreaBytes / 4 - 1);
      expect(w.data).toHaveLength(4);
    }
  });

  it('keep a lock control TLV in front and do not write its page', () => {
    const v = vector.lockControlTlv;
    const writes = pageWrites(openSpoolTagBytes(record), v.dataAreaBytes, fromHex(v.existingHex));
    expect(writes[0]?.page).toBe(v.firstPage);
    expect(hex(writes[0]?.data ?? new Uint8Array())).toBe(v.firstPageHex);
  });

  it('refuse content larger than the data area (NTAG213 is too small for the vector)', () => {
    expect(() => pageWrites(openSpoolTagBytes(record), 144)).toThrow(
      expect.objectContaining({ reason: 'too_small' }),
    );
  });

  it('round trip: the written bytes read back as the same data', () => {
    const area = written(openSpoolTagBytes(record));
    expect(readTagContent(area)).toEqual({
      kind: 'openspool',
      data: {
        version: '1.0',
        type: 'PLA',
        color_hex: 'FFAA00',
        brand: 'Generic',
        min_temp: 190,
        max_temp: 220,
      },
    });
    expect(bytesNeeded(area.subarray(0, 16))).toBe(vector.tagBytesHex.length / 2);
  });

  it('round trip behind a lock control TLV', () => {
    const area = written(openSpoolTagBytes(record), vector.lockControlTlv.existingHex);
    expect(readTagContent(area)).toMatchObject({ kind: 'openspool', data: { type: 'PLA' } });
    expect(bytesNeeded(area.subarray(0, 16))).toBe(5 + vector.tagBytesHex.length / 2);
  });
});

describe('capability container and lock bits', () => {
  it('accepts a blank NTAG215 and refuses read-only and unformatted tags', () => {
    expect(parseCapabilityContainer(fromHex('E1103E00')).dataAreaBytes).toBe(496);
    expect(() => parseCapabilityContainer(fromHex('E1103E0F'))).toThrow(
      expect.objectContaining({ reason: 'read_only' }),
    );
    expect(() => parseCapabilityContainer(fromHex('00000000'))).toThrow(
      expect.objectContaining({ reason: 'not_formatted' }),
    );
    expect(dynamicLockPage(496)).toBe(0x82);
    expect(dynamicLockPage(872)).toBe(0xe2);
    expect(ntagModel(144)).toBe('ntag213');
    expect(ntagModel(48)).toBeNull();
  });

  it('detects static and dynamic lock bits', () => {
    expect(() => assertNoLockBits(fromHex('00000000'), fromHex('000000BD'))).not.toThrow();
    expect(() => assertNoLockBits(fromHex('0000F000'))).toThrow(
      expect.objectContaining({ reason: 'locked' }),
    );
    expect(() => assertNoLockBits(fromHex('00000000'), fromHex('01000000'))).toThrow(TagError);
  });
});

describe('reading what a tag holds', () => {
  const tlv = (record: Uint8Array) => ndefTlv(record);
  const json = (value: unknown) =>
    mimeRecord('application/json', new TextEncoder().encode(JSON.stringify(value)));

  it('takes a blank tag, a terminator alone and zeros as empty', () => {
    expect(readTagContent(fromHex('0300FE00'))).toEqual({ kind: 'empty' });
    expect(readTagContent(fromHex('FE000000'))).toEqual({ kind: 'empty' });
    expect(readTagContent(new Uint8Array(16))).toEqual({ kind: 'empty' });
  });

  it('takes a URI record, JSON of another protocol and damaged data as other content', () => {
    expect(readTagContent(tlv(ndefRecord(0x01, 'U', fromHex('046578616D706C652E636F6D'))))).toEqual({
      kind: 'ntag_other_content',
    });
    expect(readTagContent(tlv(json({ protocol: 'tigertag' })))).toEqual({ kind: 'ntag_other_content' });
    expect(readTagContent(tlv(mimeRecord('application/json', fromHex('7B7B7B'))))).toEqual({
      kind: 'ntag_other_content',
    });
    expect(readTagContent(fromHex('03FF07D0D2107E61'))).toEqual({ kind: 'ntag_other_content' });
    expect(readTagContent(fromHex('03' + '10' + 'D210'))).toEqual({ kind: 'ntag_other_content' });
    expect(readTagContent(fromHex('77777777'))).toEqual({ kind: 'ntag_other_content' });
  });

  it('checks each OpenSpool field on its own and drops what is malformed', () => {
    const content = readTagContent(
      tlv(
        json({
          protocol: 'OpenSpool',
          version: '1.0',
          type: ' PETG\u0007 ',
          color_hex: '#00aaffcc',
          brand: 'x'.repeat(65),
          min_temp: 230,
          max_temp: 'hot',
        }),
      ),
    );
    expect(content).toEqual({
      kind: 'openspool',
      data: { version: '1.0', type: 'PETG', color_hex: '00AAFF', brand: null, min_temp: 230, max_temp: null },
    });
  });

  it('finds the OpenSpool record behind another record', () => {
    const uri = ndefRecord(0x01, 'U', fromHex('0461'));
    const os = json({ protocol: 'openspool', type: 'PLA' });
    // Two records: MB on the first, ME on the second.
    const message = Uint8Array.from([uri[0]! & ~0x40, ...uri.subarray(1), os[0]! & ~0x80, ...os.subarray(1)]);
    expect(readTagContent(ndefTlv(message))).toMatchObject({ kind: 'openspool', data: { type: 'PLA' } });
  });
});
