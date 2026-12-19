import { describe, expect, it } from 'vitest';
import {
  CAMERA_STALL_MS,
  CAMERA_START_MS,
  cameraAction,
  cameraIdleWord,
  cameraRetryDelay,
  cameraStalled,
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
  printerReachability,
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

describe('the recovery of the camera', () => {
  it('looks again every 15 to 30 s, slower after each failure, with a little jitter', () => {
    const lows = [0, 1, 2, 3, 4, 8].map((n) => cameraRetryDelay(n, () => 0));
    const highs = [0, 1, 2, 3, 4, 8].map((n) => cameraRetryDelay(n, () => 0.999));
    for (const delay of [...lows, ...highs]) {
      expect(delay).toBeGreaterThanOrEqual(15_000);
      expect(delay).toBeLessThanOrEqual(30_000);
    }
    expect(cameraRetryDelay(0, () => 0.5)).toBe(15_000);
    expect(cameraRetryDelay(1, () => 0.5)).toBe(22_500);
    expect(cameraRetryDelay(2, () => 0.5)).toBe(30_000);
    expect(cameraRetryDelay(50, () => 0.5)).toBe(30_000);
    expect(lows[0]).toBeLessThan(highs[0]!);
    expect(lows.at(-1)).toBeLessThanOrEqual(highs.at(-1)!);
    // Nonsense in: still a sane delay.
    expect(cameraRetryDelay(-3, () => 0.5)).toBe(15_000);
    expect(cameraRetryDelay(Number.NaN, () => 0.5)).toBe(15_000);
  });

  it("reads the printer's reachability from the snapshot, and says unknown when it does not tell", () => {
    expect(printerReachability({ connection: { reachable: true } })).toBe(true);
    expect(printerReachability({ connection: { reachable: false } })).toBe(false);
    expect(printerReachability({ connection: {} })).toBeNull();
    expect(printerReachability({})).toBeNull();
    expect(printerReachability(null)).toBeNull();
    const snapshot = testPrinter().snapshot();
    expect(printerReachability(snapshot)).toBe(snapshot.connection.reachable);
  });

  it('gives a start ten seconds of silence while it plays and twenty before the first frame', () => {
    expect(cameraStalled('playing', 1_000 + CAMERA_STALL_MS, 1_000)).toBe(false);
    expect(cameraStalled('playing', 1_001 + CAMERA_STALL_MS, 1_000)).toBe(true);
    expect(cameraStalled('starting', 1_000 + CAMERA_START_MS, 1_000)).toBe(false);
    expect(cameraStalled('starting', 1_001 + CAMERA_START_MS, 1_000)).toBe(true);
    expect(cameraStalled('idle', 1_000_000, 0)).toBe(false);
    expect(CAMERA_STALL_MS).toBe(10_000);
  });

  it('decides what to do with the camera', () => {
    const base = { playing: false, available: true, printerReachable: true, stalled: false };
    expect(cameraAction(base)).toBe('start');
    expect(cameraAction({ ...base, printerReachable: null })).toBe('start');
    expect(cameraAction({ ...base, available: null })).toBe('wait');
    expect(cameraAction({ ...base, available: false })).toBe('wait');
    expect(cameraAction({ ...base, printerReachable: false })).toBe('wait');
    expect(cameraAction({ ...base, playing: true })).toBe('keep');
    expect(cameraAction({ ...base, playing: true, printerReachable: null })).toBe('keep');
    expect(cameraAction({ ...base, playing: true, stalled: true })).toBe('teardown');
    expect(cameraAction({ ...base, playing: true, printerReachable: false })).toBe('teardown');
  });

  it('shows an existing state word for each reason the camera is not playing', () => {
    const known = { requestFailed: false, available: true, printerReachable: true };
    expect(cameraIdleWord({ ...known, requestFailed: true })).toBe('offline');
    expect(cameraIdleWord({ ...known, available: false })).toBe('off');
    expect(cameraIdleWord({ ...known, printerReachable: false })).toBe('off');
    expect(cameraIdleWord(known)).toBe('away');
    for (const lang of ['en', 'de'] as const) {
      const words = TEXTS[lang].cam as Record<string, string>;
      for (const key of ['offline', 'off', 'away']) expect(words[key]).toBeTruthy();
    }
  });

  it('follows the printer off and on with fake time: waits, starts, stalls, stops, starts again', () => {
    let now = 0;
    let playing = false;
    let progressAt = 0;
    let phase = 'idle';
    let reachable: boolean | null = false;
    const step = () =>
      cameraAction({
        playing,
        available: true,
        printerReachable: reachable,
        stalled: cameraStalled(phase, now, progressAt),
      });

    // The page opens while the printer is off: nothing starts, however long it takes.
    for (now = 0; now < 120_000; now += 1_000) expect(step()).toBe('wait');
    // The printer comes back: start; the first frame arrives after 3 s.
    reachable = true;
    expect(step()).toBe('start');
    playing = true;
    phase = 'starting';
    progressAt = now;
    now += 3_000;
    expect(step()).toBe('keep');
    phase = 'playing';
    progressAt = now;
    // A frame every second for a minute.
    for (let i = 0; i < 60; i += 1) {
      now += 1_000;
      progressAt = now;
      expect(step()).toBe('keep');
    }
    // The frames stop (a socket that stays open): ten seconds later it is torn down.
    let waited = 0;
    while (step() === 'keep') {
      now += 1_000;
      waited += 1_000;
    }
    expect(step()).toBe('teardown');
    expect(waited).toBe(CAMERA_STALL_MS + 1_000);
    playing = false;
    phase = 'idle';
    // The printer is still there, so it looks again and starts; then the feed reports the printer off at once.
    expect(step()).toBe('start');
    playing = true;
    phase = 'starting';
    progressAt = now;
    reachable = false;
    expect(step()).toBe('teardown');
    playing = false;
    phase = 'idle';
    expect(step()).toBe('wait');
  });
});
