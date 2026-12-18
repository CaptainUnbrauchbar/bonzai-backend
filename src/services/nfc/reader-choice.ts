// Which PC/SC reader is the contactless one? Pure functions; the idea comes from the spike
// (`spikes/nfc/reader-choice.ts`, step 0.4).
//
// The ACR1552U-M1 appears as TWO readers under pcscd, the contactless slot and a SAM slot, for example
// `ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] (<serial>) 00 00` and `… SAM] (<serial>) 01 00`. After
// unplugging and replugging, the numbers at the end swapped (spike C on Debian 13), and the order in which PC/SC
// lists the readers is no help either. So a reader is chosen by its name – it contains `NFC_READER_MATCH`,
// "PICC" by default – never by an index or a number, and a SAM slot is never watched (scope section 4 item 8).

export const DEFAULT_READER_MATCH = 'PICC';

/** Whether the bridge watches this reader: its name contains the match (any case) and it is no SAM slot. */
export function isCandidateReader(name: string, match: string): boolean {
  if (/\bSAM\b/i.test(name)) return false;
  return name.toLowerCase().includes(match.trim().toLowerCase());
}

/** The reader to use among the watched ones: exactly one, otherwise none. */
export type ReaderChoice =
  | { status: 'connected'; name: string }
  | { status: 'absent'; name: null }
  | { status: 'ambiguous'; name: null };

export function chooseReader(watched: readonly string[]): ReaderChoice {
  const unique = [...new Set(watched)];
  if (unique.length === 0) return { status: 'absent', name: null };
  if (unique.length > 1) return { status: 'ambiguous', name: null };
  return { status: 'connected', name: unique[0] as string };
}
