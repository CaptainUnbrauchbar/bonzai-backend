import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

// Guards the printer recordings in test/fixtures/printer: they parse, and nothing that identifies the owner's printer,
// spools or network slipped in (the README of the folder says how they were cleaned).

const DIR = join(import.meta.dirname, 'fixtures', 'printer');
const FILES = readdirSync(DIR).filter((name) => name.endsWith('.ndjson.gz'));

interface Line {
  t: string;
  topic: string;
  payload: unknown;
}

function read(name: string): { text: string; lines: Line[] } {
  const text = gunzipSync(readFileSync(join(DIR, name))).toString('utf8');
  const lines = text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Line);
  return { text, lines };
}

/** Every value of the given keys anywhere in the payloads. */
function valuesOf(lines: Line[], keys: ReadonlySet<string>): string[] {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (node !== null && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (keys.has(key) && typeof value === 'string') found.push(value);
        walk(value);
      }
    }
  };
  lines.forEach((line) => walk(line.payload));
  return found;
}

describe('printer recordings in test/fixtures/printer', () => {
  it('exist', () => {
    expect(FILES.length).toBeGreaterThan(0);
  });

  describe.each(FILES)('%s', (name) => {
    const { text, lines } = read(name);

    it('has one message per line with time, topic and payload', () => {
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(Number.isNaN(Date.parse(line.t))).toBe(false);
        expect(line.topic).toMatch(/^device\/PRINTER-SERIAL\/(report|request)$/);
        expect(typeof line.payload).toBe('object');
      }
    });

    it('holds no IPv4 or MAC address', () => {
      // Firmware versions look like addresses ("01.03.00.00"): four groups of exactly two digits are left out.
      expect(text).not.toMatch(/\b(?!\d{2}\.\d{2}\.\d{2}\.\d{2}\b)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
      expect(text).not.toMatch(/\b[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}\b/);
    });

    it('holds no serial number or spool identifier', () => {
      // Bambu serial numbers are 15 characters of digits and capitals; placeholders contain a hyphen.
      expect(text).not.toMatch(/"[0-9][0-9A-Z]{14}"/);
      for (const value of valuesOf(lines, new Set(['sn', 'dev_id']))) {
        expect(value).toMatch(/^(PRINTER-SERIAL|SN-\d+|N\/A|)$/);
      }
      for (const value of valuesOf(lines, new Set(['tag_uid', 'tray_uuid']))) {
        expect(value).toMatch(/^(0+|TAG-\d+|)$/);
      }
    });
  });
});
