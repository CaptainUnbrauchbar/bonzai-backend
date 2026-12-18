// The reader is chosen by its name, never by its index or the number at the end of its name (scope 4.8).
// Names in the form pcscd gave them on the server (spike C), the serial number replaced.

import { describe, expect, it } from 'vitest';
import { displayReaderName } from '../../src/adapters/nfc/hardware.ts';
import { chooseReader, isCandidateReader } from '../../src/services/nfc/reader-choice.ts';

const PICC = 'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] (<serial>) 00 00';
const SAM = 'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader SAM] (<serial>) 01 00';
// After unplugging and replugging on the server, the numbers swapped.
const PICC_SWAPPED = 'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] (<serial>) 01 00';
const SAM_SWAPPED = 'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader SAM] (<serial>) 00 00';
// Windows' own CCID driver names them differently (pre-run on Windows 11).
const WINDOWS = ['ACS ACR1552 1S CL Reader PICC 0', 'ACS ACR1552 1S CL Reader SAM 0'];

const watched = (names: string[], match = 'PICC') => names.filter((name) => isCandidateReader(name, match));

describe('reader choice', () => {
  it('watches the contactless slot and never the SAM slot', () => {
    expect(watched([PICC, SAM])).toEqual([PICC]);
    expect(watched([SAM, PICC])).toEqual([PICC]);
    expect(watched(WINDOWS)).toEqual([WINDOWS[0]]);
    expect(isCandidateReader(SAM, 'ACR1552')).toBe(false);
    expect(isCandidateReader(SAM, 'SAM')).toBe(false);
  });

  it('chooses the same reader after the numbers swapped, whatever the order PC/SC lists them in', () => {
    expect(chooseReader(watched([PICC, SAM]))).toEqual({ status: 'connected', name: PICC });
    expect(chooseReader(watched([SAM_SWAPPED, PICC_SWAPPED]))).toEqual({
      status: 'connected',
      name: PICC_SWAPPED,
    });
    expect(chooseReader(watched([PICC_SWAPPED, SAM_SWAPPED]))).toEqual({
      status: 'connected',
      name: PICC_SWAPPED,
    });
  });

  it('matches in any case and takes another part of the name when told', () => {
    expect(isCandidateReader(PICC, 'picc')).toBe(true);
    expect(isCandidateReader(PICC, 'CL Reader PICC')).toBe(true);
    expect(isCandidateReader(PICC, 'ACR122')).toBe(false);
  });

  it('uses none when none or several match', () => {
    expect(chooseReader([])).toEqual({ status: 'absent', name: null });
    expect(chooseReader(watched([SAM]))).toEqual({ status: 'absent', name: null });
    expect(chooseReader([PICC, 'Other Reader PICC 0'])).toEqual({ status: 'ambiguous', name: null });
  });

  it('drops the serial number from the name it shows', () => {
    expect(displayReaderName(PICC)).toBe('ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] 00 00');
    expect(displayReaderName('Reader (ABC123) (x)  PICC')).toBe('Reader PICC');
  });
});
