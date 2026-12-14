#!/usr/bin/env python3
"""NFC spike (AP-02), Python variant: OpenSpool tags on NTAG215 with the ACR1552U over PC/SC.

  python3 openspool.py readers
  python3 openspool.py uid
  python3 openspool.py read
  python3 openspool.py dump
  python3 openspool.py write --type PLA --color FFAA00 --brand Generic --min-temp 190 --max-temp 220 [--dry-run]
  python3 openspool.py watch

Common options (before the command): --reader <index or part of the name> (default: the contactless
slot; "readers" lists them), --passthrough (native NTAG commands
through FF 00 00 00 instead of FF B0 / FF D6), --timeout <seconds to wait for a tag, default 30>.
Needs python3-pyscard and a running pcscd. Tags are never locked; pages 0-3 are never written.
"""

import argparse
import sys
import time

import ndef
from ndef import TagError, hexs


def reader_module():
    try:
        import reader  # noqa: PLC0415 - imported late so the error message can explain what is missing
    except ImportError as err:
        raise TagError("pyscard is not installed (%s). On Debian: sudo apt install python3-pyscard" % err)
    return reader


def read_header(r, conn, passthrough):
    """Pages 0-3: UID, static lock bytes, capability container."""
    head = r.read4(conn, 0, passthrough)
    return head[8:12], head[12:16]


def read_area(r, conn, data_area_bytes, passthrough):
    """Reads from page 4 on until the NDEF TLV is complete (or the data area ends)."""
    area = bytearray(r.read4(conn, 4, passthrough))
    needed = min(ndef.bytes_needed(bytes(area)), data_area_bytes)
    while len(area) < needed:
        area += r.read4(conn, 4 + len(area) // 4, passthrough)
    return bytes(area[:data_area_bytes])


def cmd_readers(args):
    r = reader_module()
    from choice import choose_reader, format_reader_list

    names = [str(x) for x in r.all_readers()]
    print("readers:")
    print(format_reader_list(names))
    try:
        index = choose_reader(names, args.reader)
        print("would use: [%d] %s" % (index, names[index]))
    except TagError as err:
        print("no default choice: %s" % str(err).split("\n")[0])


def cmd_uid(args):
    r = reader_module()
    rd = r.pick_reader(args.reader)
    print("reader:", rd, "- hold a tag on it ...")
    conn = r.wait_for_tag(rd, args.timeout)
    atr = conn.getATR()
    print("ATR:", hexs(atr), "->", r.card_name_from_atr(atr))
    uid = r.get_uid(conn)
    print("UID: %s (%d bytes)" % (hexs(uid), len(uid)))
    try:
        version = r.get_version(conn)
        size = {0x0F: "NTAG213", 0x11: "NTAG215", 0x13: "NTAG216"}.get(version[6] if len(version) > 6 else -1, "?")
        print("GET_VERSION:", hexs(version), "->", size)
    except Exception as err:
        print("GET_VERSION through pass-through not available:", err)


def cmd_read(args):
    r = reader_module()
    rd = r.pick_reader(args.reader)
    print("reader:", rd, "- hold a tag on it ...")
    conn = r.wait_for_tag(rd, args.timeout)
    print("UID:", hexs(r.get_uid(conn)))
    _, cc = read_header(r, conn, args.passthrough)
    print("CC (page 3):", hexs(cc))
    data_area = cc[2] * 8 if cc[0] == 0xE1 else 16
    area = read_area(r, conn, data_area, args.passthrough)
    print("data from page 4 (%d bytes): %s" % (len(area), hexs(area[: ndef.bytes_needed(area)])))
    data = ndef.parse_openspool(area)
    print("OpenSpool:", data)


def cmd_dump(args):
    r = reader_module()
    rd = r.pick_reader(args.reader)
    print("reader:", rd, "- hold a tag on it ...")
    conn = r.wait_for_tag(rd, args.timeout)
    for page in range(0, 0x87, 4):
        try:
            data = r.read4(conn, page, args.passthrough)
        except TagError as err:
            print("page %3d (0x%02X): %s" % (page, page, err))
            break
        for k in range(4):
            print("page %3d (0x%02X): %s" % (page + k, page + k, hexs(data[4 * k : 4 * k + 4])))


def cmd_write(args):
    content = ndef.openspool_tag_bytes(args.type, args.color, args.brand, args.min_temp, args.max_temp)
    print("JSON:", ndef.openspool_json(args.type, args.color, args.brand, args.min_temp, args.max_temp))
    print("tag bytes from page 4 (%d): %s" % (len(content), hexs(content)))
    if args.dry_run:
        for page, chunk in ndef.page_writes(content, 496, bytes.fromhex("0300FE00") + bytes(12)):
            print("would write page %3d (0x%02X): %s" % (page, page, hexs(chunk)))
        print("dry run (planned for a blank NTAG215): nothing written")
        return
    r = reader_module()
    rd = r.pick_reader(args.reader)
    print("reader:", rd, "- hold a tag on it and keep it there ...")
    conn = r.wait_for_tag(rd, args.timeout)
    print("UID:", hexs(r.get_uid(conn)))
    page2, cc = read_header(r, conn, args.passthrough)
    data_area = ndef.parse_capability_container(cc)
    print("CC:", hexs(cc), "-> data area %d bytes" % data_area)
    lock_page = ndef.dynamic_lock_page(data_area)
    dynamic = None
    if lock_page is not None:
        try:
            dynamic = r.read4(conn, lock_page, args.passthrough)[:4]
            print("dynamic lock bytes (page 0x%02X): %s" % (lock_page, hexs(dynamic)))
        except TagError as err:
            print("could not read the dynamic lock bytes (%s); continuing - a locked page would refuse the write" % err)
    ndef.assert_no_lock_bits(page2, dynamic)
    existing = r.read4(conn, 4, args.passthrough)
    writes = ndef.page_writes(content, data_area, existing)
    for page, chunk in writes:
        r.write_page(conn, page, chunk, args.passthrough)
        print("wrote page %3d (0x%02X): %s" % (page, page, hexs(chunk)))
    area = read_area(r, conn, data_area, args.passthrough)
    data = ndef.parse_openspool(area)
    print("read back:", data)
    print("OK - now read the tag with a phone (NFC Tools: record type application/json)")


def cmd_watch(args):
    reader_module()
    from smartcard.CardMonitoring import CardMonitor, CardObserver
    from smartcard.ReaderMonitoring import ReaderMonitor, ReaderObserver

    import reader as r

    def stamp():
        return time.strftime("%H:%M:%S")

    class Readers(ReaderObserver):
        def update(self, observable, actions):
            added, removed = actions
            for x in added:
                print(stamp(), "reader plugged in:", x, flush=True)
            for x in removed:
                print(stamp(), "reader UNPLUGGED:", x, flush=True)

    class Cards(CardObserver):
        def update(self, observable, actions):
            added, removed = actions
            for card in added:
                text = "tag on %s, ATR %s (%s)" % (card.reader, hexs(card.atr), r.card_name_from_atr(card.atr))
                try:
                    conn = card.createConnection()
                    conn.connect()
                    text += ", UID " + hexs(r.get_uid(conn))
                    conn.disconnect()
                except Exception as err:
                    text += ", UID not read: %s" % err
                print(stamp(), text, flush=True)
            for card in removed:
                print(stamp(), "tag removed from", card.reader, flush=True)

    reader_monitor = ReaderMonitor()
    card_monitor = CardMonitor()
    readers_observer, cards_observer = Readers(), Cards()
    reader_monitor.addObserver(readers_observer)
    card_monitor.addObserver(cards_observer)
    print(stamp(), "watching readers and tags - unplug and replug the reader to test hot-plug. Ctrl+C to stop.", flush=True)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        card_monitor.deleteObserver(cards_observer)
        reader_monitor.deleteObserver(readers_observer)


def main(argv=None):
    parser = argparse.ArgumentParser(description="OpenSpool NFC spike (pyscard)")
    parser.add_argument("--reader", help="index (see: readers) or part of the reader name; default: the contactless slot")
    parser.add_argument("--passthrough", action="store_true", help="native NTAG commands via FF 00 00 00")
    parser.add_argument("--timeout", type=int, default=30, help="seconds to wait for a tag")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("readers")
    sub.add_parser("uid")
    sub.add_parser("read")
    sub.add_parser("dump")
    sub.add_parser("watch")
    w = sub.add_parser("write")
    w.add_argument("--type", required=True)
    w.add_argument("--color", required=True, help="RRGGBB")
    w.add_argument("--brand", required=True)
    w.add_argument("--min-temp", type=int, required=True)
    w.add_argument("--max-temp", type=int, required=True)
    w.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    commands = {"readers": cmd_readers, "uid": cmd_uid, "read": cmd_read, "dump": cmd_dump,
                "write": cmd_write, "watch": cmd_watch}
    try:
        commands[args.command](args)
    except TagError as err:
        print("error:", err, file=sys.stderr)
        return 1
    except Exception as err:  # one line for the person at the reader; set PYTHONDEVMODE for more
        print("error: %s: %s" % (type(err).__name__, err), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
