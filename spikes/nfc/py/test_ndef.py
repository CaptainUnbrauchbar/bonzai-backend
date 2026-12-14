"""Unit tests for ndef.py, no reader needed: cd spikes/nfc/py && python -m unittest -v"""

import json
import os
import unittest

import ndef

HERE = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(HERE, "..", "test-vector.json"), encoding="utf-8") as f:
    VECTOR = json.load(f)
INPUT = VECTOR["input"]
ARGS = (INPUT["type"], INPUT["colorHex"], INPUT["brand"], INPUT["minTemp"], INPUT["maxTemp"])


class OpenSpoolTagTest(unittest.TestCase):
    def test_json_matches_the_shared_vector(self):
        self.assertEqual(ndef.openspool_json(*ARGS), VECTOR["json"])

    def test_tag_bytes_match_the_typescript_implementation(self):
        data = ndef.openspool_tag_bytes(*ARGS)
        self.assertEqual(data.hex().upper(), VECTOR["tagBytesHex"])
        self.assertEqual(data[0], 0x03)
        self.assertEqual(data[2], 0xD2)
        self.assertEqual(data[-1], 0xFE)

    def test_long_record_and_tlv_lengths(self):
        record = ndef.mime_record("application/json", bytes(300))
        self.assertEqual(record[0], 0xC2)
        self.assertEqual(list(record[2:6]), [0, 0, 1, 44])
        tlv = ndef.ndef_tlv(record)
        self.assertEqual(list(tlv[0:4]), [0x03, 0xFF, len(record) >> 8, len(record) & 0xFF])

    def test_page_writes_on_blank_ntag215(self):
        v = VECTOR["blankNtag215"]
        writes = ndef.page_writes(ndef.openspool_tag_bytes(*ARGS), v["dataAreaBytes"], bytes.fromhex(v["existingHex"]))
        self.assertEqual(writes[0][0], v["firstPage"])
        self.assertEqual(writes[-1][0], v["lastPage"])
        self.assertEqual(writes[-1][1].hex().upper(), v["lastPageHex"])
        for page, chunk in writes:
            self.assertTrue(4 <= page <= 4 + v["dataAreaBytes"] // 4 - 1)
            self.assertEqual(len(chunk), 4)

    def test_lock_control_tlv_is_kept(self):
        v = VECTOR["lockControlTlv"]
        writes = ndef.page_writes(ndef.openspool_tag_bytes(*ARGS), v["dataAreaBytes"], bytes.fromhex(v["existingHex"]))
        self.assertEqual(writes[0][0], v["firstPage"])
        self.assertEqual(writes[0][1].hex().upper(), v["firstPageHex"])

    def test_too_small_tag_is_refused(self):
        with self.assertRaises(ndef.TagError):
            ndef.page_writes(ndef.openspool_tag_bytes(*ARGS), 144)

    def test_round_trip(self):
        v = VECTOR["blankNtag215"]
        memory = bytearray(v["dataAreaBytes"])
        for page, chunk in ndef.page_writes(ndef.openspool_tag_bytes(*ARGS), v["dataAreaBytes"], bytes.fromhex(v["existingHex"])):
            memory[(page - 4) * 4 : (page - 4) * 4 + 4] = chunk
        self.assertEqual(ndef.parse_openspool(memory), json.loads(VECTOR["json"]))
        self.assertEqual(ndef.bytes_needed(memory[:16]), len(VECTOR["tagBytesHex"]) // 2)

    def test_capability_container_and_locks(self):
        self.assertEqual(ndef.parse_capability_container(bytes.fromhex("E1103E00")), 496)
        with self.assertRaises(ndef.TagError):
            ndef.parse_capability_container(bytes.fromhex("E1103E0F"))
        with self.assertRaises(ndef.TagError):
            ndef.parse_capability_container(bytes.fromhex("00000000"))
        self.assertEqual(ndef.dynamic_lock_page(496), 0x82)
        ndef.assert_no_lock_bits(bytes.fromhex("00000000"), bytes.fromhex("000000BD"))
        with self.assertRaises(ndef.TagError):
            ndef.assert_no_lock_bits(bytes.fromhex("0000F000"))
        with self.assertRaises(ndef.TagError):
            ndef.assert_no_lock_bits(bytes.fromhex("00000000"), bytes.fromhex("01000000"))

    def test_bad_input(self):
        with self.assertRaises(ndef.TagError):
            ndef.openspool_json("PLA", "FFAA", "Generic", 190, 220)
        with self.assertRaises(ndef.TagError):
            ndef.openspool_json("PLA", "FFAA00", "Generic", 230, 220)
        self.assertEqual(json.loads(ndef.openspool_json("PLA", "#ffaa00", "Generic", 190, 220))["color_hex"], "FFAA00")


if __name__ == "__main__":
    unittest.main()
