"""OpenSpool tag content for NTAG215/216 - pure code, no reader access.

The same logic as spikes/nfc/ndef.ts; both are tested against spikes/nfc/test-vector.json.

Sources:
- OpenSpool format: https://github.com/spuder/OpenSpool/blob/main/docs/rfid.md ("Protocol"): one NDEF
  record of type application/json with protocol, version, type, color_hex, brand, min_temp, max_temp.
- NXP NTAG213/215/216 data sheet rev. 3.2, section 8.5 "Memory organization": NTAG215 user memory pages
  4..129 (0x04..0x81), capability container in page 3 (E1 10 3E 00 = 496 bytes data area at delivery,
  table 6), static lock bytes in page 2 bytes 2-3, dynamic lock bytes in page 130 (0x82) bytes 0-2.
- NFC Forum Type 2 Tag TLVs: 0x03 NDEF message, 0xFE terminator, 0x00 NULL, 0x01 lock control,
  0x02 memory control; length 1 byte, or 0xFF + 2 bytes big endian.

Safety: only pages from 4 up to the end of the data area declared by the capability container are
ever written. Lock bytes, the capability container and the configuration pages are never written.
"""

import json
import re

FIRST_DATA_PAGE = 4
PAGE_SIZE = 4
MIME_JSON = "application/json"


class TagError(Exception):
    """A problem with the tag or its content, meant to be shown to the person at the reader."""


def hexs(data):
    return " ".join("%02X" % b for b in data)


def openspool_json(type_, color_hex, brand, min_temp, max_temp):
    """The OpenSpool JSON, compact, keys in the order of the specification, values as strings."""
    color = color_hex.lstrip("#").upper()
    if not re.fullmatch(r"[0-9A-F]{6}", color):
        raise TagError('colour must be 6 hex digits (RRGGBB), got "%s"' % color_hex)
    if not re.fullmatch(r"[A-Za-z0-9+\- ]{1,20}", type_):
        raise TagError('type looks wrong: "%s"' % type_)
    if not re.fullmatch(r"[\x20-\x7e]{1,40}", brand):
        raise TagError("brand must be 1-40 printable ASCII characters")
    for t in (min_temp, max_temp):
        if not isinstance(t, int) or t < 0 or t > 500:
            raise TagError("temperatures must be whole numbers 0..500, got %r" % (t,))
    if min_temp > max_temp:
        raise TagError("min temperature must not exceed max temperature")
    data = {
        "protocol": "openspool",
        "version": "1.0",
        "type": type_,
        "color_hex": color,
        "brand": brand,
        "min_temp": str(min_temp),
        "max_temp": str(max_temp),
    }
    return json.dumps(data, separators=(",", ":"))


def mime_record(mime_type, payload):
    """One NDEF record with MB and ME set, TNF 0x02 (MIME media type)."""
    type_bytes = mime_type.encode("ascii")
    short = len(payload) < 256
    header = 0x80 | 0x40 | (0x10 if short else 0) | 0x02
    if short:
        length = bytes([len(payload)])
    else:
        length = len(payload).to_bytes(4, "big")
    return bytes([header, len(type_bytes)]) + length + type_bytes + bytes(payload)


def ndef_tlv(message):
    """NDEF TLV around the message, then the terminator TLV."""
    if len(message) > 0xFFFE:
        raise TagError("NDEF message too long")
    if len(message) < 0xFF:
        length = bytes([len(message)])
    else:
        length = bytes([0xFF]) + len(message).to_bytes(2, "big")
    return bytes([0x03]) + length + bytes(message) + bytes([0xFE])


def openspool_tag_bytes(type_, color_hex, brand, min_temp, max_temp):
    payload = openspool_json(type_, color_hex, brand, min_temp, max_temp).encode("utf-8")
    return ndef_tlv(mime_record(MIME_JSON, payload))


def parse_capability_container(page3):
    """Returns the data area size in bytes; raises TagError unless it is a valid, writable NDEF CC."""
    if len(page3) < 4:
        raise TagError("capability container needs 4 bytes")
    if page3[0] != 0xE1:
        raise TagError(
            "page 3 is not an NDEF capability container (%s); this script never writes the CC - "
            "format the tag as NDEF with a phone app first" % hexs(page3[:4])
        )
    if page3[1] >> 4 != 1:
        raise TagError("unsupported NDEF mapping version 0x%02x" % page3[1])
    if page3[3] != 0x00:
        raise TagError("tag is not writable (CC access byte 0x%02x)" % page3[3])
    return page3[2] * 8


def dynamic_lock_page(data_area_bytes):
    """Page of the dynamic lock bytes for the NTAG21x size the CC declares, or None."""
    return {144: 0x28, 496: 0x82, 872: 0xE2}.get(data_area_bytes)


def assert_no_lock_bits(page2, dynamic_lock=None):
    if page2[2] != 0 or page2[3] != 0:
        raise TagError("static lock bytes are set (%s); refusing to write" % hexs(page2[2:4]))
    if dynamic_lock is not None and (dynamic_lock[0] | dynamic_lock[1] | dynamic_lock[2]) != 0:
        raise TagError("dynamic lock bytes are set (%s); refusing to write" % hexs(dynamic_lock[0:3]))


def ndef_start_offset(area):
    """Offset of the NDEF TLV; NULL, lock control and memory control TLVs in front of it are kept."""
    i = 0
    while i < len(area):
        tag = area[i]
        if tag == 0x00:
            i += 1
            continue
        if tag in (0x01, 0x02):
            length = area[i + 1] if i + 1 < len(area) else 0
            if length == 0xFF:
                return 0
            i += 2 + length
            continue
        return i
    return 0


def page_writes(content, data_area_bytes, existing=None):
    """List of (page, 4 bytes) from page 4 on. Kept control TLV bytes are not rewritten."""
    prefix = bytes(existing[: ndef_start_offset(existing)]) if existing is not None else b""
    data = prefix + bytes(content)
    if len(data) > data_area_bytes:
        raise TagError("content needs %d bytes, the tag's data area has %d" % (len(data), data_area_bytes))
    last_allowed = FIRST_DATA_PAGE + data_area_bytes // PAGE_SIZE - 1
    writes = []
    for offset in range(0, len(data), PAGE_SIZE):
        if offset + PAGE_SIZE <= len(prefix):
            continue
        chunk = data[offset : offset + PAGE_SIZE].ljust(PAGE_SIZE, b"\x00")
        page = FIRST_DATA_PAGE + offset // PAGE_SIZE
        if page < FIRST_DATA_PAGE or page > last_allowed:
            raise TagError("internal error: page %d out of range" % page)
        writes.append((page, chunk))
    return writes


def find_ndef_message(area):
    """The NDEF message from the TLV area (bytes from page 4 on), or None."""
    i = 0
    while i < len(area):
        tag = area[i]
        if tag == 0x00:
            i += 1
            continue
        if tag == 0xFE or i + 1 >= len(area):
            return None
        length = area[i + 1]
        start = i + 2
        if length == 0xFF:
            length = (area[i + 2] << 8) | area[i + 3]
            start = i + 4
        if tag == 0x03:
            return bytes(area[start : start + length]) if start + length <= len(area) else None
        i = start + length
    return None


def bytes_needed(first):
    """How many bytes from page 4 hold the whole first NDEF TLV plus terminator."""
    i = 0
    while i < len(first) and first[i] == 0x00:
        i += 1
    if i >= len(first) or first[i] != 0x03:
        return len(first)
    length = first[i + 1]
    if length == 0xFF:
        return i + 4 + ((first[i + 2] << 8) | first[i + 3]) + 1
    return i + 2 + length + 1


def parse_ndef_records(message):
    records = []
    i = 0
    while i < len(message):
        header = message[i]
        sr = bool(header & 0x10)
        il = bool(header & 0x08)
        type_length = message[i + 1]
        j = i + 2
        if sr:
            payload_length = message[j]
            j += 1
        else:
            payload_length = int.from_bytes(message[j : j + 4], "big")
            j += 4
        id_length = 0
        if il:
            id_length = message[j]
            j += 1
        type_ = message[j : j + type_length].decode("ascii", "replace")
        j += type_length + id_length
        if j + payload_length > len(message):
            raise TagError("NDEF record is cut off")
        records.append({"tnf": header & 0x07, "type": type_, "payload": bytes(message[j : j + payload_length])})
        i = j + payload_length
        if header & 0x40:
            break
    return records


def parse_openspool(area):
    message = find_ndef_message(area)
    if message is None:
        raise TagError("no complete NDEF message on the tag")
    for record in parse_ndef_records(message):
        if record["tnf"] == 0x02 and record["type"] == MIME_JSON:
            data = json.loads(record["payload"].decode("utf-8"))
            if data.get("protocol") != "openspool":
                raise TagError("not OpenSpool data (protocol=%r)" % data.get("protocol"))
            return data
    raise TagError("no application/json record in the NDEF message")
