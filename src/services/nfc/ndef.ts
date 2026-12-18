// OpenSpool tag content for NTAG213/215/216: an NDEF message with one MIME record `application/json`, in an NDEF
// TLV for an NFC Forum Type 2 tag, followed by the terminator TLV. Pure functions, no I/O. Taken over from the
// spike (`spikes/nfc/ndef.ts`, step 0.4; the spike stays as it was) and checked against its test vector.
//
// Sources:
// - OpenSpool format: https://github.com/spuder/OpenSpool/blob/main/docs/rfid.md ("Protocol"): one record of
//   type application/json with protocol, version, type, color_hex, brand, min_temp, max_temp; all values are
//   strings in its example, color_hex has 6 hex digits without "#".
// - NTAG213/215/216 data sheet (NXP, NTAG213_215_216 rev. 3.2), section 8.5 "Memory organization": NTAG215
//   has 135 pages of 4 bytes; user memory pages 4..129 (0x04..0x81); page 3 is the capability container
//   (CC, E1 10 3E 00 on a blank NTAG215 = 496 bytes data area); page 2 bytes 2-3 are the static lock bytes;
//   page 130 (0x82) bytes 0-2 are the dynamic lock bytes; 131..134 configuration, password, PACK.
// - NFC Forum Type 2 Tag and NDEF specifications (as summarised in the data sheet, section 8.5.6):
//   TLV 0x03 = NDEF message, 0xFE = terminator, 0x00 = NULL, 0x01 lock control, 0x02 memory control;
//   length in one byte, or 0xFF followed by two bytes (big endian) for 255 and more.
//
// Safety: this module only ever plans writes for pages from 4 up to the end of the data area that the capability
// container declares. Lock bytes, the CC and the configuration pages are never written, and nothing here sets a
// lock bit or makes the CC read-only.

import type { OpenSpoolData, OpenSpoolRecord } from '../../shared/nfc.ts';

export const FIRST_DATA_PAGE = 4;
export const PAGE_SIZE = 4;
export const MIME_JSON = 'application/json';

/** Why the content of a tag cannot be written or read; `reason` maps onto the API's refusals. */
export type TagErrorReason =
  'foreign' | 'not_formatted' | 'read_only' | 'locked' | 'unsupported' | 'too_small' | 'invalid_record';

export class TagError extends Error {
  override name = 'TagError';
  readonly reason: TagErrorReason;

  constructor(reason: TagErrorReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** Builds the OpenSpool JSON (compact, keys in the order of the specification, values as strings). */
export function openSpoolJson(record: OpenSpoolRecord): string {
  const color = record.color_hex.replace(/^#/, '').toUpperCase();
  // The API checks the record with zod; this repeats the rules that keep the bytes well-formed.
  if (!/^[0-9A-F]{6}$/.test(color)) throw new TagError('invalid_record', 'colour must be 6 hex digits');
  if (!/^[A-Za-z0-9+\- ]{1,20}$/.test(record.type)) throw new TagError('invalid_record', 'type looks wrong');
  if (!/^[\x20-\x7e]{1,40}$/.test(record.brand))
    throw new TagError('invalid_record', 'brand must be 1-40 printable ASCII characters');
  for (const t of [record.min_temp, record.max_temp]) {
    if (!Number.isInteger(t) || t < 0 || t > 500)
      throw new TagError('invalid_record', 'temperatures must be whole numbers 0..500');
  }
  if (record.min_temp > record.max_temp)
    throw new TagError('invalid_record', 'min temperature must not exceed max temperature');
  return JSON.stringify({
    protocol: 'openspool',
    version: '1.0',
    type: record.type,
    color_hex: color,
    brand: record.brand,
    min_temp: String(record.min_temp),
    max_temp: String(record.max_temp),
  });
}

/** One NDEF record, MB and ME set (a message of exactly one record). */
export function ndefRecord(tnf: number, type: string, payload: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  if (typeBytes.length > 255) throw new TagError('invalid_record', 'record type too long');
  const short = payload.length < 256;
  const header = 0x80 | 0x40 | (short ? 0x10 : 0) | (tnf & 0x07); // MB | ME | SR | TNF
  const lengthBytes = short
    ? [payload.length]
    : [
        (payload.length >>> 24) & 0xff,
        (payload.length >>> 16) & 0xff,
        (payload.length >>> 8) & 0xff,
        payload.length & 0xff,
      ];
  return Uint8Array.from([header, typeBytes.length, ...lengthBytes, ...typeBytes, ...payload]);
}

/** One MIME record (TNF 0x02). */
export function mimeRecord(mimeType: string, payload: Uint8Array): Uint8Array {
  return ndefRecord(0x02, mimeType, payload);
}

/** NDEF TLV (0x03) around the message, then the terminator TLV (0xFE). */
export function ndefTlv(message: Uint8Array): Uint8Array {
  if (message.length > 0xfffe) throw new TagError('too_small', 'NDEF message too long');
  const len =
    message.length < 0xff ? [message.length] : [0xff, (message.length >>> 8) & 0xff, message.length & 0xff];
  return Uint8Array.from([0x03, ...len, ...message, 0xfe]);
}

/** The complete bytes for page 4 onwards. */
export function openSpoolTagBytes(record: OpenSpoolRecord): Uint8Array {
  const json = new TextEncoder().encode(openSpoolJson(record));
  return ndefTlv(mimeRecord(MIME_JSON, json));
}

export interface CapabilityContainer {
  magic: number;
  version: number;
  /** Size of the data area in bytes (CC byte 2 * 8). */
  dataAreaBytes: number;
  /** CC byte 3: 0x00 = read and write allowed, 0x0F = read-only. */
  access: number;
}

/** Reads page 3 without judging it; `null` if it is not an NDEF capability container (magic 0xE1). */
export function readCapabilityContainer(page3: Uint8Array): CapabilityContainer | null {
  if (page3.length < 4 || page3[0] !== 0xe1) return null;
  return {
    magic: page3[0],
    version: page3[1] ?? 0,
    dataAreaBytes: (page3[2] ?? 0) * 8,
    access: page3[3] ?? 0,
  };
}

/** Parses page 3. Throws a TagError if it is not a valid, writable NDEF capability container. */
export function parseCapabilityContainer(page3: Uint8Array): CapabilityContainer {
  const cc = readCapabilityContainer(page3);
  if (!cc) {
    throw new TagError(
      'not_formatted',
      `page 3 is not an NDEF capability container (${hex(page3)}); the bridge never writes the CC`,
    );
  }
  if (cc.version >> 4 !== 1)
    throw new TagError('not_formatted', `unsupported NDEF mapping version 0x${cc.version.toString(16)}`);
  if (cc.access !== 0) {
    throw new TagError(
      'read_only',
      `tag is not writable (CC access byte 0x${cc.access.toString(16).padStart(2, '0')})`,
    );
  }
  return cc;
}

/** NTAG21x by the data area its CC declares; `null` for other sizes. */
export function ntagModel(dataAreaBytes: number): 'ntag213' | 'ntag215' | 'ntag216' | null {
  // CC size byte: NTAG213 0x12 (144 bytes), NTAG215 0x3E (496 bytes), NTAG216 0x6D (872 bytes).
  const table: Record<number, 'ntag213' | 'ntag215' | 'ntag216'> = {
    144: 'ntag213',
    496: 'ntag215',
    872: 'ntag216',
  };
  return table[dataAreaBytes] ?? null;
}

/** Dynamic lock page for the NTAG21x sizes the CC declares; undefined for unknown sizes. */
export function dynamicLockPage(dataAreaBytes: number): number | undefined {
  const table: Record<number, number> = { 144: 0x28, 496: 0x82, 872: 0xe2 };
  return table[dataAreaBytes];
}

/** Whether any static (page 2) or dynamic lock bit is set. */
export function hasLockBits(page2: Uint8Array, dynamicLock?: Uint8Array): boolean {
  const staticSet = (page2[2] ?? 0) !== 0 || (page2[3] ?? 0) !== 0;
  const dynamicSet =
    dynamicLock !== undefined &&
    ((dynamicLock[0] ?? 0) | (dynamicLock[1] ?? 0) | (dynamicLock[2] ?? 0)) !== 0;
  return staticSet || dynamicSet;
}

/** Throws if any static (page 2) or dynamic lock bit is set. */
export function assertNoLockBits(page2: Uint8Array, dynamicLock?: Uint8Array): void {
  if (hasLockBits(page2, dynamicLock)) throw new TagError('locked', 'lock bits are set; refusing to write');
}

export interface PageWrite {
  page: number;
  data: Uint8Array;
}

/**
 * Offset of the NDEF TLV in the data area: NULL (0x00), lock control (0x01) and memory control (0x02) TLVs in
 * front of it are kept. A blank NTAG215 starts with 03 00 FE (data sheet table 6), so the offset is 0 there;
 * NTAG213 and tags formatted by some phones start with a lock control TLV, which must stay.
 */
export function ndefStartOffset(area: Uint8Array): number {
  let i = 0;
  while (i < area.length) {
    const tag = area[i];
    if (tag === 0x00) {
      i += 1;
      continue;
    }
    if (tag === 0x01 || tag === 0x02) {
      const len = area[i + 1] ?? 0;
      if (len === 0xff) return 0; // control TLVs are 3 bytes long; anything else is unexpected
      i += 2 + len;
      continue;
    }
    return i;
  }
  return 0;
}

/** The bytes from page 4 on as they will stand after writing: kept control TLVs, then the content. */
export function plannedArea(content: Uint8Array, existing?: Uint8Array): Uint8Array {
  const prefix = existing ? existing.subarray(0, ndefStartOffset(existing)) : new Uint8Array(0);
  const bytes = new Uint8Array(prefix.length + content.length);
  bytes.set(prefix);
  bytes.set(content, prefix.length);
  return bytes;
}

/**
 * Plans the page writes for the content (NDEF TLV + terminator) from page 4 on. `existing` is what the tag
 * holds from page 4 on (at least 16 bytes): control TLVs in front of the NDEF TLV are kept, and pages that
 * hold only those kept bytes are not written. Pads the last page with zeros.
 */
export function pageWrites(content: Uint8Array, dataAreaBytes: number, existing?: Uint8Array): PageWrite[] {
  const prefixLength = existing ? ndefStartOffset(existing) : 0;
  const bytes = plannedArea(content, existing);
  if (bytes.length > dataAreaBytes) {
    throw new TagError(
      'too_small',
      `content needs ${bytes.length} bytes, the tag's data area has ${dataAreaBytes}`,
    );
  }
  const lastAllowedPage = FIRST_DATA_PAGE + dataAreaBytes / PAGE_SIZE - 1;
  const writes: PageWrite[] = [];
  for (let offset = 0; offset < bytes.length; offset += PAGE_SIZE) {
    if (offset + PAGE_SIZE <= prefixLength) continue; // page holds only kept control TLV bytes
    const data = new Uint8Array(PAGE_SIZE);
    data.set(bytes.subarray(offset, offset + PAGE_SIZE));
    const page = FIRST_DATA_PAGE + offset / PAGE_SIZE;
    if (page < FIRST_DATA_PAGE || page > lastAllowedPage) throw new Error(`page ${page} out of range`);
    writes.push({ page, data });
  }
  return writes;
}

/** How many bytes from page 4 must be read to hold the whole first NDEF TLV; a small first read is enough. */
export function bytesNeeded(firstBytes: Uint8Array): number {
  const i = ndefStartOffset(firstBytes);
  const tag = firstBytes[i];
  if (tag !== 0x03) return firstBytes.length;
  const len = firstBytes[i + 1] ?? 0;
  if (len === 0xff) return i + 4 + (((firstBytes[i + 2] ?? 0) << 8) | (firstBytes[i + 3] ?? 0)) + 1;
  return i + 2 + len + 1;
}

/** What the data area holds: nothing, an NDEF message, or something that does not parse. */
export type TlvContent = { kind: 'empty' } | { kind: 'message'; message: Uint8Array } | { kind: 'damaged' };

/** Finds the first NDEF message in the TLV area (bytes from page 4). */
export function readTlvContent(area: Uint8Array): TlvContent {
  let i = 0;
  while (i < area.length) {
    const tag = area[i] ?? 0;
    if (tag === 0x00) {
      i += 1;
      continue;
    }
    if (tag === 0xfe) return { kind: 'empty' };
    let len = area[i + 1];
    if (len === undefined) return { kind: 'damaged' };
    let start = i + 2;
    if (len === 0xff) {
      if (i + 3 >= area.length) return { kind: 'damaged' };
      len = ((area[i + 2] ?? 0) << 8) | (area[i + 3] ?? 0);
      start = i + 4;
    }
    if (start + len > area.length) return { kind: 'damaged' };
    if (tag === 0x03) {
      return len === 0 ? { kind: 'empty' } : { kind: 'message', message: area.subarray(start, start + len) };
    }
    if (tag !== 0x01 && tag !== 0x02 && tag !== 0xfd) return { kind: 'damaged' };
    i = start + len;
  }
  return { kind: 'empty' };
}

export interface NdefRecord {
  tnf: number;
  type: string;
  payload: Uint8Array;
}

/** The records of an NDEF message. Throws a TagError when a record runs past the message. */
export function parseNdefRecords(message: Uint8Array): NdefRecord[] {
  const records: NdefRecord[] = [];
  let i = 0;
  while (i < message.length) {
    const header = message[i] ?? 0;
    const sr = (header & 0x10) !== 0;
    const il = (header & 0x08) !== 0;
    const typeLength = message[i + 1] ?? 0;
    let j = i + 2;
    let payloadLength: number;
    if (sr) {
      payloadLength = message[j] ?? 0;
      j += 1;
    } else {
      payloadLength =
        (((message[j] ?? 0) << 24) |
          ((message[j + 1] ?? 0) << 16) |
          ((message[j + 2] ?? 0) << 8) |
          (message[j + 3] ?? 0)) >>>
        0;
      j += 4;
    }
    const idLength = il ? (message[j++] ?? 0) : 0;
    if (j + typeLength + idLength + payloadLength > message.length)
      throw new TagError('invalid_record', 'NDEF record is cut off');
    const type = new TextDecoder().decode(message.subarray(j, j + typeLength));
    j += typeLength + idLength;
    records.push({ tnf: header & 0x07, type, payload: message.subarray(j, j + payloadLength) });
    i = j + payloadLength;
    if ((header & 0x40) !== 0) break; // ME
  }
  return records;
}

/** What the data area of an NTAG holds, as far as the bridge cares. */
export type TagContent =
  { kind: 'empty' } | { kind: 'openspool'; data: OpenSpoolData } | { kind: 'ntag_other_content' };

/** Reads the content from the bytes of page 4 onwards. Never throws: damaged data is other content. */
export function readTagContent(area: Uint8Array): TagContent {
  const tlv = readTlvContent(area);
  if (tlv.kind === 'empty') return { kind: 'empty' };
  if (tlv.kind === 'damaged') return { kind: 'ntag_other_content' };
  let records: NdefRecord[];
  try {
    records = parseNdefRecords(tlv.message);
  } catch {
    return { kind: 'ntag_other_content' };
  }
  for (const record of records) {
    if (record.tnf !== 0x02 || record.type.toLowerCase() !== MIME_JSON) continue;
    const data = parseOpenSpoolPayload(record.payload);
    if (data) return { kind: 'openspool', data };
  }
  return { kind: 'ntag_other_content' };
}

const MAX_TEXT = { version: 16, type: 32, brand: 64 } as const;

/** A printable text of at most `max` characters, or `null`. */
function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return clean === '' || clean.length > max ? null : clean;
}

/** A temperature in °C given as a string or a number, 0..500, or `null`. */
function temperature(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 500 ? n : null;
}

/** RRGGBB in uppercase from RRGGBB or RRGGBBAA, with or without `#`; `null` otherwise. */
function color(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^#?([0-9A-Fa-f]{6})(?:[0-9A-Fa-f]{2})?$/.exec(value.trim());
  return match?.[1] ? match[1].toUpperCase() : null;
}

/** OpenSpool data from a record's payload, each field checked on its own; `null` if it is not OpenSpool. */
export function parseOpenSpoolPayload(payload: Uint8Array): OpenSpoolData | null {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const fields = data as Record<string, unknown>;
  if (typeof fields.protocol !== 'string' || fields.protocol.toLowerCase() !== 'openspool') return null;
  return {
    version: text(fields.version, MAX_TEXT.version),
    type: text(fields.type, MAX_TEXT.type),
    color_hex: color(fields.color_hex),
    brand: text(fields.brand, MAX_TEXT.brand),
    min_temp: temperature(fields.min_temp),
    max_temp: temperature(fields.max_temp),
  };
}

/** The smallest OpenSpool content there can be: a tag with a smaller data area can never take one. */
export const MIN_OPENSPOOL_BYTES = openSpoolTagBytes({
  type: 'X',
  color_hex: '000000',
  brand: 'X',
  min_temp: 0,
  max_temp: 0,
}).length;

export function hex(bytes: Uint8Array, separator = ''): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(separator);
}

export function fromHex(value: string): Uint8Array {
  const clean = value.replace(/[\s:]/g, '');
  if (!/^(?:[0-9A-Fa-f]{2})*$/.test(clean)) throw new Error('not hex');
  return Uint8Array.from(clean.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}
