"""PC/SC access to the ACR1552U with pyscard (Debian: python3-pyscard). Kept apart from ndef.py so the
pure code can be tested without pyscard.

Commands, from the ACS "ACR1552U Series Reference Manual" V1.09
(https://www.acs.com.hk/en/download-manual/13474/REF-ACR1552U-Series-1.09.pdf):
- 5.3.3.1 Get Data:            FF CA 00 00 00          -> UID + 90 00
- 5.3.3.4 Read Binary Blocks:  FF B0 00 <page> <Le>    -> data + 90 00 (MIFARE Ultralight: page 0..47 is
                                                          the documented range; NTAG is not named)
- 5.3.3.5 Update Binary Blocks: FF D6 00 <page> 04 <4 bytes>  (Ultralight page size 4)
- 5.3.4.1 Pass Through (ISO 14443-3): FF 00 00 00 <Lc> <native command>, ACR1552U-M firmware >= 1.05.00.
  Used with --passthrough for the NTAG commands of the NXP data sheet: GET_VERSION 60h, READ 30h <page>
  (returns 16 bytes = 4 pages), WRITE A2h <page> <4 bytes>.
Status words: 90 00 = success; 6X XX = failure (6A 81 = not supported, 63 00 = operation failed).
"""

from smartcard.CardRequest import CardRequest
from smartcard.CardType import AnyCardType
from smartcard.System import readers as list_readers

from choice import choose_reader
from ndef import TagError, hexs


def all_readers():
    try:
        return list_readers()
    except Exception as err:  # pyscard raises different classes per version
        raise TagError(
            "cannot talk to pcscd (%s). Is pcscd running (systemctl status pcscd.socket)? "
            "Over SSH you need to be in the group pcsc-access - see the README." % err
        )


def pick_reader(wanted=None):
    """The contactless slot (see choice.py), or the reader given by --reader (index or part of the name)."""
    found = all_readers()
    return found[choose_reader([str(r) for r in found], wanted)]


def wait_for_tag(reader, timeout_s):
    """Connects to the next tag on the reader; raises TagError after the timeout."""
    request = CardRequest(timeout=timeout_s, cardType=AnyCardType(), readers=[reader])
    try:
        request.waitforcard()
    except Exception as err:
        raise TagError("no tag within %s s on %s (%s)" % (timeout_s, reader, type(err).__name__))
    # Open a connection of our own: the one in the returned card service stops working once the request is
    # gone (pyscard 2.3.2 on Windows: connect() succeeds, the next getATR() raises "Card not connected").
    conn = reader.createConnection()
    conn.connect()
    return conn


def transmit(conn, apdu, what):
    data, sw1, sw2 = conn.transmit(list(apdu))
    if (sw1, sw2) != (0x90, 0x00):
        raise TagError("%s failed: SW=%02X %02X (APDU %s)" % (what, sw1, sw2, hexs(apdu)))
    return bytes(data)


def get_uid(conn):
    return transmit(conn, [0xFF, 0xCA, 0x00, 0x00, 0x00], "Get Data (UID)")


def get_version(conn):
    """NTAG GET_VERSION through pass-through; NTAG215 answers 00 04 04 02 01 00 11 03."""
    return transmit(conn, [0xFF, 0x00, 0x00, 0x00, 0x01, 0x60], "GET_VERSION (pass-through)")


def read4(conn, page, passthrough=False):
    """16 bytes = 4 pages from `page` on."""
    if passthrough:
        data = transmit(conn, [0xFF, 0x00, 0x00, 0x00, 0x02, 0x30, page], "READ page %d (pass-through)" % page)
    else:
        data = transmit(conn, [0xFF, 0xB0, 0x00, page, 0x10], "Read Binary page %d" % page)
    if len(data) < 16:
        raise TagError("read of page %d returned %d bytes, expected 16" % (page, len(data)))
    return data[:16]


def write_page(conn, page, data4, passthrough=False):
    if page < 4:
        raise TagError("refusing to write page %d (pages 0-3 hold UID, lock bytes and CC)" % page)
    if len(data4) != 4:
        raise TagError("a page is 4 bytes")
    if passthrough:
        # The tag answers a WRITE with a 4-bit ACK (0Ah); how the reader passes it on is to be seen.
        transmit(conn, [0xFF, 0x00, 0x00, 0x00, 0x06, 0xA2, page] + list(data4), "WRITE page %d (pass-through)" % page)
    else:
        transmit(conn, [0xFF, 0xD6, 0x00, page, 0x04] + list(data4), "Update Binary page %d" % page)


def card_name_from_atr(atr):
    """PC/SC part 3 ATR: bytes 13-14 name the card for storage cards (00 03 = MIFARE Ultralight family)."""
    atr = list(atr)
    if len(atr) >= 15 and atr[4:12] == [0x80, 0x4F, 0x0C, 0xA0, 0x00, 0x00, 0x03, 0x06]:
        names = {(0x00, 0x03): "MIFARE Ultralight family (NTAG reports this)", (0x00, 0x3A): "MIFARE Ultralight C",
                 (0x00, 0x3D): "MIFARE Ultralight EV1", (0x00, 0x01): "MIFARE Classic 1K"}
        return names.get((atr[13], atr[14]), "storage card %02X %02X" % (atr[13], atr[14]))
    return "not a PC/SC storage-card ATR"
