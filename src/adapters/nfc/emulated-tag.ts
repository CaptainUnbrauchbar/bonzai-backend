// Tags in memory for the mock reader and the tests: an NTAG213/215/216 and a MIFARE Classic, answering the PC/SC
// storage-card commands the bridge sends (`FF CA` UID, `FF B0` read, `FF D6` write) as the ACR1552U does. Every
// command is recorded, so a test can tell which pages were read or written.
//
// Memory of an NTAG21x after the NXP data sheet (section 8.5): pages 0–2 UID, BCC, internal byte and the static
// lock bytes; page 3 the capability container; then the user memory; then the dynamic lock bytes and the
// configuration pages. A factory-new tag carries `E1 10 <size> 00` in the CC and an empty NDEF TLV `03 00 FE`.

import { randomBytes } from 'node:crypto';
import type { NfcCard } from './hardware.ts';

const NTAG = {
  ntag213: { pages: 45, ccSize: 0x12, dynamicLock: 0x28 },
  ntag215: { pages: 135, ccSize: 0x3e, dynamicLock: 0x82 },
  ntag216: { pages: 231, ccSize: 0x6d, dynamicLock: 0xe2 },
} as const;
export type NtagModel = keyof typeof NTAG;

/** ATR of a PC/SC storage card with the given card name (PC/SC Part 3); TCK is the XOR of bytes 1 to 18. */
function storageAtr(cardName: number): Uint8Array {
  const atr = [0x3b, 0x8f, 0x80, 0x01, 0x80, 0x4f, 0x0c, 0xa0, 0x00, 0x00, 0x03, 0x06, 0x03];
  atr.push((cardName >> 8) & 0xff, cardName & 0xff, 0x00, 0x00, 0x00, 0x00);
  atr.push(atr.slice(1).reduce((x, b) => x ^ b, 0));
  return Uint8Array.from(atr);
}

/** The ATR an NTAG gives on the ACR1552U (spike C): `3B 8F 80 01 80 4F 0C A0 00 00 03 06 03 00 03 00 00 00 00 68`. */
export const NTAG_ATR = storageAtr(0x0003);
export const MIFARE_CLASSIC_1K_ATR = storageAtr(0x0001);

export type EmulatedCommand =
  { kind: 'uid' } | { kind: 'read'; page: number } | { kind: 'write'; page: number };

export interface EmulatedTag {
  readonly uid: Uint8Array;
  readonly atr: Uint8Array;
  /** Answers one APDU; throws when the tag is "gone" (`remove()`), as a real transmit rejects then. */
  transmit(apdu: Uint8Array): Uint8Array;
  /** Every command answered so far. */
  readonly commands: EmulatedCommand[];
  /** The whole memory (NTAG only), for tests. */
  memory(): Uint8Array;
  /** From now on every command fails, as with a tag taken off mid-way. */
  remove(): void;
}

export type NtagOptions = {
  model?: NtagModel;
  /** 7 bytes; random with the NXP prefix 04 unless given. */
  uid?: Uint8Array;
  /** Bytes from page 4 on; default the empty NDEF TLV of a new tag. */
  content?: Uint8Array;
  /** No capability container: a tag never formatted for NDEF. */
  unformatted?: boolean;
  /** Static lock bytes set. */
  locked?: boolean;
  /** Dynamic lock bytes set. */
  dynamicallyLocked?: boolean;
  /** CC access byte 0x0F. */
  readOnly?: boolean;
  /** CC size byte instead of the model's: a CC that does not match the chip. */
  ccSize?: number;
  /** Writes answer 90 00 but change nothing (for the read-back check). */
  ignoreWrites?: boolean;
  /** Writes to this page answer 63 00. */
  failWriteAt?: number;
  /** Called before every command; may throw to fail it. */
  beforeCommand?: (command: EmulatedCommand) => void;
};

const SW_OK = [0x90, 0x00];
const SW_FAILED = [0x63, 0x00];
const SW_WRONG_PARAMETERS = [0x6a, 0x82];
const SW_SECURITY = [0x69, 0x82];
const SW_NOT_SUPPORTED = [0x6a, 0x81];

class TagGone extends Error {
  override name = 'TagGone';
}

export function randomUid(length: 4 | 7 | 10 = 7): Uint8Array {
  const uid = Uint8Array.from(randomBytes(length));
  if (length === 7) uid[0] = 0x04; // NXP
  return uid;
}

export function emulatedNtag(options: NtagOptions = {}): EmulatedTag {
  const model = NTAG[options.model ?? 'ntag215'];
  const uid = options.uid ?? randomUid(7);
  if (uid.length !== 7) throw new Error('an NTAG has a UID of 7 bytes');
  const memory = new Uint8Array(model.pages * 4);
  memory.set(uid.subarray(0, 3), 0);
  memory[3] = 0x88 ^ (uid[0] ?? 0) ^ (uid[1] ?? 0) ^ (uid[2] ?? 0);
  memory.set(uid.subarray(3, 7), 4);
  memory[8] = (uid[3] ?? 0) ^ (uid[4] ?? 0) ^ (uid[5] ?? 0) ^ (uid[6] ?? 0);
  memory[9] = 0x48;
  if (options.locked) memory.set([0xff, 0xff], 10);
  if (!options.unformatted)
    memory.set([0xe1, 0x10, options.ccSize ?? model.ccSize, options.readOnly ? 0x0f : 0x00], 12);
  const content = options.content ?? Uint8Array.from([0x03, 0x00, 0xfe]);
  if (content.length > (model.dynamicLock - 4) * 4)
    throw new RangeError('the content does not fit on the tag');
  memory.set(content, 16);
  memory.set(
    options.dynamicallyLocked ? [0xff, 0x0f, 0x00, 0xbd] : [0x00, 0x00, 0x00, 0xbd],
    model.dynamicLock * 4,
  );
  const lastUserPage = model.dynamicLock - 1;
  const commands: EmulatedCommand[] = [];
  let gone = false;

  return {
    uid,
    atr: NTAG_ATR,
    commands,
    memory: () => Uint8Array.from(memory),
    remove: () => {
      gone = true;
    },
    transmit(apdu) {
      if (gone) throw new TagGone('the tag is gone');
      const [cla, ins, , p2, lc] = apdu;
      if (cla !== 0xff) return Uint8Array.from(SW_NOT_SUPPORTED);
      if (ins === 0xca) {
        const command: EmulatedCommand = { kind: 'uid' };
        options.beforeCommand?.(command);
        commands.push(command);
        return Uint8Array.from([...uid, ...SW_OK]);
      }
      const page = p2 ?? 0;
      if (ins === 0xb0) {
        const command: EmulatedCommand = { kind: 'read', page };
        options.beforeCommand?.(command);
        commands.push(command);
        if (page >= model.pages) return Uint8Array.from(SW_WRONG_PARAMETERS);
        // READ wraps around at the end of the memory (data sheet, READ command).
        const out = new Uint8Array(16);
        for (let i = 0; i < 16; i++) out[i] = memory[(page * 4 + i) % memory.length] ?? 0;
        return Uint8Array.from([...out, ...SW_OK]);
      }
      if (ins === 0xd6) {
        const command: EmulatedCommand = { kind: 'write', page };
        options.beforeCommand?.(command);
        commands.push(command);
        const data = apdu.subarray(5, 9);
        if (lc !== 4 || data.length !== 4) return Uint8Array.from(SW_WRONG_PARAMETERS);
        // The tag itself refuses pages 0 and 1 and anything a set lock bit protects; this emulation keeps it
        // simple: user pages only, and none once locked or read-only.
        const writable =
          page >= 4 &&
          page <= lastUserPage &&
          !options.locked &&
          !options.dynamicallyLocked &&
          !options.readOnly &&
          !options.unformatted;
        if (!writable || page === options.failWriteAt) return Uint8Array.from(SW_FAILED);
        if (!options.ignoreWrites) memory.set(data, page * 4);
        return Uint8Array.from(SW_OK);
      }
      return Uint8Array.from(SW_NOT_SUPPORTED);
    },
  };
}

/** A MIFARE Classic 1K: the reader gives its UID; every read or write without authentication is refused. */
export function emulatedMifareClassic(options: { uid?: Uint8Array } = {}): EmulatedTag {
  const uid = options.uid ?? randomUid(4);
  const commands: EmulatedCommand[] = [];
  let gone = false;
  return {
    uid,
    atr: MIFARE_CLASSIC_1K_ATR,
    commands,
    memory: () => new Uint8Array(0),
    remove: () => {
      gone = true;
    },
    transmit(apdu) {
      if (gone) throw new TagGone('the tag is gone');
      if (apdu[0] === 0xff && apdu[1] === 0xca) {
        commands.push({ kind: 'uid' });
        return Uint8Array.from([...uid, ...SW_OK]);
      }
      if (apdu[1] === 0xb0) commands.push({ kind: 'read', page: apdu[3] ?? 0 });
      if (apdu[1] === 0xd6) commands.push({ kind: 'write', page: apdu[3] ?? 0 });
      return Uint8Array.from(SW_SECURITY);
    },
  };
}

/** The tag as a card on a reader: transmit is asynchronous, as with PC/SC, and rejects once the tag is gone. */
export function cardOf(tag: EmulatedTag): NfcCard {
  return {
    atr: tag.atr,
    transmit: async (apdu) => {
      await Promise.resolve();
      return tag.transmit(apdu);
    },
  };
}

/** An NDEF TLV with one URI record (`https://example.com`), for a tag with other content. */
export function uriTagBytes(): Uint8Array {
  const uri = new TextEncoder().encode('example.com');
  const record = [0xd1, 0x01, uri.length + 1, 0x55, 0x04, ...uri];
  return Uint8Array.from([0x03, record.length, ...record, 0xfe]);
}

/** An NDEF TLV that claims 2000 bytes, more than any NTAG holds: a damaged tag. */
export function damagedTagBytes(): Uint8Array {
  return Uint8Array.from([0x03, 0xff, 0x07, 0xd0, 0xd2, 0x10, 0x7e, 0x61, 0x70, 0x70]);
}
