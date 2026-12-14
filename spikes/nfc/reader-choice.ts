// Which PC/SC reader is the contactless slot? Pure function, shared idea with nfc/py/choice.py.
//
// The ACR1552U-M1 is handled by the acsccid driver (release notes of 1.1.11) as a multi-slot reader whose
// second interface appears as a SAM slot, so PC/SC lists TWO readers for the one device. Default: the one
// reader whose name contains "PICC" or the word "CL" and not "SAM". Anything else is ambiguous: stop and
// show the list instead of guessing. The exact names are to be noted at the hardware (pcsc_scan).

export class ReaderChoiceError extends Error {
  override name = 'ReaderChoiceError';
}

export function formatReaderList(names: string[]): string {
  return names.length === 0 ? '  (no readers)' : names.map((n, i) => `  [${i}] ${n}`).join('\n');
}

export function isContactlessName(name: string): boolean {
  return !/sam/i.test(name) && (/picc/i.test(name) || /\bcl\b/i.test(name));
}

/** Returns the index of the reader to use; `wanted` is an index or (part of) a name. */
export function chooseReader(names: string[], wanted?: string): number {
  if (names.length === 0)
    throw new ReaderChoiceError('no PC/SC reader found. Is the reader plugged in? Try: pcsc_scan');
  const list = `\nreaders:\n${formatReaderList(names)}\nchoose one with --reader <index or name>`;
  if (wanted !== undefined && wanted !== '') {
    if (/^\d+$/.test(wanted)) {
      const index = Number(wanted);
      if (index >= names.length) throw new ReaderChoiceError(`there is no reader [${index}]${list}`);
      return index;
    }
    const lower = wanted.toLowerCase();
    const exact = names.findIndex((n) => n.toLowerCase() === lower);
    if (exact !== -1) return exact;
    const matches = names.map((n, i) => [n, i] as const).filter(([n]) => n.toLowerCase().includes(lower));
    if (matches.length === 1) return matches[0]?.[1] ?? 0;
    throw new ReaderChoiceError(
      matches.length === 0
        ? `no reader matches "${wanted}"${list}`
        : `"${wanted}" matches more than one reader${list}`,
    );
  }
  const candidates = names.map((n, i) => [n, i] as const).filter(([n]) => isContactlessName(n));
  if (candidates.length === 1) return candidates[0]?.[1] ?? 0;
  throw new ReaderChoiceError(
    candidates.length === 0
      ? `no reader name contains "PICC" or "CL" (without "SAM"), so the contactless slot is unclear${list}`
      : `more than one reader looks contactless${list}`,
  );
}
