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
  EXTERNAL_AMS_ID,
  EXTERNAL_TRAY_ID,
  extruderLoaded,
  filterCandidates,
  findSlot,
  formatClock,
  formatDuration,
  formatElapsed,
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
  kProfileLabel,
  kProfileOutcome,
  LOW_FILL_PERCENT,
  materialChips,
  materialFamily,
  normalMaterial,
  parseLiveMessage,
  pickIdleTimeouts,
  pickLanguage,
  PLATE_TYPES as PANEL_PLATE_TYPES,
  plateTypeName,
  PRINT_ERROR_PLATE_MARKER_MISSING,
  PRINT_ERROR_PLATE_MISMATCH,
  printActive,
  printerDisplayName,
  reconnectDelay,
  releaseReasonText,
  rereadOutcome,
  selectActiveJob,
  selectLastJob,
  selectNextJob,
  selectQueuedJobs,
  SILENCE_MS,
  slotActions,
  slotCode,
  slotDisplayLines,
  slotFeederActions,
  slotLabel,
  slotReasonText,
  slotSpoolView,
  SNAPSHOT_VERSION,
  spoolCandidates,
  spoolFill,
  spoolMissing,
  summarizePreflightChecks,
  TRAY_READY,
  TEXTS,
  unitLabel,
  WARM_BED_C,
  willStartAfterConfirm,
  type PanelSlot,
  type PanelSpool,
} from '../public/panel/logic.js';
import {
  HOLD_REASONS,
  JOB_STATUSES,
  PLATE_STATES,
  PREFLIGHT_STATES,
  WAIT_REASONS,
} from '../src/services/queue/machine.ts';
import {
  EXTERNAL_AMS_ID as BRIDGE_EXTERNAL_AMS_ID,
  EXTERNAL_TRAY_ID as BRIDGE_EXTERNAL_TRAY_ID,
  TRAY_READY as BRIDGE_TRAY_READY,
} from '../src/services/printer/model.ts';
import { PLATE_TYPES } from '../src/shared/plate.ts';
import { SLOT_RELEASE_REASONS } from '../src/shared/slots.ts';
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
    expect(parseLiveMessage('{"type":"slots","event":null,"slots":[{"ams_id":0}]}')).toEqual({
      type: 'slots',
      slots: [{ ams_id: 0 }],
      event: null,
    });
    expect(
      parseLiveMessage('{"type":"slots","event":{"kind":"released","reason":"removed"},"slots":[]}'),
    ).toEqual({ type: 'slots', slots: [], event: { kind: 'released', reason: 'removed' } });
    expect(parseLiveMessage('{"type":"slots","slots":null}')).toEqual({ type: 'invalid' });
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
    expect(printerDisplayName({})).toBe('bruno');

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

describe('the spools in the slots (AP-33)', () => {
  const t = TEXTS.en as Parameters<typeof slotCode>[2];
  const spool = (id: number, name: string, material: string | null, extra: Partial<PanelSpool> = {}) =>
    ({
      id,
      name,
      material,
      color_hex: '#112233',
      maker: 'Maker',
      quantity_g: 500,
      nominal_weight_g: 1000,
      bambu_tray_uuid: null,
      filament_id: 'GFL99',
      ...extra,
    }) as PanelSpool;
  const slot = (extra: Partial<PanelSlot> = {}): PanelSlot => ({
    ams_id: 0,
    tray_id: 1,
    external: false,
    present: true,
    state: TRAY_READY,
    in_use: false,
    reported: { tray_type: 'PETG', bambu: false, tray_uuid: null, cali_idx: -1 },
    assignment: null,
    spool: null,
    unknown_bambu_spool: false,
    ...extra,
  });
  const ready = { slotsAvailable: true, reachable: true, appConfigured: true };

  it('match the bridge: the external holder, the ready state and every release reason (and `replaced`)', () => {
    expect(EXTERNAL_AMS_ID).toBe(BRIDGE_EXTERNAL_AMS_ID);
    expect(EXTERNAL_TRAY_ID).toBe(BRIDGE_EXTERNAL_TRAY_ID);
    expect(TRAY_READY).toBe(BRIDGE_TRAY_READY);
    for (const lang of ['en', 'de'] as const) {
      const texts = TEXTS[lang];
      for (const reason of [...SLOT_RELEASE_REASONS, 'replaced']) {
        expect(Object.keys(texts.releaseReasons as object), `${lang} ${reason}`).toContain(reason);
      }
      expect(Object.keys(texts.kReasons as object).sort()).toEqual(['ambiguous', 'none']);
    }
    expect(releaseReasonText('removed', t)).toBe('Slot reported empty: assignment removed.');
    expect(releaseReasonText('future_reason', t)).toBe('Assignment removed.');
  });

  it('find a slot, name it and normalise materials as the bridge writes them', () => {
    const slots = [slot(), slot({ ams_id: 255, tray_id: 254, external: true })];
    expect(findSlot(slots, 0, 1)).toBe(slots[0]);
    expect(findSlot(slots, 0, 2)).toBeNull();
    expect(findSlot(null, 0, 1)).toBeNull();
    expect(slotCode(0, 1, t)).toBe('A2');
    expect(slotCode(255, 254, t)).toBe('Ext');
    expect(normalMaterial(' pla-cf ')).toBe('PLA-CF');
    expect(materialFamily('PLA-CF')).toBe('PLA');
    expect(materialFamily('PA6-CF')).toBe('PA');
    expect(materialFamily(null)).toBe('');
  });

  it('show the fill level from quantity and nominal weight, low at 20 %', () => {
    expect(spoolFill({ quantity_g: 800, nominal_weight_g: 1000 }, 'de')).toEqual({
      grams: '800 g',
      total: '1.000 g',
      percent: 80,
      low: false,
    });
    expect(spoolFill({ quantity_g: 200, nominal_weight_g: 1000 }, 'en')?.low).toBe(true);
    expect(LOW_FILL_PERCENT).toBe(20);
    expect(spoolFill({ quantity_g: 1200, nominal_weight_g: 1000 }, 'en')?.percent).toBe(100);
    expect(spoolFill({ quantity_g: 300, nominal_weight_g: null }, 'en')).toEqual({
      grams: '300 g',
      total: null,
      percent: null,
      low: false,
    });
    expect(spoolFill(null, 'en')).toBeNull();
  });

  it('name what a spool lacks for writing a slot', () => {
    expect(spoolMissing(spool(1, 'ok', 'PLA'))).toEqual([]);
    expect(spoolMissing(spool(1, 'bare', ' ', { filament_id: null, color_hex: null }))).toEqual([
      'material',
      'filament_id',
      'color',
    ]);
    expect(spoolMissing(spool(1, 'short colour', 'PLA', { color_hex: '#FFF' }))).toEqual(['color']);
  });

  describe('offer the actions the bridge allows', () => {
    it('assigns a ready AMS slot and releases an assigned one', () => {
      expect(slotActions(slot(), ready)).toEqual({
        primary: 'assign',
        enabled: true,
        reason: null,
        release: false,
      });
      const assigned = slot({ assignment: { spool_id: 2, source: 'manual', cali_idx: 1 } });
      expect(slotActions(assigned, ready).release).toBe(true);
    });

    it.each([
      ['the slot feeding the printer', { in_use: true }, 'in_use'],
      ['an empty slot', { present: false, state: 10 }, 'empty'],
      ['a slot the AMS still reads', { state: 5 }, 'reading'],
      [
        'a ready slot without tag fields',
        { reported: { tray_type: 'PLA', bambu: null, tray_uuid: null, cali_idx: -1 } },
        'reading',
      ],
      ['a slot the printer does not report', { reported: null }, 'not_reported'],
    ] as const)('refuses %s', (_name, change, reason) => {
      expect(slotActions(slot(change as Partial<PanelSlot>), ready)).toMatchObject({
        enabled: false,
        reason,
      });
    });

    it('refuses without the printer, the app access or the slot assignment, but still releases', () => {
      const assigned = slot({ assignment: { spool_id: 2, source: 'manual', cali_idx: 1 } });
      expect(slotActions(assigned, { ...ready, reachable: false })).toEqual({
        primary: 'assign',
        enabled: false,
        reason: 'printer_offline',
        release: true,
      });
      expect(slotActions(slot(), { ...ready, appConfigured: false }).reason).toBe('app_off');
      expect(slotActions(slot(), { ...ready, appConfigured: null }).enabled).toBe(true);
      expect(slotActions(slot(), { ...ready, slotsAvailable: false })).toMatchObject({
        enabled: false,
        reason: 'slots_off',
      });
      expect(slotActions(null, ready).primary).toBeNull();
    });

    it('treats the external holder without sensor checks, but not while it feeds', () => {
      const external = slot({ ams_id: 255, tray_id: 254, external: true, present: null, state: null });
      expect(slotActions(external, ready).enabled).toBe(true);
      expect(slotActions({ ...external, in_use: true }, ready).reason).toBe('in_use');
    });

    it('links an unknown Bambu spool (even without the printer) and offers nothing for a known one', () => {
      const bambu = { tray_type: 'PLA', bambu: true, tray_uuid: 'AB'.repeat(16), cali_idx: -1 };
      const unknown = slot({ reported: bambu, unknown_bambu_spool: true });
      expect(slotActions(unknown, ready)).toMatchObject({ primary: 'link', enabled: true });
      expect(slotActions(unknown, { ...ready, reachable: false }).enabled).toBe(true);
      expect(slotActions(unknown, { ...ready, appConfigured: false }).reason).toBe('app_off');
      const known = slot({
        reported: bambu,
        in_use: true,
        assignment: { spool_id: 1, source: 'bambu', cali_idx: null },
      });
      expect(slotActions(known, ready)).toEqual({
        primary: null,
        enabled: false,
        reason: null,
        release: true,
      });
      // Not yet assigned by the watcher: the bridge takes only the spool with the slot's ID, never writes it.
      expect(slotActions(slot({ reported: bambu, in_use: true }), ready)).toMatchObject({
        primary: 'assign',
        enabled: true,
      });
      // Not read since it went in: its spool ID may be the spool before, the bridge refuses until a re-read.
      expect(slotActions(slot({ reported: bambu, unverified: true }), ready)).toMatchObject({
        primary: 'assign',
        enabled: false,
        reason: 'unverified',
      });
    });
  });

  describe('offer the feed check and the re-read as the bridge allows them', () => {
    const idle = { ...ready, printing: false, extruderLoaded: false };

    it('reads the print and the loaded extruder from the snapshot', () => {
      expect(printActive({ state: 'paused' })).toBe(true);
      expect(printActive({ state: 'failed' })).toBe(false);
      expect(printActive(null)).toBe(false);
      expect(extruderLoaded({ ams: [{ trays: [{ in_use: false }, { in_use: true }] }] })).toBe(true);
      expect(
        extruderLoaded({ ams: [{ trays: [{ in_use: false }] }], external_spool: { in_use: true } }),
      ).toBe(true);
      expect(extruderLoaded({ ams: [], external_spool: null })).toBe(false);
      expect(extruderLoaded(undefined)).toBe(false);
    });

    it('offers both for a ready AMS slot, never for the external holder', () => {
      expect(slotFeederActions(slot(), idle)).toEqual({
        offered: true,
        check: { enabled: true, reason: null },
        reread: { enabled: true, reason: null },
      });
      const external = slot({ ams_id: 255, tray_id: 254, external: true, present: null, state: null });
      expect(slotFeederActions(external, idle).offered).toBe(false);
      expect(slotFeederActions(null, idle).offered).toBe(false);
    });

    it.each([
      ['without the slot assignment', {}, { slotsAvailable: false }, 'slots_off', 'slots_off'],
      ['without the printer', {}, { reachable: false }, 'printer_offline', 'printer_offline'],
      ['a slot the printer does not report', { reported: null }, {}, 'not_reported', 'not_reported'],
      ['during a print', {}, { printing: true }, 'printing', 'printing'],
      ['an empty slot', { present: false, state: 10 }, {}, 'empty', 'empty'],
      ['the loaded slot', { in_use: true, state: 27 }, { extruderLoaded: true }, 'in_use', 'in_use'],
      ['another slot while one is loaded', {}, { extruderLoaded: true }, null, 'extruder_loaded'],
      ['a slot the AMS still reads', { state: 5 }, {}, 'reading', 'reading'],
    ] as const)('refuses %s', (_name, change, ctx, check, reread) => {
      const actions = slotFeederActions(slot(change as Partial<PanelSlot>), { ...idle, ...ctx });
      expect([actions.check.reason, actions.reread.reason]).toEqual([check, reread]);
      expect([actions.check.enabled, actions.reread.enabled]).toEqual([check === null, reread === null]);
    });

    it('shows one reason: the main action’s first, then the re-read’s, then the feed check’s', () => {
      const loaded = { ...idle, extruderLoaded: true };
      const feeder = slotFeederActions(slot(), loaded);
      expect(slotReasonText(slotActions(slot(), loaded), feeder, t)).toBe(
        'Filament loaded. Unload it to re-read the tag.',
      );
      const offline = { ...idle, reachable: false };
      expect(slotReasonText(slotActions(slot(), offline), slotFeederActions(slot(), offline), t)).toBe(
        'Printer unreachable.',
      );
      expect(slotReasonText(slotActions(slot(), idle), slotFeederActions(slot(), idle), t)).toBeNull();
      const printing = { ...idle, printing: true };
      expect(slotReasonText(slotActions(slot(), printing), slotFeederActions(slot(), printing), t)).toBe(
        'Not while printing.',
      );
    });

    it('counts the elapsed time and words the outcome of a re-read', () => {
      expect(formatElapsed(1_000, 15_900)).toBe('14 s');
      expect(formatElapsed(0, 65_000)).toBe('1:05 min');
      expect(formatElapsed(5_000, 1_000)).toBe('0 s');
      const bambu = { tray_type: 'petg', bambu: true, tray_uuid: 'AB'.repeat(16), remain_percent: 69 };
      expect(rereadOutcome(slot({ reported: bambu }), t, 'en')).toBe('Bambu spool · PETG · 69 % left.');
      expect(rereadOutcome(slot({ reported: { ...bambu, remain_percent: null } }), t, 'en')).toBe(
        'Bambu spool · PETG.',
      );
      expect(rereadOutcome(slot(), t, 'en')).toBe('Third-party spool: no tag. Its settings are kept.');
      expect(rereadOutcome(null, t, 'en')).toBe('AMS has read the slot.');
      const hint = TEXTS.de.progressRereadHint as (elapsed: string) => string;
      expect(hint('3 s')).toBe('Das AMS liest die Spule · 3 s · meist 20 bis 40 s.');
    });
  });

  describe('list the spools of the picker', () => {
    const spools = [
      spool(1, 'PLA White', 'PLA'),
      spool(2, 'PETG Black', 'PETG'),
      spool(3, 'ASA Red', 'ASA', { filament_id: null }),
      spool(4, 'petg Clear', 'petg'),
      spool(5, 'PETG-CF Grey', 'PETG-CF'),
      spool(6, 'Bambu PLA', 'PLA', { bambu_tray_uuid: 'CD'.repeat(16) }),
    ];

    it('puts the reported material first, then its family, then by name; incomplete spools last', () => {
      const slots = [
        slot({ assignment: { spool_id: 2, source: 'manual', cali_idx: 1 } }),
        slot({ tray_id: 3, assignment: { spool_id: 1, source: 'manual', cali_idx: -1 } }),
      ];
      const candidates = spoolCandidates(spools, slots[0], slots, 'assign', t);
      // The Bambu spool (6) is not offered for an AMS slot: the bridge refuses it there by hand.
      expect(candidates.map((c) => c.spool.id)).toEqual([2, 4, 5, 1, 3]);
      expect(candidates.map((c) => c.match)).toEqual([0, 0, 1, 2, 2]);
      expect(candidates[0]).toMatchObject({ current: true, heldBy: null });
      expect(candidates.find((c) => c.spool.id === 1)).toMatchObject({ current: false, heldBy: 'A4' });
      expect(candidates.at(-1)?.missing).toEqual(['filament_id']);
    });

    it('offers only the spool with the Bambu spool ID for a Bambu slot, and unlinked spools for linking', () => {
      const bambu = slot({
        reported: { tray_type: 'PLA', bambu: true, tray_uuid: 'CD'.repeat(16), cali_idx: -1 },
      });
      expect(spoolCandidates(spools, bambu, [], 'assign', t).map((c) => c.spool.id)).toEqual([6]);
      expect(spoolCandidates(spools, bambu, [], 'assign', t)[0]?.missing).toEqual([]);
      const unknown = slot({
        reported: { tray_type: 'PLA', bambu: true, tray_uuid: 'EF'.repeat(16), cali_idx: -1 },
        unknown_bambu_spool: true,
      });
      const linkable = spoolCandidates(spools, unknown, [], 'link', t);
      expect(linkable.map((c) => c.spool.id)).toEqual([1, 3, 2, 4, 5]);
      expect(linkable.every((c) => c.missing.length === 0)).toBe(true);
      const external = slot({ ams_id: 255, tray_id: 254, external: true });
      expect(spoolCandidates(spools, external, [], 'assign', t).map((c) => c.spool.id)).toContain(6);
      expect(spoolCandidates(spools, null, [], 'assign', t)).toEqual([]);
      expect(spoolCandidates(null, unknown, [], 'link', t)).toEqual([]);
    });

    it('builds material chips (reported material and family first) and filters by them', () => {
      const candidates = spoolCandidates(spools, slot(), [], 'assign', t);
      expect(materialChips(candidates, 'petg')).toEqual([
        { material: 'PETG', count: 2 },
        { material: 'PETG-CF', count: 1 },
        { material: 'ASA', count: 1 },
        { material: 'PLA', count: 1 },
      ]);
      expect(filterCandidates(candidates, 'PLA').map((c) => c.spool.id)).toEqual([1]);
      expect(filterCandidates(candidates, null)).toHaveLength(5);
      const unnamed = spoolCandidates([spool(9, 'x', null)], slot(), [], 'assign', t);
      expect(materialChips(unnamed, null)).toEqual([{ material: '', count: 1 }]);
    });
  });

  describe('show a slot', () => {
    const tray = {
      material: 'PETG',
      name: 'Generic PETG',
      color_hex: '#000000FF',
      bambu_spool: false,
      filament_id: 'GFG99',
      remain_percent: 50,
    };

    it('shows the assigned spool with its maker, material, source and grams', () => {
      const view = slotSpoolView(
        slot({
          assignment: { spool_id: 2, source: 'manual', cali_idx: 1 },
          spool: spool(2, 'PETG Black', 'PETG', { color_hex: '#1A1A1A', quantity_g: 930 }),
        }),
        tray,
        t,
        'en',
      );
      expect(view).toMatchObject({
        present: true,
        assigned: true,
        title: 'PETG Black',
        meta: 'Maker · PETG · manual',
        colorHex: '#1A1A1A',
        hints: [],
      });
      expect(view.fill).toMatchObject({ grams: '930 g', percent: 93 });
    });

    it('marks an unassigned loaded slot, an unknown Bambu spool and an unverified slot', () => {
      expect(slotSpoolView(slot(), tray, t, 'en')).toMatchObject({
        assigned: false,
        title: 'Generic PETG',
        fill: null,
        hints: [{ tone: 's-done', text: 'unassigned' }],
      });
      expect(slotSpoolView(slot({ unknown_bambu_spool: true }), tray, t, 'en').hints).toEqual([
        { tone: 's-warn', text: 'new spool' },
      ]);
      expect(
        slotSpoolView(
          slot({
            unverified: true,
            assignment: { spool_id: 2, source: 'manual', cali_idx: 1 },
            spool: spool(2, 'B', 'PETG'),
          }),
          tray,
          t,
          'de',
        ).hints,
      ).toEqual([{ tone: 's-warn', text: 'unverified' }]);
      // Without the slot list (an older bridge): what the printer reports, no hints.
      expect(slotSpoolView(null, tray, t, 'en')).toMatchObject({ title: 'Generic PETG', hints: [] });
    });

    it('shows an empty slot, and the external holder as there while a spool is assigned to it', () => {
      expect(slotSpoolView(slot({ present: false }), { present: false }, t, 'en')).toMatchObject({
        present: false,
        title: 'Empty',
        hints: [],
      });
      const external = slot({
        ams_id: 255,
        tray_id: 254,
        external: true,
        present: null,
        assignment: { spool_id: 2, source: 'manual', cali_idx: -1 },
        spool: spool(2, 'PETG Black', 'PETG'),
      });
      expect(slotSpoolView(external, { present: false }, t, 'en')).toMatchObject({
        present: true,
        title: 'PETG Black',
      });
      // An assignment whose spool left the copy: what the printer reports.
      const orphan = slot({ assignment: { spool_id: 99, source: 'manual', cali_idx: 1 }, spool: null });
      expect(slotSpoolView(orphan, tray, t, 'en')).toMatchObject({
        assigned: true,
        title: 'Generic PETG',
        hints: [],
      });
    });
  });

  it('names the K profile of an assignment', () => {
    const manual = (cali_idx: number | null) => ({ spool_id: 1, source: 'manual', cali_idx });
    expect(kProfileLabel(null, null, t)).toBeNull();
    expect(kProfileLabel({ spool_id: 1, source: 'bambu', cali_idx: null }, null, t)).toBeNull();
    expect(kProfileLabel(manual(null), null, t)).toBe('not selected');
    expect(kProfileLabel(manual(-1), null, t)).toBe('printer default');
    expect(kProfileLabel(manual(1), { cali_idx: 1, name: 'Generic PETG' }, t)).toBe('Generic PETG');
    expect(kProfileLabel(manual(2), { cali_idx: 1, name: 'Generic PETG' }, t)).toBe('profile 2');
  });

  it('describes the K-profile step of an assignment', () => {
    const k = (status: string, extra = {}) => ({
      status,
      cali_idx: 0,
      name: 'Bambu PETG Basic',
      reason: 'matched',
      ...extra,
    });
    expect(kProfileOutcome(k('set'), t)).toEqual({ tone: 'ok', text: 'K profile: Bambu PETG Basic' });
    expect(kProfileOutcome(k('unchanged'), TEXTS.de as typeof t)).toEqual({
      tone: 'ok',
      text: 'K-Profil: Bambu PETG Basic (war gewählt)',
    });
    expect(kProfileOutcome(k('set', { name: null, cali_idx: 3 }), t).text).toBe('K profile: profile 3');
    expect(kProfileOutcome(k('default', { cali_idx: -1, name: null, reason: 'ambiguous' }), t)).toEqual({
      tone: 'muted',
      text: 'K profile: printer default (several profiles fit)',
    });
    expect(kProfileOutcome(k('default', { cali_idx: -1, name: null, reason: null }), t).text).toBe(
      'K profile: printer default',
    );
    expect(kProfileOutcome(k('failed', { cali_idx: null, name: null, reason: null }), t)).toEqual({
      tone: 'warn',
      text: 'K profile could not be selected. The filament values are written.',
    });
    expect(kProfileOutcome(null, t)).toEqual({
      tone: 'muted',
      text: 'Bambu spool: the printer reads its values from the tag.',
    });
  });
});
