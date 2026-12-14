"""Tests for choice.py (same cases as spikes/nfc/reader-choice.test.ts). Example names only."""

import unittest

from choice import choose_reader
from ndef import TagError

M1 = [
    "ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] 00 00",
    "ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader SAM] 00 01",
]


class ChooseReaderTest(unittest.TestCase):
    def test_default_is_the_contactless_slot(self):
        self.assertEqual(choose_reader(M1), 0)
        self.assertEqual(choose_reader(list(reversed(M1))), 1)

    def test_ambiguous_stops_with_the_list(self):
        with self.assertRaises(TagError) as ctx:
            choose_reader(["Reader A", "Reader B"])
        self.assertIn("[0] Reader A\n  [1] Reader B", str(ctx.exception))
        with self.assertRaisesRegex(TagError, "more than one reader looks contactless"):
            choose_reader(["X CL 0", "Y PICC 1"])
        with self.assertRaisesRegex(TagError, "no PC/SC reader found"):
            choose_reader([])
        with self.assertRaisesRegex(TagError, "contactless slot is unclear"):
            choose_reader(["ACME SAM Reader"])

    def test_reader_option(self):
        self.assertEqual(choose_reader(M1, "1"), 1)
        self.assertEqual(choose_reader(M1, "sam"), 1)
        with self.assertRaisesRegex(TagError, r"no reader \[2\]"):
            choose_reader(M1, "2")
        with self.assertRaisesRegex(TagError, "matches more than one reader"):
            choose_reader(M1, "ACR1552")
        with self.assertRaisesRegex(TagError, "no reader matches"):
            choose_reader(M1, "nothing")


if __name__ == "__main__":
    unittest.main()
