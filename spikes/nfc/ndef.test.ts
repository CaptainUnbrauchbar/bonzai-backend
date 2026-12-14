// Tests for the OpenSpool/NDEF code, no reader needed. nfc/py/test_ndef.py checks the same vector.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  assertNoLockBits,
  bytesNeeded,
  dynamicLockPage,
  hex,
  mimeRecord,
  ndefTlv,
  openSpoolJson,
  openSpoolTagBytes,
  pageWrites,
  parseCapabilityContainer,
  parseOpenSpool,
  TagError,
} from './ndef.ts';
import type { OpenSpoolInput } from './ndef.ts';

interface Vector {
  input: OpenSpoolInput;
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

const vector = JSON.parse(readFileSync(new URL('./test-vector.json', import.meta.url), 'utf8')) as Vector;
const fromHex = (h: string): Uint8Array => Uint8Array.from(Buffer.from(h, 'hex'));
const compact = (bytes: Uint8Array): string => hex(bytes).replace(/ /g, '');

test('the JSON has the OpenSpool fields in order, compact, values as strings', () => {
  assert.equal(openSpoolJson(vector.input), vector.json);
  assert.deepEqual(Object.keys(JSON.parse(vector.json) as object), [
    'protocol',
    'version',
    'type',
    'color_hex',
    'brand',
    'min_temp',
    'max_temp',
  ]);
});

test('tag bytes: NDEF TLV, short MIME record application/json, terminator', () => {
  const bytes = openSpoolTagBytes(vector.input);
  assert.equal(compact(bytes), vector.tagBytesHex);
  assert.equal(bytes[0], 0x03, 'NDEF message TLV');
  assert.equal(bytes[1], bytes.length - 3, 'TLV length = record length');
  assert.equal(bytes[2], 0xd2, 'MB | ME | SR | TNF=2 (MIME)');
  assert.equal(bytes[3], 16, 'type length of "application/json"');
  assert.equal(bytes[4], vector.json.length, 'payload length');
  assert.equal(bytes.at(-1), 0xfe, 'terminator TLV');
});

test('long payloads use the 4-byte length and the 3-byte TLV length', () => {
  const record = mimeRecord('application/json', new Uint8Array(300));
  assert.equal(record[0], 0xc2, 'MB | ME | TNF=2, SR not set');
  assert.deepEqual([...record.subarray(2, 6)], [0, 0, 1, 44]);
  const tlv = ndefTlv(record);
  assert.deepEqual([...tlv.subarray(0, 4)], [0x03, 0xff, (record.length >> 8) & 0xff, record.length & 0xff]);
});

test('page writes on a blank NTAG215 start at page 4 and stay in the data area', () => {
  const v = vector.blankNtag215;
  const writes = pageWrites(openSpoolTagBytes(vector.input), v.dataAreaBytes, fromHex(v.existingHex));
  assert.equal(writes[0]?.page, v.firstPage);
  assert.equal(writes.at(-1)?.page, v.lastPage);
  assert.equal(compact(writes.at(-1)?.data ?? new Uint8Array()), v.lastPageHex);
  for (const w of writes) {
    assert.ok(w.page >= 4 && w.page <= 4 + v.dataAreaBytes / 4 - 1, `page ${w.page} in range`);
    assert.equal(w.data.length, 4);
  }
});

test('a lock control TLV in front is kept and its page is not written', () => {
  const v = vector.lockControlTlv;
  const writes = pageWrites(openSpoolTagBytes(vector.input), v.dataAreaBytes, fromHex(v.existingHex));
  assert.equal(writes[0]?.page, v.firstPage);
  assert.equal(compact(writes[0]?.data ?? new Uint8Array()), v.firstPageHex);
});

test('content larger than the data area is refused (NTAG213 is too small)', () => {
  assert.throws(() => pageWrites(openSpoolTagBytes(vector.input), 144), TagError);
});

test('round trip: the written bytes parse back to the same data', () => {
  const v = vector.blankNtag215;
  const memory = new Uint8Array(v.dataAreaBytes);
  for (const w of pageWrites(openSpoolTagBytes(vector.input), v.dataAreaBytes, fromHex(v.existingHex))) {
    memory.set(w.data, (w.page - 4) * 4);
  }
  assert.deepEqual(parseOpenSpool(memory), JSON.parse(vector.json));
  assert.equal(bytesNeeded(memory.subarray(0, 16)), vector.tagBytesHex.length / 2);
});

test('capability container: blank NTAG215 accepted, read-only and unformatted refused', () => {
  assert.equal(parseCapabilityContainer(fromHex('E1103E00')).dataAreaBytes, 496);
  assert.throws(() => parseCapabilityContainer(fromHex('E1103E0F')), /not writable/);
  assert.throws(() => parseCapabilityContainer(fromHex('00000000')), /never writes the CC/);
  assert.equal(dynamicLockPage(496), 0x82);
  assert.equal(dynamicLockPage(872), 0xe2);
});

test('lock bits are detected', () => {
  assert.doesNotThrow(() => assertNoLockBits(fromHex('00000000'), fromHex('000000BD')));
  assert.throws(() => assertNoLockBits(fromHex('0000F000')), /static lock/);
  assert.throws(() => assertNoLockBits(fromHex('00000000'), fromHex('01000000')), /dynamic lock/);
});

test('bad input is refused', () => {
  assert.throws(() => openSpoolJson({ ...vector.input, colorHex: 'FFAA' }), TagError);
  assert.throws(() => openSpoolJson({ ...vector.input, minTemp: 230, maxTemp: 220 }), TagError);
  assert.equal(JSON.parse(openSpoolJson({ ...vector.input, colorHex: '#ffaa00' })).color_hex, 'FFAA00');
});
