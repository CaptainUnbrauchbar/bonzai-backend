import { describe, expect, it } from 'vitest';
import {
  checkVersion,
  cssColor,
  expectedEnd,
  formatBytes,
  formatClock,
  formatDuration,
  formatPercent,
  formatTemperature,
  parseLiveMessage,
  pickLanguage,
  pickTheme,
  reconnectDelay,
  SILENCE_MS,
  SNAPSHOT_VERSION,
  slotLabel,
  TEXTS,
} from '../public/device/logic.js';
import { PRINTER_SNAPSHOT_VERSION } from '../src/shared/printer.ts';
import { testPrinter } from './helpers.ts';

/** The keys of a catalog, nested ones as `a.b`. */
function keysOf(catalog: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(catalog).flatMap(([key, value]) =>
    value !== null && typeof value === 'object'
      ? keysOf(value as Record<string, unknown>, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );
}

describe('the texts of the device page', () => {
  it('exist in English and German with the same keys', () => {
    expect(keysOf(TEXTS.de).sort()).toEqual(keysOf(TEXTS.en).sort());
  });

  it('name every state of the printer', () => {
    for (const lang of ['en', 'de'] as const) {
      expect(Object.keys(TEXTS[lang].states as object).sort()).toEqual(
        ['failed', 'finished', 'idle', 'paused', 'preparing', 'printing', 'unknown'].sort(),
      );
    }
  });
});

describe('the language of the device page', () => {
  it.each([
    ['?lang=de', ['en-US'], 'de'],
    ['?lang=en', ['de-DE'], 'en'],
    ['?lang=fr', ['de-DE'], 'de'],
    ['', ['de-DE', 'en'], 'de'],
    ['', ['fr-FR', 'en-GB'], 'en'],
    ['', ['fr-FR'], 'en'],
    ['', undefined, 'en'],
  ] as const)('%s with %j is %s', (search, languages, expected) => {
    expect(pickLanguage(search, languages)).toBe(expected);
  });
});

describe('the theme of the device page', () => {
  it.each([
    ['?theme=dark', undefined, false, 'dark'],
    ['?theme=light', undefined, true, 'light'],
    ['?theme=dark', 'light', false, 'dark'],
    ['?lang=de&theme=light', 'dark', true, 'light'],
    ['?theme=dark&lang=de', undefined, false, 'dark'],
    ['', 'dark', false, 'dark'],
    ['', 'light', true, 'light'],
    ['', undefined, true, 'dark'],
    ['', undefined, false, 'light'],
    ['', null, true, 'dark'],
    ['?theme=auto', 'dark', false, 'dark'],
    ['?theme=', undefined, true, 'dark'],
    ['?theme=DARK', undefined, false, 'light'],
    ['?theme=dark&theme=light', undefined, false, 'dark'],
    ['', 'sepia', true, 'dark'],
  ] as const)('%s with data-orca-theme %j and dark system %j is %s', (search, orca, dark, expected) => {
    expect(pickTheme(search, orca, dark)).toBe(expected);
  });
});

describe('a message of the live WebSocket', () => {
  it('is a snapshot, a heartbeat, a type to ignore, or invalid', () => {
    expect(parseLiveMessage('{"type":"snapshot","snapshot":{"schema_version":1}}')).toEqual({
      type: 'snapshot',
      snapshot: { schema_version: 1 },
    });
    expect(parseLiveMessage('{"type":"heartbeat","sent_at":"2026-12-17T12:00:00Z"}')).toEqual({
      type: 'heartbeat',
    });
    expect(parseLiveMessage('{"type":"something-new","value":1}')).toEqual({ type: 'ignored' });
    for (const text of [
      'not json',
      'null',
      '[]',
      '{"value":1}',
      '{"type":"snapshot"}',
      '{"type":"snapshot","snapshot":null}',
    ]) {
      expect(parseLiveMessage(text), text).toEqual({ type: 'invalid' });
    }
  });

  it('counts as dead after 60 s of silence, two heartbeats of the bridge', () => {
    expect(SILENCE_MS).toBe(60_000);
  });
});

describe('the version of the snapshot', () => {
  it("is the bridge's, and its own snapshot is readable", () => {
    expect(SNAPSHOT_VERSION).toBe(PRINTER_SNAPSHOT_VERSION);
    expect(checkVersion(testPrinter().snapshot())).toBe('ok');
  });

  it('marks a newer version, and anything else as invalid', () => {
    expect(checkVersion({ schema_version: SNAPSHOT_VERSION + 1 })).toBe('newer');
    expect(checkVersion({ schema_version: 0 })).toBe('invalid');
    expect(checkVersion({ schema_version: '1' })).toBe('invalid');
    expect(checkVersion(null)).toBe('invalid');
  });
});

describe('the reconnect delay', () => {
  it('grows from 1 s and stops at 30 s', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(reconnectDelay)).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });
});

describe('formatting', () => {
  it('writes durations, temperatures, percentages and bytes as the design wants them', () => {
    expect([0, 45, 60, 80, 125.4].map(formatDuration)).toEqual([
      '0 min',
      '45 min',
      '1 h',
      '1 h 20 min',
      '2 h 5 min',
    ]);
    expect(formatTemperature({ current: 219.4, target: 220 })).toBe('219 / 220 °C');
    expect(formatTemperature({ current: 24.6, target: 0 })).toBe('25 °C');
    expect(formatTemperature({ current: null, target: 220 })).toBeNull();
    expect(formatTemperature(null)).toBeNull();
    expect(formatPercent(64, 'de')).toBe('64 %');
    expect(formatBytes(12_345_678_901, 'en')).toBe('12.3 GB');
    expect(formatBytes(12_345_678_901, 'de')).toBe('12,3 GB');
    expect(formatBytes(512, 'en')).toBe('512 B');
  });

  it('writes a time as a clock, with the date when it is not today', () => {
    const now = new Date('2026-12-17T10:00:00Z');

    expect(formatClock('2026-12-17T14:35:00Z', now, 'de', 'UTC')).toBe('14:35');
    expect(formatClock('2026-12-20T14:35:00Z', now, 'de', 'UTC')).toBe('20.12. 14:35');
    expect(formatClock('2026-12-20T14:35:00Z', now, 'en', 'UTC')).toBe('12/20 14:35');
    expect(formatClock(null, now, 'en', 'UTC')).toBeNull();
    expect(formatClock('not a time', now, 'en', 'UTC')).toBeNull();
  });

  it('puts the expected end at the time of the snapshot plus the time left', () => {
    expect(expectedEnd('2026-12-17T12:00:00Z', 80)?.toISOString()).toBe('2026-12-17T13:20:00.000Z');
    expect(expectedEnd('2026-12-17T12:00:00Z', null)).toBeNull();
  });

  it("names a slot as the printer does, and lets only a snapshot's colour into a style", () => {
    expect(slotLabel(0, 0)).toBe('A1');
    expect(slotLabel(1, 3)).toBe('B4');
    expect(cssColor('#FFAA00')).toBe('#FFAA00');
    expect(cssColor('#FFAA0080')).toBe('#FFAA0080');
    expect(cssColor('red; background: url(x)')).toBeNull();
    expect(cssColor(null)).toBeNull();
  });
});
