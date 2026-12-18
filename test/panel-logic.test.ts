import { describe, expect, it } from 'vitest';
import {
  activeFilamentInfo,
  actualPrintDurationSeconds,
  checkVersion,
  cssColor,
  DEFAULT_IDLE_DIM_S,
  DEFAULT_IDLE_OFF_S,
  derivePanelMode,
  describePrintWarning,
  expectedEnd,
  formatClock,
  formatDuration,
  formatGrams,
  formatMappingTarget,
  formatPercent,
  formatPrintErrorCode,
  formatSeconds,
  formatTemperature,
  HOLD_CANCEL_MS,
  isDarkColor,
  jobDisplayName,
  jobFilamentChips,
  parseLiveMessage,
  pickIdleTimeouts,
  pickLanguage,
  PLATE_TYPES as PANEL_PLATE_TYPES,
  plateTypeName,
  PRINT_ERROR_PLATE_MARKER_MISSING,
  PRINT_ERROR_PLATE_MISMATCH,
  printerDisplayName,
  reconnectDelay,
  selectActiveJob,
  selectLastJob,
  selectNextJob,
  selectQueuedJobs,
  SILENCE_MS,
  slotDisplayLines,
  slotLabel,
  SNAPSHOT_VERSION,
  summarizePreflightChecks,
  TEXTS,
  unitLabel,
  WARM_BED_C,
  willStartAfterConfirm,
} from '../public/panel/logic.js';
import {
  HOLD_REASONS,
  JOB_STATUSES,
  PLATE_STATES,
  PREFLIGHT_STATES,
  WAIT_REASONS,
} from '../src/services/queue/machine.ts';
import { PLATE_TYPES } from '../src/shared/plate.ts';
import { PRINTER_SNAPSHOT_VERSION, PRINTER_STATES } from '../src/shared/printer.ts';
import { testPrinter } from './helpers.ts';

function keysOf(catalog: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(catalog).flatMap(([key, value]) =>
    value !== null && typeof value === 'object'
      ? keysOf(value as Record<string, unknown>, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );
}

describe('the texts and constants of the touch panel', () => {
  it('exist in English and German with identical keys', () => {
    expect(keysOf(TEXTS.de).sort()).toEqual(keysOf(TEXTS.en).sort());
  });

  it('cover every printer state, plate state, plate type, job status, preflight state, hold reason and wait reason', () => {
    expect([...PANEL_PLATE_TYPES].sort()).toEqual([...PLATE_TYPES].sort());
    for (const lang of ['en', 'de'] as const) {
      const t = TEXTS[lang];
      expect(Object.keys(t.states as object).sort()).toEqual([...PRINTER_STATES].sort());
      expect(Object.keys(t.plates as object).sort()).toEqual([...PLATE_STATES].sort());
      expect(Object.keys(t.plateTypes as object).sort()).toEqual([...PLATE_TYPES].sort());
      expect(Object.keys(t.plateTypesShort as object).sort()).toEqual([...PLATE_TYPES].sort());
      expect(Object.keys(t.jobStatus as object).sort()).toEqual([...JOB_STATUSES].sort());
      expect(Object.keys(t.preflightState as object).sort()).toEqual([...PREFLIGHT_STATES].sort());
      expect(Object.keys(t.holdReasons as object).sort()).toEqual([...HOLD_REASONS].sort());
      expect(Object.keys(t.waitReasons as object).sort()).toEqual([...WAIT_REASONS].sort());
    }
  });

  it('keep safe defaults for hold-to-cancel, idle timers, silence watchdog and warm bed threshold', () => {
    expect(HOLD_CANCEL_MS).toBeGreaterThanOrEqual(1_000);
    expect(SILENCE_MS).toBe(60_000);
    expect(WARM_BED_C).toBe(45);
    expect(DEFAULT_IDLE_DIM_S).toBe(30);
    expect(DEFAULT_IDLE_OFF_S).toBe(60);
  });
});

describe('language, idle timeouts, live messages, version and reconnects', () => {
  it.each([
    ['?lang=de', ['en-US'], 'de'],
    ['?lang=en', ['de-DE'], 'en'],
    ['?lang=fr', ['de-DE'], 'de'],
    ['', ['de-DE', 'en'], 'de'],
    ['', ['fr-FR'], 'en'],
    ['', undefined, 'en'],
  ] as const)('pickLanguage(%s, %j) === %s', (search, languages, expected) => {
    expect(pickLanguage(search, languages)).toBe(expected);
  });

  it('parses ?dim= and ?off= idle timeouts cleanly with 30 s / 60 s defaults', () => {
    expect(pickIdleTimeouts('')).toEqual({ dimSeconds: 30, offSeconds: 60 });
    expect(pickIdleTimeouts('?lang=de&dim=45&off=120')).toEqual({ dimSeconds: 45, offSeconds: 120 });
    expect(pickIdleTimeouts('?dim=0&off=0')).toEqual({ dimSeconds: 0, offSeconds: 0 });
    expect(pickIdleTimeouts('?dim=-5&off=abc')).toEqual({ dimSeconds: 30, offSeconds: 60 });
  });

  it('parses snapshot, heartbeat, ignored and invalid live messages', () => {
    expect(parseLiveMessage('{"type":"snapshot","snapshot":{"schema_version":1}}')).toEqual({
      type: 'snapshot',
      snapshot: { schema_version: 1 },
    });
    expect(parseLiveMessage('{"type":"heartbeat"}')).toEqual({ type: 'heartbeat' });
    expect(parseLiveMessage('{"type":"future"}')).toEqual({ type: 'ignored' });
    for (const bad of ['{', 'null', '{}', '{"type":"snapshot","snapshot":null}']) {
      expect(parseLiveMessage(bad), bad).toEqual({ type: 'invalid' });
    }
  });

  it('matches the bridge snapshot schema version', () => {
    expect(SNAPSHOT_VERSION).toBe(PRINTER_SNAPSHOT_VERSION);
    expect(checkVersion(testPrinter().snapshot())).toBe('ok');
    expect(checkVersion({ schema_version: SNAPSHOT_VERSION + 1 })).toBe('newer');
    expect(checkVersion({ schema_version: 0 })).toBe('invalid');
  });

  it('backs off from 1 s to 30 s', () => {
    expect([0, 1, 2, 3, 4, 5, 10].map(reconnectDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe('formatting, slot display and filament chips', () => {
  it('formats durations, seconds, grams, temperatures, percentages and clocks', () => {
    expect([0, 45, 60, 80].map(formatDuration)).toEqual(['0 min', '45 min', '1 h', '1 h 20 min']);
    expect(formatSeconds(30)).toBe('< 1 min');
    expect(formatSeconds(7500)).toBe('2 h 5 min');
    expect(formatSeconds(null)).toBeNull();
    expect(formatGrams(38.4, 'de')).toBe('38 g');
    expect(formatGrams(4.25, 'de')).toBe('4,3 g');
    expect(formatGrams(4.25, 'en')).toBe('4.3 g');
    expect(formatGrams(null, 'en')).toBeNull();
    expect(formatTemperature({ current: 244.6, target: 245 })).toBe('245 / 245 °C');
    expect(formatTemperature({ current: 23.2, target: 0 })).toBe('23 °C');
    expect(formatTemperature({ current: null, target: 0 })).toBeNull();
    expect(formatPercent(64, 'de')).toBe('64 %');

    const now = new Date('2026-12-17T10:00:00Z');
    expect(formatClock('2026-12-17T14:35:00Z', now, 'de', 'UTC')).toBe('14:35');
    expect(formatClock('2026-12-20T14:35:00Z', now, 'de', 'UTC')).toBe('20.12. 14:35');
    expect(expectedEnd('2026-12-17T12:00:00Z', 80)?.toISOString()).toBe('2026-12-17T13:20:00.000Z');
  });

  it('labels standard AMS, AMS HT and mapping targets cleanly', () => {
    expect(slotLabel(0, 0)).toBe('A1');
    expect(slotLabel(1, 3)).toBe('B4');
    expect(slotLabel(128, 0)).toBe('HT1');
    expect(slotLabel(129, 0)).toBe('HT2');
    expect(unitLabel(0, 1, TEXTS.de)).toBe('AMS');
    expect(unitLabel(0, 2, TEXTS.de)).toBe('AMS 1');
    expect(unitLabel(128, 2, TEXTS.de)).toBe('HT 1');
    expect(formatMappingTarget({ ams_id: 0, slot_id: 2 }, TEXTS.de)).toBe('A3');
    expect(formatMappingTarget({ ams_id: 128, slot_id: 0 }, TEXTS.de)).toBe('HT1');
    expect(formatMappingTarget({ ams_id: 255, slot_id: 0 }, TEXTS.de)).toBe('Ext');
    expect(formatMappingTarget({ ams_id: 255, slot_id: 255 }, TEXTS.de)).toBeNull();
  });

  it('validates colours and detects dark spools for rim contrast', () => {
    expect(cssColor('#1A1A1A')).toBe('#1A1A1A');
    expect(cssColor('#FFAA00FF')).toBe('#FFAA00FF');
    expect(cssColor('javascript:alert(1)')).toBeNull();
    expect(isDarkColor('#1A1A1A')).toBe(true);
    expect(isDarkColor('#FFFFFF')).toBe(false);
    expect(isDarkColor('#F57C00')).toBe(false);
    expect(isDarkColor(null)).toBe(false);
  });

  it('derives printer name, job display name, plate names, duration and AMS slot details', () => {
    expect(
      printerDisplayName({
        firmware: { modules: [{ name: 'ota', product: 'Bambu Lab P2S', version: '01.03' }] },
      }),
    ).toBe('P2S');
    expect(printerDisplayName({})).toBe('bonzai');

    expect(jobDisplayName({ filename: 'bracket.gcode.3mf', plate: 1 }, TEXTS.de)).toBe('bracket');
    expect(jobDisplayName({ filename: 'bracket.gcode.3mf', plate: 2 }, TEXTS.de)).toBe('bracket · Platte 2');
    expect(jobDisplayName({ filename: 'part.3mf', plate: 3 }, TEXTS.en)).toBe('part · Plate 3');

    expect(plateTypeName('textured_plate', TEXTS.de, false)).toBe('Strukturierte PEI-Platte');
    expect(plateTypeName('textured_plate', TEXTS.de, true)).toBe('Texturiertes PEI');
    expect(plateTypeName('future_plate', TEXTS.de, true)).toBe('future_plate');
    expect(plateTypeName(null, TEXTS.de, true)).toBeNull();

    expect(
      actualPrintDurationSeconds({
        started_at: '2026-12-17T10:00:00Z',
        finished_at: '2026-12-17T11:30:00Z',
        estimated_time_s: 3600,
      }),
    ).toBe(5400);
    expect(
      actualPrintDurationSeconds({
        started_at: '2026-12-17T10:00:00Z',
        finished_at: '2026-12-17T10:00:00Z',
        estimated_time_s: 3600,
      }),
    ).toBe(3600);
    expect(actualPrintDurationSeconds({ started_at: null, finished_at: null, estimated_time_s: 3600 })).toBe(
      3600,
    );

    expect(
      slotDisplayLines(
        {
          material: 'PETG',
          name: 'PETG Schwarz',
          remain_percent: 93,
          bambu_spool: true,
          filament_id: 'GFG00',
        },
        TEXTS.de,
        'de',
      ),
    ).toEqual({
      title: 'PETG Schwarz',
      meta: 'Bambu RFID · GFG00',
      remainPercent: 93,
      remainText: '93 %',
      low: false,
    });
    expect(
      slotDisplayLines(
        {
          material: 'PLA',
          name: 'PLA Orange',
          remain_percent: 16,
          bambu_spool: false,
          filament_id: null,
        },
        TEXTS.de,
        'de',
      ),
    ).toEqual({
      title: 'PLA Orange',
      meta: 'Drittanbieter',
      remainPercent: 16,
      remainText: '16 %',
      low: true,
    });
    expect(
      slotDisplayLines(
        {
          material: 'PETG',
          name: 'Galaxy Black',
          remain_percent: null,
          bambu_spool: null,
          filament_id: null,
        },
        TEXTS.de,
        'de',
      ),
    ).toEqual({
      title: 'Galaxy Black',
      meta: 'PETG',
      remainPercent: null,
      remainText: null,
      low: false,
    });
  });

  it('builds filament mapping chips for used filaments and skips unused 0 g slots', () => {
    const chips = jobFilamentChips(
      {
        filaments: [
          { id: 1, type: 'PLA', color_hex: '#FFFFFF', used_grams: 38, used_meters: 12 },
          { id: 2, type: 'PETG', color_hex: '#1A1A1A', used_grams: 0, used_meters: 0 },
          { id: 3, type: 'PLA', color_hex: '#FFAA00', used_grams: 5.5, used_meters: 2 },
        ],
        preflight_result: {
          print_mapping: {
            use_ams: true,
            ams_mapping: [1, -1, 2],
            ams_mapping2: [
              { ams_id: 0, slot_id: 1 },
              { ams_id: 255, slot_id: 255 },
              { ams_id: 0, slot_id: 2 },
            ],
          },
        },
      },
      TEXTS.de,
      'de',
    );
    expect(chips).toEqual([
      { material: 'PLA', colorHex: '#FFFFFF', grams: '38 g', slot: 'A2' },
      { material: 'PLA', colorHex: '#FFAA00', grams: '5,5 g', slot: 'A3' },
    ]);
  });
});

describe('panel mode derivation and queue selectors', () => {
  const baseSnapshot = (overrides: Record<string, unknown> = {}) => ({
    schema_version: 1,
    connection: { reachable: true, since: '2026-12-17T10:00:00Z', last_report_at: '2026-12-17T10:01:00Z' },
    state: 'idle',
    plate: { state: 'clear', since: '2026-12-17T10:00:00Z', type: 'textured_plate' },
    ...overrides,
  });

  it('derives loading, offline, printing, plate_clearance and idle safely', () => {
    expect(derivePanelMode(null, null)).toBe('loading');
    expect(derivePanelMode(baseSnapshot({ connection: { reachable: false } }), null)).toBe('offline');
    expect(derivePanelMode(baseSnapshot({ state: 'unknown' }), null)).toBe('offline');

    for (const state of ['preparing', 'printing', 'paused']) {
      expect(derivePanelMode(baseSnapshot({ state }), null), state).toBe('printing');
    }

    for (const status of ['UPLOADING', 'STARTING']) {
      expect(
        derivePanelMode(baseSnapshot({ state: 'idle', plate: { state: 'occupied' } }), {
          plate: { state: 'occupied' },
          jobs: [{ id: 1, status }],
        }),
        status,
      ).toBe('printing');
    }

    expect(
      derivePanelMode(baseSnapshot({ state: 'finished', plate: { state: 'occupied' } }), {
        plate: { state: 'occupied' },
        jobs: [],
      }),
    ).toBe('plate_clearance');
    expect(
      derivePanelMode(baseSnapshot({ state: 'idle', plate: { state: 'unknown' } }), {
        plate: { state: 'unknown' },
        jobs: [],
      }),
    ).toBe('plate_clearance');
    expect(
      derivePanelMode(baseSnapshot({ state: 'idle', plate: { state: 'clear' } }), {
        plate: { state: 'clear' },
        jobs: [],
      }),
    ).toBe('idle');
  });

  it('selects active, next, willStartAfterConfirm and last jobs in the right priority', () => {
    const queue = {
      plate: { state: 'occupied', last_job_id: 9 },
      jobs: [
        { id: 1, status: 'QUEUED', queue_position: 1, on_hold: true, preflight: 'passed' },
        { id: 2, status: 'QUEUED', queue_position: 2, on_hold: false, preflight: 'passed' },
        { id: 3, status: 'QUEUED', queue_position: 3, on_hold: false, preflight: 'passed' },
        { id: 9, status: 'COMPLETED', queue_position: null, on_hold: false, preflight: 'passed' },
      ],
    };

    expect(selectActiveJob(queue)).toBeNull();
    expect(selectQueuedJobs(queue).map((j) => j.id)).toEqual([1, 2, 3]);
    expect(selectNextJob(queue)?.id).toBe(2);
    expect(willStartAfterConfirm(queue)?.id).toBe(2);
    expect(selectLastJob(queue)?.id).toBe(9);
  });

  it('finds the active filament from AMS or external spool', () => {
    expect(
      activeFilamentInfo(
        {
          ams: [{ id: 0, trays: [{ slot: 2, material: 'PETG', color_hex: '#1A1A1A', in_use: true }] }],
          external_spool: { in_use: false },
        },
        TEXTS.de,
      ),
    ).toEqual({ slot: 'A3', material: 'PETG', colorHex: '#1A1A1A' });

    expect(
      activeFilamentInfo(
        {
          ams: [],
          external_spool: { material: 'TPU', color_hex: '#FF0000', in_use: true },
        },
        TEXTS.de,
      ),
    ).toEqual({ slot: 'Ext', material: 'TPU', colorHex: '#FF0000' });
  });

  it('summarizes passed and blocked preflight results concisely', () => {
    const passed = summarizePreflightChecks(
      {
        plate_type: 'textured_plate',
        filaments: [{ id: 1, type: 'PLA', color_hex: '#FFFFFF' }],
        preflight_result: {
          status: 'passed',
          blockers: [],
          warnings: [{ code: 'color_mismatch', message: 'Farbe weicht ab.' }],
          print_mapping: { use_ams: true, ams_mapping: [1], ams_mapping2: [{ ams_id: 0, slot_id: 1 }] },
        },
      },
      'textured_plate',
      TEXTS.de,
    );
    expect(passed).toEqual([
      { tone: 'pass', text: 'Drucker und Düse passen', colorHex: null },
      { tone: 'pass', text: 'Platte: Texturiertes PEI', colorHex: null },
      { tone: 'pass', text: 'PLA → A2', colorHex: '#FFFFFF' },
      { tone: 'warn', text: 'Farbe weicht ab.', colorHex: null },
    ]);

    const blocked = summarizePreflightChecks(
      {
        preflight_result: {
          status: 'blocked',
          blockers: [
            { code: 'a', message: 'Blocker 1' },
            { code: 'b', message: 'Blocker 2' },
            { code: 'c', message: 'Blocker 3' },
            { code: 'd', message: 'Blocker 4' },
            { code: 'e', message: 'Blocker 5' },
          ],
          warnings: [],
          print_mapping: null,
        },
      },
      null,
      TEXTS.en,
    );
    expect(blocked).toEqual([
      { tone: 'fail', text: 'Blocker 1', colorHex: null },
      { tone: 'fail', text: 'Blocker 2', colorHex: null },
      { tone: 'fail', text: 'Blocker 3', colorHex: null },
      { tone: 'fail', text: 'Blocker 4', colorHex: null },
      { tone: 'fail', text: '+1 more', colorHex: null },
    ]);
  });

  it('formats Bambu print_error codes and describes ignorable build-plate warnings in EN and DE', () => {
    expect(formatPrintErrorCode(PRINT_ERROR_PLATE_MISMATCH)).toBe('0500-8051');
    expect(formatPrintErrorCode(PRINT_ERROR_PLATE_MARKER_MISSING)).toBe('0500-8062');
    expect(formatPrintErrorCode(0)).toBeNull();
    expect(formatPrintErrorCode(null)).toBeNull();

    // Non-paused or error-free snapshots return null.
    expect(
      describePrintWarning({ state: 'printing', print_error: PRINT_ERROR_PLATE_MISMATCH }, TEXTS.en),
    ).toBeNull();
    expect(describePrintWarning({ state: 'paused', print_error: null }, TEXTS.en)).toBeNull();
    expect(describePrintWarning({ state: 'paused', print_error: 0 }, TEXTS.en)).toBeNull();

    // 0500-8051 mismatch with detected plate (ignorable)
    const mismatchDe = describePrintWarning(
      { state: 'paused', print_error: PRINT_ERROR_PLATE_MISMATCH, detected_plate_type: 'eng_plate' },
      TEXTS.de,
    );
    expect(mismatchDe).toEqual({
      codeText: '0500-8051',
      text: 'Platte passt nicht (0500-8051): erkannt Engineering. Platte wechseln und fortsetzen, oder ignorieren.',
      ignorable: true,
    });
    const mismatchEnNoPlate = describePrintWarning(
      { state: 'paused', print_error: PRINT_ERROR_PLATE_MISMATCH, detected_plate_type: null },
      TEXTS.en,
    );
    expect(mismatchEnNoPlate).toEqual({
      codeText: '0500-8051',
      text: 'Build plate mismatch (0500-8051). Swap plate and resume, or ignore.',
      ignorable: true,
    });

    // 0500-8062 marker missing (ignorable)
    expect(
      describePrintWarning(
        { state: 'paused', print_error: PRINT_ERROR_PLATE_MARKER_MISSING, detected_plate_type: null },
        TEXTS.de,
      ),
    ).toEqual({
      codeText: '0500-8062',
      text: 'Plattenmarker nicht erkannt (0500-8062). Platte prüfen und fortsetzen, oder ignorieren.',
      ignorable: true,
    });

    // Other paused warning codes are shown but not marked ignorable.
    expect(describePrintWarning({ state: 'paused', print_error: 0x0500_0001 }, TEXTS.en)).toEqual({
      codeText: '0500-0001',
      text: 'Paused with warning 0500-0001.',
      ignorable: false,
    });
  });
});
