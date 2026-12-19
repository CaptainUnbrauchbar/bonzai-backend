import { describe, expect, it } from 'vitest';
import {
  canonicalPrinterModel,
  formatPreflightBlocker,
  formatPreflightWarning,
  preflightInputFingerprint,
  preflightPrinterFromSnapshot,
  runPreflight,
  type PreflightFileInfo,
  type PreflightPrinterInfo,
  type PreflightSnapshot,
} from '../../src/services/preflight/index.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import {
  PREFLIGHT_BLOCKER_CODES,
  PREFLIGHT_BLOCKER_SCOPES,
  PREFLIGHT_WARNING_CODES,
  PREFLIGHT_WARNING_SCOPES,
  PreflightResultSchema,
} from '../../src/shared/preflight.ts';
import { readRecording, recordingFile } from '../printer/recordings.ts';

function okFile(overrides: Partial<PreflightFileInfo> = {}): PreflightFileInfo {
  return {
    printer_model_id: 'N7',
    printer_model: 'Bambu Lab P2S',
    nozzle_diameter: 0.4,
    plate_type: 'textured_plate',
    filaments: [
      {
        id: 1,
        type: 'PETG',
        color_hex: '#FFFFFF',
        tray_info_idx: 'OFu1evlr',
        used_grams: 15,
        used_meters: 5,
      },
    ],
    ...overrides,
  };
}

function okPrinter(overrides: Partial<PreflightPrinterInfo> = {}): PreflightPrinterInfo {
  return {
    reachable: true,
    state: 'idle',
    plate_state: 'clear',
    bed_plate_type: 'textured_plate',
    usb_stick: true,
    printer_model: 'Bambu Lab P2S',
    nozzle_diameter: 0.4,
    ams: [
      {
        id: 0,
        humidity_percent: 18,
        temperature: 24,
        firmware: '05.00.22.22',
        trays: [
          {
            slot: 0,
            present: true,
            material: 'PETG',
            name: 'PETG',
            color_hex: '#FFFFFFFF',
            remain_percent: 80,
            nominal_weight_g: 1000,
            bambu_spool: true,
            in_use: false,
            filament_id: 'GFG03',
          },
        ],
      },
    ],
    external_spool: null,
    ...overrides,
  };
}

describe('canonicalPrinterModel', () => {
  it('matches Bambu model ids and product names to the same canonical key', () => {
    expect(canonicalPrinterModel('N7')).toEqual({ key: 'N7', label: 'Bambu Lab P2S' });
    expect(canonicalPrinterModel(null, 'Bambu Lab P2S')).toEqual({ key: 'N7', label: 'Bambu Lab P2S' });
    expect(canonicalPrinterModel('C12')).toEqual({ key: 'C12', label: 'Bambu Lab P1S' });
    expect(canonicalPrinterModel(null, null)).toBeNull();
  });
});

describe('runPreflight', () => {
  it('passes when every check succeeds and produces a valid PreflightResult', () => {
    const res = runPreflight({ file: okFile(), printer: okPrinter() });

    expect(PreflightResultSchema.parse(res)).toMatchObject({
      status: 'passed',
      blockers: [],
      warnings: [],
      print_mapping: {
        use_ams: true,
        ams_mapping: [0],
        ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
      },
    });
  });

  it.each(['idle', 'finished', 'failed'] as const)('treats printer state %s as ready', (state) => {
    const res = runPreflight({ file: okFile(), printer: okPrinter({ state }) });
    expect(res.status).toBe('passed');
  });

  it.each(['preparing', 'printing', 'paused'] as const)('blocks printer state %s as busy', (state) => {
    const res = runPreflight({ file: okFile(), printer: okPrinter({ state }) });
    expect(res.status).toBe('blocked');
    expect(res.blockers).toEqual([{ code: 'printer_busy', scope: 'moment', actual: state }]);
  });

  it('blocks when printer is unreachable, busy or in an unknown state', () => {
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ reachable: false }) }).blockers.map((b) => b.code),
    ).toEqual(['printer_unreachable']);
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ state: 'printing' }) }).blockers.map((b) => b.code),
    ).toEqual(['printer_busy']);
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ state: 'unknown' }) }).blockers.map((b) => b.code),
    ).toEqual(['printer_state_unknown']);
  });

  it('enforces the plate safety rule: never passes unless plate_state is clear', () => {
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ plate_state: 'unknown' }) }).blockers.map(
        (b) => b.code,
      ),
    ).toEqual(['plate_not_confirmed']);
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ plate_state: 'occupied' }) }).blockers.map(
        (b) => b.code,
      ),
    ).toEqual(['plate_occupied']);
  });

  it('blocks when USB stick is missing or unknown (addition 2)', () => {
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ usb_stick: false }) }).blockers.map((b) => b.code),
    ).toEqual(['usb_stick_missing']);
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ usb_stick: null }) }).blockers.map((b) => b.code),
    ).toEqual(['usb_stick_unknown']);
  });

  it('blocks on printer model mismatch or missing model info', () => {
    const mismatch = runPreflight({
      file: okFile({ printer_model_id: 'C12', printer_model: 'Bambu Lab P1S' }),
      printer: okPrinter(),
    });
    expect(mismatch.blockers).toEqual([
      { code: 'printer_model_mismatch', scope: 'job', expected: 'Bambu Lab P1S', actual: 'Bambu Lab P2S' },
    ]);

    // CLI file with empty printer_model_id but valid printer_model name still matches P2S.
    const cliNameOnly = runPreflight({
      file: okFile({ printer_model_id: null, printer_model: 'Bambu Lab P2S' }),
      printer: okPrinter(),
    });
    expect(cliNameOnly.status).toBe('passed');

    expect(
      runPreflight({
        file: okFile({ printer_model_id: null, printer_model: null }),
        printer: okPrinter(),
      }).blockers.map((b) => b.code),
    ).toEqual(['printer_model_unknown_in_file']);
  });

  it('blocks on nozzle mismatch or missing nozzle info', () => {
    const mismatch = runPreflight({
      file: okFile({ nozzle_diameter: 0.6 }),
      printer: okPrinter({ nozzle_diameter: 0.4 }),
    });
    expect(mismatch.blockers).toEqual([
      { code: 'nozzle_mismatch', scope: 'job', expected: '0.6', actual: '0.4' },
    ]);
    expect(
      runPreflight({ file: okFile({ nozzle_diameter: null }), printer: okPrinter() }).blockers.map(
        (b) => b.code,
      ),
    ).toEqual(['nozzle_unknown_in_file']);
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ nozzle_diameter: null }) }).blockers.map(
        (b) => b.code,
      ),
    ).toEqual(['nozzle_unknown_on_printer']);
  });

  it('blocks when bed plate type is unset, unknown in file, or mismatches (addition 20, B16)', () => {
    expect(
      runPreflight({ file: okFile(), printer: okPrinter({ bed_plate_type: null }) }).blockers.map(
        (b) => b.code,
      ),
    ).toEqual(['bed_plate_type_unset']);

    expect(
      runPreflight({ file: okFile({ plate_type: null }), printer: okPrinter() }).blockers.map((b) => b.code),
    ).toEqual(['file_plate_type_unknown']);

    const mismatch = runPreflight({
      file: okFile({ plate_type: 'Cool Plate (SuperTack)' }),
      printer: okPrinter({ bed_plate_type: 'textured_plate' }),
    });
    expect(mismatch.blockers).toEqual([
      { code: 'plate_type_mismatch', scope: 'job', expected: 'supertack_plate', actual: 'textured_plate' },
    ]);
  });

  describe('phases: release checks the job, start checks the job and the moment', () => {
    const duringPrint = okPrinter({ state: 'printing', plate_state: 'occupied' });

    it('passes a compatible job in phase release while another one prints, and blocks it in phase start', () => {
      const release = runPreflight({ file: okFile(), printer: duringPrint }, { phase: 'release' });
      expect(PreflightResultSchema.parse(release)).toMatchObject({
        phase: 'release',
        status: 'passed',
        blockers: [],
        print_mapping: { use_ams: true, ams_mapping: [0] },
      });

      const start = runPreflight({ file: okFile(), printer: duringPrint }, { phase: 'start' });
      expect(start.phase).toBe('start');
      expect(start.status).toBe('blocked');
      expect(start.blockers).toEqual([
        { code: 'printer_busy', scope: 'moment', actual: 'printing' },
        { code: 'plate_occupied', scope: 'moment' },
      ]);
    });

    it('blocks an incompatible job in phase release on its job-scope blockers only', () => {
      const res = runPreflight(
        { file: okFile({ nozzle_diameter: 0.6 }), printer: okPrinter({ ...duringPrint, usb_stick: false }) },
        { phase: 'release' },
      );
      expect(res.status).toBe('blocked');
      expect(res.blockers).toEqual([
        { code: 'nozzle_mismatch', scope: 'job', expected: '0.6', actual: '0.4' },
      ]);
    });

    it('runs every check when no phase is given', () => {
      const res = runPreflight({ file: okFile(), printer: duringPrint });
      expect(res.phase).toBe('start');
      expect(res.blockers.map((b) => b.code)).toEqual(['printer_busy', 'plate_occupied']);
    });

    it('leaves moment-scope warnings out of phase release', () => {
      const input = {
        file: okFile(),
        printer: okPrinter({
          ams: [],
          external_spool: {
            present: null,
            material: 'PETG',
            name: 'PETG',
            color_hex: '#FFFFFFFF',
            remain_percent: null,
            bambu_spool: false,
            in_use: false,
            filament_id: null,
          },
        }),
        overrides: [{ filament_id: 1, target: { kind: 'external' as const } }],
      };
      expect(runPreflight(input, { phase: 'release' }).warnings).toEqual([]);
      expect(runPreflight(input, { phase: 'start' }).warnings).toEqual([
        { code: 'external_spool_unverified', scope: 'moment', filament_id: 1, target: { kind: 'external' } },
      ]);
    });
  });

  it("follows the owner's two examples: green on green passes silently, blue on white warns that it differs strongly", () => {
    const withColours = (fileColour: string, slotColour: string) =>
      runPreflight({
        file: okFile({
          filaments: [
            {
              id: 1,
              type: 'PETG',
              color_hex: fileColour,
              tray_info_idx: 'OFx',
              used_grams: 15,
              used_meters: 5,
            },
          ],
        }),
        printer: okPrinter({
          ams: [
            { ...okPrinter().ams[0]!, trays: [{ ...okPrinter().ams[0]!.trays[0]!, color_hex: slotColour }] },
          ],
        }),
      });

    const green = withColours('#00AE42', '#1F6C3FFF');
    expect(green.status).toBe('passed');
    expect(green.warnings).toEqual([]);

    const blue = withColours('#0000FF', '#FFFFFFFF');
    expect(blue.status).toBe('passed');
    expect(blue.warnings.map((w) => w.code)).toEqual(['color_mismatch']);
    const [warning] = blue.warnings;
    expect(formatPreflightWarning(warning!, API_MESSAGES.en)).toBe(
      'Filament 1 asks for #0000FF, but the chosen slot has #FFFFFF, a clearly different colour.',
    );
    expect(formatPreflightWarning(warning!, API_MESSAGES.de)).toBe(
      'Filament 1 verlangt #0000FF, im gewählten Slot liegt aber #FFFFFF, eine deutlich andere Farbe.',
    );
  });

  it('names the plates and writes decimals per language in its messages', () => {
    const mismatch = {
      code: 'plate_type_mismatch',
      scope: 'job',
      expected: 'textured_plate',
      actual: 'eng_plate',
    } as const;
    expect(formatPreflightBlocker(mismatch, API_MESSAGES.de)).toBe(
      'Diese Datei braucht die Platte Textured PEI Plate, eingelegt ist aber Engineering Plate.',
    );
    expect(formatPreflightBlocker(mismatch, API_MESSAGES.en)).toBe(
      'This file requires plate Textured PEI Plate, but Engineering Plate is set on the bed.',
    );
    const nozzle = { code: 'nozzle_mismatch', scope: 'job', expected: '0.4', actual: '0.6' } as const;
    expect(formatPreflightBlocker(nozzle, API_MESSAGES.de)).toBe(
      'Diese Datei braucht eine 0,4-mm-Düse, eingesetzt ist aber 0,6 mm.',
    );
    expect(formatPreflightBlocker(nozzle, API_MESSAGES.en)).toBe(
      'This file requires a 0.4 mm nozzle, but the printer has 0.6 mm.',
    );
  });

  it('has a text in both languages and a scope for every blocker and warning code', () => {
    for (const code of PREFLIGHT_BLOCKER_CODES) {
      const blocker = { code, scope: PREFLIGHT_BLOCKER_SCOPES[code], filament_id: 1 };
      expect(formatPreflightBlocker(blocker, API_MESSAGES.en).trim()).not.toBe('');
      expect(formatPreflightBlocker(blocker, API_MESSAGES.de).trim()).not.toBe('');
    }
    for (const code of PREFLIGHT_WARNING_CODES) {
      const warning = { code, scope: PREFLIGHT_WARNING_SCOPES[code], filament_id: 1 };
      expect(formatPreflightWarning(warning, API_MESSAGES.en).trim()).not.toBe('');
      expect(formatPreflightWarning(warning, API_MESSAGES.de).trim()).not.toBe('');
    }
  });

  it('formats every blocker and warning in both English and German', () => {
    const res = runPreflight({
      file: okFile({
        printer_model_id: 'C12',
        printer_model: 'Bambu Lab P1S',
        nozzle_diameter: 0.6,
        plate_type: 'cool_plate',
        filaments: [
          {
            id: 1,
            type: 'PETG',
            color_hex: '#FF0000',
            tray_info_idx: 'OFx',
            used_grams: 900,
            used_meters: 300,
          },
        ],
      }),
      printer: okPrinter({
        plate_state: 'occupied',
        usb_stick: false,
        bed_plate_type: 'textured_plate',
      }),
    });

    expect(res.status).toBe('blocked');
    expect(res.blockers.length).toBeGreaterThanOrEqual(5);
    expect(res.warnings.length).toBe(2);

    for (const blocker of res.blockers) {
      expect(formatPreflightBlocker(blocker, API_MESSAGES.en).trim()).not.toBe('');
      expect(formatPreflightBlocker(blocker, API_MESSAGES.de).trim()).not.toBe('');
    }
    for (const warning of res.warnings) {
      expect(formatPreflightWarning(warning, API_MESSAGES.en).trim()).not.toBe('');
      expect(formatPreflightWarning(warning, API_MESSAGES.de).trim()).not.toBe('');
    }
  });

  it('works directly with a snapshot decoded from the real P2S recordings (get-version + session)', () => {
    const store = createPrinterStateStore({ kind: 'replay', startedAt: '2026-12-16T22:10:00Z' });
    store.handle({ type: 'connected', at: '2026-12-16T22:10:01Z' });
    for (const label of ['send-get-version', 'session']) {
      for (const line of readRecording(recordingFile(label))) {
        if (line.topic.endsWith('/report')) {
          store.handle({ type: 'message', at: line.t, payload: line.payload });
        }
      }
    }

    const printerSvc = createPrinterService({
      source: store,
      plate: () => ({ state: 'clear', since: '2026-12-16T22:10:20Z', type: 'textured_plate' }),
      now: () => '2026-12-16T22:10:20Z',
    });
    const snapshot = printerSvc.snapshot();

    // Real P2S recording reports Bambu Lab P2S in ota.product and nozzle_diameter 0.4.
    expect(snapshot.nozzle_diameter).toBe(0.4);
    const printerInfo = preflightPrinterFromSnapshot(snapshot);
    expect(printerInfo.printer_model).toBe('Bambu Lab P2S');
    expect(printerInfo.nozzle_diameter).toBe(0.4);
    expect(printerInfo.usb_stick).toBe(true);

    // Find a loaded tray in the real recording and check that an OrcaSlicer OF... filament maps cleanly to it.
    const loaded = snapshot.ams[0]?.trays.find((t) => t.present && t.material);
    expect(loaded).toBeDefined();

    const res = runPreflight({
      file: okFile({
        filaments: [
          {
            id: 1,
            type: loaded!.material!,
            color_hex: loaded!.color_hex,
            tray_info_idx: 'OFu1evlr',
            used_grams: 12,
            used_meters: 4,
          },
        ],
      }),
      printer: printerInfo,
    });

    expect(res.status).toBe('passed');
    expect(res.print_mapping).toEqual({
      use_ams: true,
      ams_mapping: [loaded!.slot],
      ams_mapping2: [{ ams_id: 0, slot_id: loaded!.slot }],
    });
  });
});

describe('preflightInputFingerprint', () => {
  const NO_IDS = new Map<string, string>();
  /** The fingerprint without spool tag ids (`spoolIds`), as the tests before them. */
  const inputs = (snapshot: PreflightSnapshot, ids: ReadonlyMap<string, string> = NO_IDS) =>
    preflightInputFingerprint(snapshot, ids);
  function baseSnapshot(overrides: Partial<PreflightSnapshot> = {}): PreflightSnapshot {
    return {
      connection: {
        reachable: true,
        since: '2026-12-18T10:00:00Z',
        last_report_at: '2026-12-18T10:00:01Z',
      },
      state: 'idle',
      usb_stick: true,
      firmware: {
        printer: '01.03.00.00',
        modules: [{ name: 'ota', product: 'Bambu Lab P2S', version: '01.03.00.00' }],
      },
      nozzle_diameter: 0.4,
      plate: { state: 'clear', type: 'textured_plate' },
      ams: [
        {
          id: 0,
          humidity_percent: 20,
          temperature: 25,
          firmware: '05.00.22.22',
          trays: [
            {
              slot: 0,
              present: true,
              material: 'PLA',
              name: 'PLA Basic',
              color_hex: '#FFFFFFFF',
              remain_percent: 80,
              bambu_spool: true,
              in_use: false,
              filament_id: 'GFA00',
            },
            {
              slot: 1,
              present: false,
              material: null,
              name: null,
              color_hex: null,
              remain_percent: null,
              bambu_spool: null,
              in_use: false,
              filament_id: null,
            },
          ],
        },
      ],
      external_spool: {
        present: null,
        material: 'PETG',
        name: 'PETG',
        color_hex: '#112233FF',
        remain_percent: null,
        bambu_spool: false,
        in_use: false,
        filament_id: 'GFG99',
      },
      ...overrides,
    };
  }

  it('ignores fields that do not affect release pre-flight', () => {
    const a = inputs(baseSnapshot());
    const b = inputs(
      baseSnapshot({
        state: 'printing',
        usb_stick: false,
        plate: { state: 'occupied', type: 'textured_plate' },
        ams: [
          {
            id: 0,
            humidity_percent: 45,
            temperature: 38,
            firmware: '05.00.99.99',
            trays: [
              // Swapped tray order, changed remain_percent, in_use, name and bambu_spool
              {
                slot: 1,
                present: false,
                material: null,
                name: null,
                color_hex: null,
                remain_percent: null,
                bambu_spool: null,
                in_use: false,
                filament_id: null,
              },
              {
                slot: 0,
                present: true,
                material: 'PLA',
                name: 'Different Label',
                color_hex: '#FFFFFFFF',
                remain_percent: 12,
                bambu_spool: false,
                in_use: true,
                filament_id: 'GFA00',
              },
            ],
          },
        ],
      }),
    );
    expect(b).toBe(a);
  });

  it('changes when plate type, nozzle, printer model, AMS trays or external spool change', () => {
    const base = inputs(baseSnapshot());

    expect(inputs(baseSnapshot({ plate: { state: 'clear', type: 'eng_plate' } }))).not.toBe(base);
    expect(inputs(baseSnapshot({ plate: { state: 'clear', type: null } }))).not.toBe(base);
    expect(inputs(baseSnapshot({ nozzle_diameter: 0.6 }))).not.toBe(base);
    expect(inputs(baseSnapshot({ firmware: { printer: '01.03.00.00', modules: null } }))).not.toBe(base);

    const withTray = (patch: Partial<PreflightSnapshot['ams'][0]['trays'][0]>) => {
      const snap = baseSnapshot();
      snap.ams[0]!.trays[0] = { ...snap.ams[0]!.trays[0]!, ...patch };
      return inputs(snap);
    };
    expect(withTray({ present: false })).not.toBe(base);
    expect(withTray({ material: 'PETG' })).not.toBe(base);
    expect(withTray({ color_hex: '#000000FF' })).not.toBe(base);
    expect(withTray({ filament_id: 'GFA01' })).not.toBe(base);

    const withExt = (patch: Partial<NonNullable<PreflightSnapshot['external_spool']>>) => {
      const snap = baseSnapshot();
      snap.external_spool = { ...snap.external_spool!, ...patch };
      return inputs(snap);
    };
    expect(withExt({ present: true })).not.toBe(base);
    expect(withExt({ material: 'TPU' })).not.toBe(base);
    expect(withExt({ color_hex: '#FFFFFFFF' })).not.toBe(base);
    expect(withExt({ filament_id: 'GFU99' })).not.toBe(base);
    expect(inputs(baseSnapshot({ external_spool: null }))).not.toBe(base);
  });

  it('changes when a spool tag id arrives after the contents, and stays with the same ids in any order', () => {
    const base = inputs(baseSnapshot());
    const tagged = inputs(baseSnapshot(), new Map([['0/0', 'A1B2C3D4E5F60718293A4B5C6D7E8F90']]));
    expect(tagged).not.toBe(base);
    expect(inputs(baseSnapshot(), new Map([['0/0', '0F1E2D3C4B5A69788796A5B4C3D2E1F0']]))).not.toBe(tagged);
    const two = (entries: [string, string][]) => inputs(baseSnapshot(), new Map(entries));
    expect(
      two([
        ['external', 'AA'],
        ['0/0', 'BB'],
      ]),
    ).toBe(
      two([
        ['0/0', 'BB'],
        ['external', 'AA'],
      ]),
    );
  });

  it('changes with what the copy says is left on a spool, in any order, so a booking brings a re-check', () => {
    const slot0 = { target: { kind: 'ams', unit: 0, slot: 0 } as const, remaining_grams: 120 };
    const holder = { target: { kind: 'external' } as const, remaining_grams: 300 };
    const base = preflightInputFingerprint(baseSnapshot(), NO_IDS);
    expect(preflightInputFingerprint(baseSnapshot(), NO_IDS, [])).toBe(base);
    const weighed = preflightInputFingerprint(baseSnapshot(), NO_IDS, [slot0, holder]);
    expect(weighed).not.toBe(base);
    expect(preflightInputFingerprint(baseSnapshot(), NO_IDS, [holder, slot0])).toBe(weighed);
    expect(
      preflightInputFingerprint(baseSnapshot(), NO_IDS, [{ ...slot0, remaining_grams: 108 }, holder]),
    ).not.toBe(weighed);
  });
});
