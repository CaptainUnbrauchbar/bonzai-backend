// The part of the nfc-pcsc 0.8 API this spike uses, written from its README and src/Reader.js / src/NFC.js
// (MIT, https://github.com/pokusew/nfc-pcsc). nfc-pcsc ships no TypeScript types; these let `tsc -p spikes`
// check the spike without the native package being installed.

import type { EventEmitter } from 'node:events';

export interface Card {
  /** TAG_ISO_14443_3 for NTAG/Ultralight (chosen from the ATR). */
  type?: string;
  standard?: string;
  atr?: Buffer;
  /** Hex string from FF CA 00 00 00, set when autoProcessing is on (the default). */
  uid?: string;
}

export interface PcscReader {
  name: string;
}

export interface NfcReader extends EventEmitter {
  /** The underlying @pokusew/pcsclite reader. */
  reader: PcscReader;
  autoProcessing: boolean;
  /** FF B0 00 <block> <length> in packets of `packetSize`; resolves with the data without the status word. */
  read(
    blockNumber: number,
    length: number,
    blockSize?: number,
    packetSize?: number,
    readClass?: number,
  ): Promise<Buffer>;
  /** FF D6 00 <block> <blockSize> <data>, one APDU per block (in parallel for longer data). */
  write(blockNumber: number, data: Buffer, blockSize?: number): Promise<unknown>;
  /** Raw APDU; resolves with the response including the status word. */
  transmit(data: Buffer, responseMaxLength: number): Promise<Buffer>;
  close(): void;
  on(event: 'card', listener: (card: Card) => void): this;
  on(event: 'card.off', listener: (card: Card) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'end', listener: () => void): this;
}

export interface Nfc extends EventEmitter {
  on(event: 'reader', listener: (reader: NfcReader) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  close(): void;
}

export interface NfcPcscModule {
  NFC: new (logger?: unknown) => Nfc;
}
