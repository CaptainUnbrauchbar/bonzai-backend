"""Which PC/SC reader is the contactless slot? Pure code, same rules as spikes/nfc/reader-choice.ts.

The ACR1552U-M1 is handled by the acsccid driver (release notes of 1.1.11) as a multi-slot reader whose
second interface appears as a SAM slot, so PC/SC lists TWO readers for the one device. Default: the one
reader whose name contains "PICC" or the word "CL" and not "SAM". Anything else is ambiguous: stop and
show the list instead of guessing. The exact names are to be noted at the hardware (pcsc_scan).
"""

import re

from ndef import TagError


def format_reader_list(names):
    if not names:
        return "  (no readers)"
    return "\n".join("  [%d] %s" % (i, n) for i, n in enumerate(names))


def is_contactless_name(name):
    return not re.search(r"sam", name, re.I) and bool(re.search(r"picc", name, re.I) or re.search(r"\bcl\b", name, re.I))


def choose_reader(names, wanted=None):
    """Index of the reader to use; `wanted` is an index or (part of) a name. Raises TagError with the list."""
    if not names:
        raise TagError("no PC/SC reader found. Is the reader plugged in? Try: pcsc_scan")
    listing = "\nreaders:\n%s\nchoose one with --reader <index or name>" % format_reader_list(names)
    if wanted:
        if wanted.isdigit():
            index = int(wanted)
            if index >= len(names):
                raise TagError("there is no reader [%d]%s" % (index, listing))
            return index
        lower = wanted.lower()
        for i, n in enumerate(names):
            if n.lower() == lower:
                return i
        matches = [i for i, n in enumerate(names) if lower in n.lower()]
        if len(matches) == 1:
            return matches[0]
        if not matches:
            raise TagError('no reader matches "%s"%s' % (wanted, listing))
        raise TagError('"%s" matches more than one reader%s' % (wanted, listing))
    candidates = [i for i, n in enumerate(names) if is_contactless_name(n)]
    if len(candidates) == 1:
        return candidates[0]
    if not candidates:
        raise TagError('no reader name contains "PICC" or "CL" (without "SAM"), so the contactless slot is unclear%s' % listing)
    raise TagError("more than one reader looks contactless%s" % listing)
