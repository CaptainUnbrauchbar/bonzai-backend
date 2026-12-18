// Talking to a card on the reader: the PC/SC storage-card commands of the ACR1552U (reference manual V1.09,
// sections 5.3.3: GET DATA `FF CA`, READ BINARY `FF B0`, UPDATE BINARY `FF D6`), the ATR of a storage card
// (PC/SC Part 3, the reader manual 5.3.8) and what an NTAG21x holds. No state; the service decides when to call.
//
// Foreign chips: only the UID is read (`FF CA`, answered by the reader itself). A MIFARE Classic – the chip of an
// original Bambu spool – is never authenticated against, never read beyond that and never written; neither is any
// card whose ATR does not say MIFARE Ultralight family (which NTAG reports as).
//
// Writing: only NTAG213/215/216 (by the data area the capability container declares, confirmed by reading the
// dynamic lock page that size implies), pages from 4 up to the end of that data area, one page per APDU and
// one after the other, then a read back. Never a lock byte, the CC or a configuration page (./ndef.ts plans the
// pages; `writePage` checks the range once more). Tags are never locked.

import type { NfcCard } from '../../adapters/nfc/hardware.ts';
import type { NfcChip, NfcRefusal, NfcTag, OpenSpoolData, OpenSpoolRecord } from '../../shared/nfc.ts';
import {
  FIRST_DATA_PAGE,
  MIN_OPENSPOOL_BYTES,
  PAGE_SIZE,
  TagError,
  bytesNeeded,
  dynamicLockPage,
  hasLockBits,
  hex,
  ntagModel,
  openSpoolTagBytes,
  pageWrites,
  parseCapabilityContainer,
  plannedArea,
  readCapabilityContainer,
  readTagContent,
} from './ndef.ts';

/** A command failed: the card did not answer, answered with an error, or is gone. */
export class TagIoError extends Error {
  override name = 'TagIoError';
}

/** Bytes one READ BINARY returns: four pages. */
const READ_BYTES = 16;
const OK = 0x9000;

/** What the ATR says about the chip, before anything is read from it. */
export type AtrKind =
  | 'ultralight'
  | 'mifare_classic_1k'
  | 'mifare_classic_4k'
  | 'mifare_mini'
  | 'storage_other'
  | 'iso14443_4'
  | 'unknown';

// PC/SC Part 3 storage-card ATR: 3B 8F 80 01 80 4F 0C A0 00 00 03 06 SS NN NN 00 00 00 00 TCK – RID A0 00 00 03 06,
// SS the standard, NN NN the card name (00 01 MIFARE Classic 1K, 00 02 Classic 4K, 00 03 MIFARE Ultralight – NTAG
// reports as this –, 00 26 MIFARE Mini, 00 3A MIFARE Ultralight C).
const STORAGE_PREFIX = [0x3b, 0x8f, 0x80, 0x01, 0x80, 0x4f, 0x0c, 0xa0, 0x00, 0x00, 0x03, 0x06];

export function atrKind(atr: Uint8Array | null): AtrKind {
  if (!atr || atr.length === 0) return 'unknown';
  const storage = atr.length >= 15 && STORAGE_PREFIX.every((byte, i) => atr[i] === byte);
  if (!storage) return atr[0] === 0x3b || atr[0] === 0x3f ? 'iso14443_4' : 'unknown';
  const name = ((atr[13] ?? 0) << 8) | (atr[14] ?? 0);
  switch (name) {
    case 0x0003:
    case 0x003a:
      return 'ultralight';
    case 0x0001:
      return 'mifare_classic_1k';
    case 0x0002:
      return 'mifare_classic_4k';
    case 0x0026:
      return 'mifare_mini';
    default:
      return 'storage_other';
  }
}

async function command(card: NfcCard, apdu: number[], maxResponse: number): Promise<Uint8Array> {
  let response: Uint8Array;
  try {
    response = await card.transmit(Uint8Array.from(apdu), maxResponse);
  } catch (err) {
    throw new TagIoError('the card did not answer', { cause: err });
  }
  if (response.length < 2) throw new TagIoError(`short answer (${response.length} bytes)`);
  const status = ((response[response.length - 2] ?? 0) << 8) | (response[response.length - 1] ?? 0);
  if (status !== OK) throw new TagIoError(`status word ${status.toString(16).padStart(4, '0')}`);
  return response.subarray(0, response.length - 2);
}

/** The UID as the reader reports it, uppercase hex. */
export async function readUid(card: NfcCard): Promise<string> {
  const uid = await command(card, [0xff, 0xca, 0x00, 0x00, 0x00], 12);
  if (![4, 7, 10].includes(uid.length)) throw new TagIoError(`a UID of ${uid.length} bytes`);
  return hex(uid);
}

/** Four pages from `page` on. */
export async function readPages(card: NfcCard, page: number): Promise<Uint8Array> {
  const data = await command(card, [0xff, 0xb0, 0x00, page & 0xff, READ_BYTES], READ_BYTES + 2);
  if (data.length < READ_BYTES) throw new TagIoError(`read of page ${page} returned ${data.length} bytes`);
  return Uint8Array.from(data.subarray(0, READ_BYTES));
}

/** Writes one page, refusing anything outside the data area – a second guard behind `pageWrites`. */
export async function writePage(card: NfcCard, page: number, data: Uint8Array, dataAreaBytes: number) {
  const last = FIRST_DATA_PAGE + dataAreaBytes / PAGE_SIZE - 1;
  if (!Number.isInteger(page) || page < FIRST_DATA_PAGE || page > last || data.length !== PAGE_SIZE) {
    throw new Error(`refusing to write page ${page}`);
  }
  await command(card, [0xff, 0xd6, 0x00, page, PAGE_SIZE, ...data], 2);
}

/** The first `length` bytes from page 4 on. */
async function readFromPage4(card: NfcCard, length: number): Promise<Uint8Array> {
  const area = new Uint8Array(Math.ceil(length / READ_BYTES) * READ_BYTES);
  for (let offset = 0; offset < length; offset += READ_BYTES) {
    area.set(await readPages(card, FIRST_DATA_PAGE + offset / PAGE_SIZE), offset);
  }
  return area.subarray(0, length);
}

/** The data area from page 4 on, as far as the first NDEF TLV needs. */
export async function readArea(card: NfcCard, dataAreaBytes: number): Promise<Uint8Array> {
  const first = await readPages(card, FIRST_DATA_PAGE);
  const needed = Math.min(Math.max(bytesNeeded(first), READ_BYTES), dataAreaBytes);
  if (needed <= READ_BYTES) return first.subarray(0, Math.min(READ_BYTES, dataAreaBytes));
  const area = new Uint8Array(Math.ceil(needed / READ_BYTES) * READ_BYTES);
  area.set(first);
  for (let offset = READ_BYTES; offset < needed; offset += READ_BYTES) {
    area.set(await readPages(card, FIRST_DATA_PAGE + offset / PAGE_SIZE), offset);
  }
  return area.subarray(0, needed);
}

function chipFrom(kind: AtrKind, dataAreaBytes: number | null): NfcChip {
  if (kind !== 'ultralight') return kind;
  return (dataAreaBytes !== null ? ntagModel(dataAreaBytes) : null) ?? 'ntag_or_ultralight';
}

type TagBase = Pick<NfcTag, 'uid' | 'atr' | 'placed_at'>;

function unreadable(base: TagBase, chip: NfcChip, dataAreaBytes: number | null = null): NfcTag {
  return {
    ...base,
    kind: 'unreadable',
    chip,
    data_area_bytes: dataAreaBytes,
    writable: false,
    refusal: 'unreadable',
    openspool: null,
  };
}

/**
 * Reads what the bridge needs to know about the card: UID, chip, whether it would be written, and its OpenSpool
 * data. Never throws: what cannot be read is `unreadable`. A foreign chip is not read beyond its UID.
 */
export async function inspectTag(card: NfcCard, placedAt: string): Promise<NfcTag> {
  const kind = atrKind(card.atr);
  let uid: string | null = null;
  try {
    uid = await readUid(card);
  } catch {
    // Stays null: the tag is unreadable, whatever chip it is – placing it again may help.
  }
  const base: TagBase = {
    uid,
    atr: card.atr && card.atr.length > 0 ? hex(card.atr) : null,
    placed_at: placedAt,
  };
  if (uid === null) return unreadable(base, kind === 'ultralight' ? 'ntag_or_ultralight' : kind);
  if (kind !== 'ultralight') {
    return {
      ...base,
      kind: 'foreign',
      chip: kind,
      data_area_bytes: null,
      writable: false,
      refusal: 'foreign',
      openspool: null,
    };
  }

  let head: Uint8Array;
  try {
    head = await readPages(card, 0);
  } catch {
    return unreadable(base, 'ntag_or_ultralight');
  }
  const cc = readCapabilityContainer(head.subarray(12, 16));
  if (!cc || cc.version >> 4 !== 1) {
    return {
      ...base,
      kind: 'empty',
      chip: 'ntag_or_ultralight',
      data_area_bytes: null,
      writable: false,
      refusal: 'not_formatted',
      openspool: null,
    };
  }
  const dataAreaBytes = cc.dataAreaBytes;
  const chip = chipFrom(kind, dataAreaBytes);
  let dynamicLock: Uint8Array | undefined;
  const lockPage = dynamicLockPage(dataAreaBytes);
  let content;
  try {
    if (lockPage !== undefined) dynamicLock = (await readPages(card, lockPage)).subarray(0, 4);
    content = readTagContent(await readArea(card, dataAreaBytes));
  } catch {
    return unreadable(base, chip, dataAreaBytes);
  }
  const refusal: NfcRefusal | null = hasLockBits(head.subarray(8, 12), dynamicLock)
    ? 'locked'
    : cc.access !== 0
      ? 'read_only'
      : lockPage === undefined
        ? 'unsupported'
        : dataAreaBytes < MIN_OPENSPOOL_BYTES
          ? 'too_small'
          : null;
  return {
    ...base,
    kind: content.kind,
    chip,
    data_area_bytes: dataAreaBytes,
    writable: refusal === null,
    refusal,
    openspool: content.kind === 'openspool' ? content.data : null,
  };
}

/** The written bytes did not read back as written. */
export class VerifyError extends Error {
  override name = 'VerifyError';
}

/**
 * Writes the OpenSpool record onto an NTAG and reads it back. Checks again what `inspectTag` found – chip, CC,
 * lock bits, size – right before writing; throws a TagError with the reason when the tag must not be written,
 * a TagIoError when a command fails, a VerifyError when the read back differs.
 */
export async function writeOpenSpool(card: NfcCard, record: OpenSpoolRecord): Promise<OpenSpoolData> {
  if (atrKind(card.atr) !== 'ultralight') throw new TagError('foreign', 'not an NTAG');
  const content = openSpoolTagBytes(record);
  const head = await readPages(card, 0);
  const cc = parseCapabilityContainer(head.subarray(12, 16));
  const lockPage = dynamicLockPage(cc.dataAreaBytes);
  // Only the data areas of NTAG213/215/216: reading their dynamic lock page also shows that the chip is at least
  // that large. With another size the CC alone would say where the data area ends, and a CC that claims more than
  // the chip has would send the writes onto its lock and configuration pages.
  if (lockPage === undefined) {
    throw new TagError('unsupported', `a data area of ${cc.dataAreaBytes} bytes is no NTAG21x layout`);
  }
  const dynamicLock = (await readPages(card, lockPage)).subarray(0, 4);
  if (hasLockBits(head.subarray(8, 12), dynamicLock)) throw new TagError('locked', 'lock bits are set');
  const existing = await readPages(card, FIRST_DATA_PAGE);
  const writes = pageWrites(content, cc.dataAreaBytes, existing);
  for (const write of writes) await writePage(card, write.page, write.data, cc.dataAreaBytes);

  const expected = plannedArea(content, existing);
  const actual = await readFromPage4(card, expected.length);
  if (hex(actual) !== hex(expected)) throw new VerifyError('the tag does not read back what was written');
  const read = readTagContent(actual);
  if (read.kind !== 'openspool') throw new VerifyError('the written record does not parse');
  return read.data;
}
