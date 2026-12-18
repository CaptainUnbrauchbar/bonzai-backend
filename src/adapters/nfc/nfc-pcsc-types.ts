// The part of the nfc-pcsc 0.8 API the bridge uses, written from its src/NFC.js and src/Reader.js (MIT,
// https://github.com/pokusew/nfc-pcsc), as in the spike (`spikes/nfc/node/nfc-pcsc-types.ts`). nfc-pcsc ships no
// TypeScript types, and it is an optional dependency with a native part: these types let the bridge compile and
// its tests run without it.

import type { EventEmitter } from 'node:events';

export interface PcscCard {
  /** ATR as PC/SC reports it. */
  atr?: Buffer;
  /** TAG_ISO_14443_3 or TAG_ISO_14443_4, guessed by nfc-pcsc from the ATR. */
  standard?: string;
}

export interface PcscReader extends EventEmitter {
  /** The underlying @pokusew/pcsclite reader, which carries the name PC/SC gives it. */
  reader: { name: string };
  /** `false`: nfc-pcsc only connects and reports the card; the bridge reads the UID itself. */
  autoProcessing: boolean;
  /** The card nfc-pcsc saw placed (`{ atr }`), set before it connects; `null` once it is taken off. */
  card: PcscCard | null;
  /**
   * Connects to the card; nfc-pcsc calls it itself when a card is placed and emits `card` only once it resolves.
   * It rejects with a `ConnectError` whose `previous` is pcsclite's error.
   */
  connect(mode?: string): Promise<unknown>;
  /** Raw APDU; resolves with the response including the status word. Throws without a card. */
  transmit(data: Buffer, responseMaxLength: number): Promise<Buffer>;
  /** Stops watching this reader. */
  close(): void;
  on(event: 'card', listener: (card: PcscCard) => void): this;
  on(event: 'card.off', listener: (card: PcscCard) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'end', listener: () => void): this;
}

export interface PcscContext extends EventEmitter {
  on(event: 'reader', listener: (reader: PcscReader) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  close(): void;
}

export interface NfcPcscModule {
  NFC: new (logger?: unknown) => PcscContext;
}
