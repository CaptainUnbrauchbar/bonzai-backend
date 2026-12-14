// Reader names below are examples in the style of the ACS reference manual ("ACS ACR1552 1S CL Reader PICC 0");
// the real names of the ACR1552U-M1 under pcscd are to be noted at the hardware.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseReader, ReaderChoiceError } from './reader-choice.ts';

const M1 = [
  'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] 00 00',
  'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader SAM] 00 01',
];

test('default: the contactless slot, never the SAM slot', () => {
  assert.equal(chooseReader(M1), 0);
  assert.equal(chooseReader([...M1].reverse()), 1);
});

test('ambiguous or unknown names stop with the list', () => {
  assert.throws(
    () => chooseReader(['Reader A', 'Reader B']),
    (err: Error) => {
      assert.ok(err instanceof ReaderChoiceError);
      assert.match(err.message, /\[0\] Reader A\n {2}\[1\] Reader B/);
      return true;
    },
  );
  assert.throws(() => chooseReader(['X CL 0', 'Y PICC 1']), /more than one reader looks contactless/);
  assert.throws(() => chooseReader([]), /no PC\/SC reader found/);
  assert.throws(() => chooseReader(['ACME SAM Reader']), /contactless slot is unclear/);
});

test('--reader takes an index or a unique part of the name', () => {
  assert.equal(chooseReader(M1, '1'), 1);
  assert.equal(chooseReader(M1, 'sam'), 1);
  assert.throws(() => chooseReader(M1, '2'), /no reader \[2\]/);
  assert.throws(() => chooseReader(M1, 'ACR1552'), /matches more than one reader/);
  assert.throws(() => chooseReader(M1, 'nothing'), /no reader matches/);
});
