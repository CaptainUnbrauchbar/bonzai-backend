// OpenSpool tag content for NTAG215/216: NDEF message with one MIME record "application/json", in an
// NDEF TLV for an NFC Forum Type 2 tag, followed by the terminator TLV. Pure functions, no I/O.
// nfc/py/ndef.py is the same logic in Python; both are tested against nfc/test-vector.json.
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
// Safety: this module only ever produces writes for pages from 4 up to the end of the data area that the
// capability container declares. Lock bytes, CC and configuration pages are never written.

export const FIRST_DATA_PAGE = 4;
export const PAGE_SIZE = 4;
export const MIME_JSON = 'application/json';

export interface OpenSpoolInput {
  type: string;
  colorHex: string;
  brand: string;
  minTemp: number;
  maxTemp: number;
}

export interface OpenSpoolData {
  protocol: string;
  version: string;
  type: string;
  color_hex: string;
  brand: string;
  min_temp: string;
  max_temp: string;
}

export class TagError extends Error {
  override name = 'TagError';
}

/** Builds the OpenSpool JSON (compact, keys in the order of the specification). */
export function openSpoolJson(input: OpenSpoolInput): string {
  const color = input.colorHex.replace(/^#/, '').toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(color))
    throw new TagError(`colour must be 6 hex digits (RRGGBB), got "${input.colorHex}"`);
  if (!/^[A-Za-z0-9+\- ]{1,20}$/.test(input.type)) throw new TagError(`type looks wrong: "${input.type}"`);
  if (!/^[\x20-\x7e]{1,40}$/.test(input.brand))
    throw new TagError(`brand must be 1-40 printable ASCII characters`);
  for (const t of [input.minTemp, input.maxTemp]) {
    if (!Number.isInteger(t) || t < 0 || t > 500)
      throw new TagError(`temperatures must be whole numbers 0..500, got ${t}`);
  }
  if (input.minTemp > input.maxTemp) throw new TagError('min temperature must not exceed max temperature');
  const data: OpenSpoolData = {
    protocol: 'openspool',
    version: '1.0',
    type: input.type,
    color_hex: color,
    brand: input.brand,
    min_temp: String(input.minTemp),
    max_temp: String(input.maxTemp),
  };
  return JSON.stringify(data);
}

/** One NDEF record, MB and ME set (a message of exactly one record), TNF 0x02 (MIME media type). */
export function mimeRecord(mimeType: string, payload: Uint8Array): Uint8Array {
  const type = new TextEncoder().encode(mimeType);
  if (type.length > 255) throw new TagError('MIME type too long');
  const short = payload.length < 256;
  const header = 0x80 | 0x40 | (short ? 0x10 : 0) | 0x02; // MB | ME | SR | TNF=2
  const lengthBytes = short
    ? [payload.length]
    : [
        (payload.length >>> 24) & 0xff,
        (payload.length >>> 16) & 0xff,
        (payload.length >>> 8) & 0xff,
        payload.length & 0xff,
      ];
  return Uint8Array.from([header, type.length, ...lengthBytes, ...type, ...payload]);
}

/** NDEF TLV (0x03) around the message, then the terminator TLV (0xFE). */
export function ndefTlv(message: Uint8Array): Uint8Array {
  if (message.length > 0xfffe) throw new TagError('NDEF message too long');
  const len =
    message.length < 0xff ? [message.length] : [0xff, (message.length >>> 8) & 0xff, message.length & 0xff];
  return Uint8Array.from([0x03, ...len, ...message, 0xfe]);
}

/** The complete bytes for page 4 onwards. */
export function openSpoolTagBytes(input: OpenSpoolInput): Uint8Array {
  const json = new TextEncoder().encode(openSpoolJson(input));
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

/** Parses page 3. Throws a TagError if it is not a valid, writable NDEF capability container. */
export function parseCapabilityContainer(page3: Uint8Array): CapabilityContainer {
  if (page3.length < 4) throw new TagError('capability container needs 4 bytes');
  const cc = {
    magic: page3[0] ?? 0,
    version: page3[1] ?? 0,
    dataAreaBytes: (page3[2] ?? 0) * 8,
    access: page3[3] ?? 0,
  };
  if (cc.magic !== 0xe1) {
    throw new TagError(
      `page 3 is not an NDEF capability container (${hex(page3)}); this script never writes the CC - ` +
        'format the tag as NDEF with a phone app first',
    );
  }
  if (cc.version >> 4 !== 1)
    throw new TagError(`unsupported NDEF mapping version 0x${cc.version.toString(16)}`);
  if ((cc.access & 0xf0) !== 0 || (cc.access & 0x0f) !== 0) {
    throw new TagError(`tag is not writable (CC access byte 0x${cc.access.toString(16).padStart(2, '0')})`);
  }
  return cc;
}

/** Dynamic lock page for the NTAG21x sizes the CC declares; undefined for unknown sizes. */
export function dynamicLockPage(dataAreaBytes: number): number | undefined {
  // CC size byte: NTAG213 0x12 (144 bytes), NTAG215 0x3E (496 bytes), NTAG216 0x6D (872 bytes).
  const table: Record<number, number> = { 144: 0x28, 496: 0x82, 872: 0xe2 };
  return table[dataAreaBytes];
}

/** Throws if any static (page 2) or dynamic lock bit is set. */
export function assertNoLockBits(page2: Uint8Array, dynamicLock?: Uint8Array): void {
  if ((page2[2] ?? 0) !== 0 || (page2[3] ?? 0) !== 0) {
    throw new TagError(`static lock bytes are set (${hex(page2.subarray(2, 4))}); refusing to write`);
  }
  if (dynamicLock && ((dynamicLock[0] ?? 0) | (dynamicLock[1] ?? 0) | (dynamicLock[2] ?? 0)) !== 0) {
    throw new TagError(`dynamic lock bytes are set (${hex(dynamicLock.subarray(0, 3))}); refusing to write`);
  }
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

/**
 * Plans the page writes for the content (NDEF TLV + terminator) from page 4 on. `existing` is what the tag
 * holds from page 4 on (at least 16 bytes): control TLVs in front of the NDEF TLV are kept, and pages that
 * hold only those kept bytes are not written. Pads the last page with zeros.
 */
export function pageWrites(content: Uint8Array, dataAreaBytes: number, existing?: Uint8Array): PageWrite[] {
  const prefix = existing ? existing.subarray(0, ndefStartOffset(existing)) : new Uint8Array(0);
  const bytes = new Uint8Array(prefix.length + content.length);
  bytes.set(prefix);
  bytes.set(content, prefix.length);
  if (bytes.length > dataAreaBytes) {
    throw new TagError(`content needs ${bytes.length} bytes, the tag's data area has ${dataAreaBytes}`);
  }
  const lastAllowedPage = FIRST_DATA_PAGE + dataAreaBytes / PAGE_SIZE - 1;
  const writes: PageWrite[] = [];
  for (let offset = 0; offset < bytes.length; offset += PAGE_SIZE) {
    if (offset + PAGE_SIZE <= prefix.length) continue; // page holds only kept control TLV bytes
    const data = new Uint8Array(PAGE_SIZE);
    data.set(bytes.subarray(offset, offset + PAGE_SIZE));
    const page = FIRST_DATA_PAGE + offset / PAGE_SIZE;
    if (page < FIRST_DATA_PAGE || page > lastAllowedPage)
      throw new TagError(`internal error: page ${page} out of range`);
    writes.push({ page, data });
  }
  return writes;
}

/** Finds the NDEF message in the TLV area (bytes from page 4). undefined if there is none or it is cut off. */
export function findNdefMessage(area: Uint8Array): Uint8Array | undefined {
  let i = 0;
  while (i < area.length) {
    const tag = area[i] ?? 0;
    if (tag === 0x00) {
      i += 1;
      continue;
    }
    if (tag === 0xfe) return undefined;
    let len = area[i + 1];
    if (len === undefined) return undefined;
    let start = i + 2;
    if (len === 0xff) {
      len = ((area[i + 2] ?? 0) << 8) | (area[i + 3] ?? 0);
      start = i + 4;
    }
    if (tag === 0x03) return start + len <= area.length ? area.subarray(start, start + len) : undefined;
    i = start + len;
  }
  return undefined;
}

/** How many bytes from page 4 must be read to hold the whole first TLV; small first read is enough. */
export function bytesNeeded(firstBytes: Uint8Array): number {
  let i = 0;
  while (i < firstBytes.length && firstBytes[i] === 0x00) i += 1;
  const tag = firstBytes[i];
  if (tag !== 0x03) return firstBytes.length;
  const len = firstBytes[i + 1] ?? 0;
  if (len === 0xff) return i + 4 + (((firstBytes[i + 2] ?? 0) << 8) | (firstBytes[i + 3] ?? 0)) + 1;
  return i + 2 + len + 1;
}

export interface NdefRecord {
  tnf: number;
  type: string;
  id: Uint8Array;
  payload: Uint8Array;
}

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
    const type = new TextDecoder().decode(message.subarray(j, j + typeLength));
    j += typeLength;
    const id = message.subarray(j, j + idLength);
    j += idLength;
    if (j + payloadLength > message.length) throw new TagError('NDEF record is cut off');
    records.push({ tnf: header & 0x07, type, id, payload: message.subarray(j, j + payloadLength) });
    i = j + payloadLength;
    if ((header & 0x40) !== 0) break; // ME
  }
  return records;
}

/** Reads OpenSpool data from the bytes of page 4 onwards. */
export function parseOpenSpool(area: Uint8Array): OpenSpoolData {
  const message = findNdefMessage(area);
  if (!message) throw new TagError('no complete NDEF message on the tag');
  const record = parseNdefRecords(message).find((r) => r.tnf === 0x02 && r.type === MIME_JSON);
  if (!record) throw new TagError('no application/json record in the NDEF message');
  const data = JSON.parse(new TextDecoder().decode(record.payload)) as Record<string, unknown>;
  if (data.protocol !== 'openspool')
    throw new TagError(`not OpenSpool data (protocol=${String(data.protocol)})`);
  return data as unknown as OpenSpoolData;
}

export function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}
