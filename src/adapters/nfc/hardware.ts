// The boundary between the NFC service and a reader: PC/SC through nfc-pcsc (./pcsc.ts) or the mock
// (./mock.ts). An adapter reports readers and cards; the service decides which reader counts, reads and writes
// the card through `transmit` and keeps the rules. Nothing here knows NDEF or OpenSpool.

/** A card on a reader, connected and ready for APDUs. */
export interface NfcCard {
  /** ATR as the reader reports it; `null` if there is none. */
  readonly atr: Uint8Array | null;
  /**
   * Sends one APDU and resolves with the response including the status word. Rejects when the card or the reader
   * is gone or PC/SC fails.
   */
  transmit(apdu: Uint8Array, maxResponseLength: number): Promise<Uint8Array>;
}

export type NfcHardwareEvent =
  /** PC/SC can be reached (again); readers follow as they are found. */
  | { type: 'available' }
  /** PC/SC cannot be reached or the library is missing; every reader is gone. `retrying` says whether it comes back by itself. */
  | { type: 'unavailable'; reason: 'library_missing' | 'pcsc_unreachable'; retrying: boolean }
  | { type: 'reader_attached'; reader: string }
  | { type: 'reader_detached'; reader: string }
  | { type: 'card_inserted'; reader: string; card: NfcCard }
  | { type: 'card_removed'; reader: string };

export interface NfcHardwareStart {
  onEvent: (event: NfcHardwareEvent) => void;
  /**
   * Whether a reader is watched at all. A reader it refuses (the SAM slot) is never watched: no events, no
   * connection to its card.
   */
  watch: (reader: string) => boolean;
}

export interface NfcHardware {
  /** `pcsc` for the real reader, `mock` for the stand-in. */
  readonly kind: 'pcsc' | 'mock';
  /** Starts watching. Never throws: a missing reader or PC/SC is an event. */
  start(options: NfcHardwareStart): void;
  /** Stops watching and releases PC/SC. */
  stop(): Promise<void>;
}

/**
 * The reader's name for the log and the API: the driver puts the device's serial number in parentheses into it,
 * which is dropped, so that no serial number ends up in a log line or an answer.
 */
export function displayReaderName(name: string): string {
  return name
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
