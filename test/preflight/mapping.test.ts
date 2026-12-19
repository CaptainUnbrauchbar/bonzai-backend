import { describe, expect, it } from 'vitest';
import {
  compareColors,
  isFilamentUsed,
  mapFilaments,
  normalizeMaterial,
  rgbKey,
} from '../../src/services/preflight/index.ts';
import { CLEAR_ALPHA_MAX } from '../../src/services/preflight/color.ts';
import { CLEARLY_NEARER_GAP, CLEARLY_NEARER_RATIO } from '../../src/services/preflight/mapping.ts';
import type { AmsTray, AmsUnit, ExternalSpool } from '../../src/shared/printer.ts';
import type { ParsedFilament } from '../../src/shared/threemf.ts';

function tray(slot: number, overrides: Partial<AmsTray> = {}): AmsTray {
  return {
    slot,
    present: true,
    material: 'PLA',
    name: 'PLA Basic',
    color_hex: '#FFFFFF',
    remain_percent: 80,
    bambu_spool: true,
    in_use: false,
    filament_id: 'GFA00',
    ...overrides,
  };
}

function emptyTray(slot: number): AmsTray {
  return tray(slot, {
    present: false,
    material: null,
    name: null,
    color_hex: null,
    remain_percent: null,
    bambu_spool: null,
    filament_id: null,
  });
}

function amsUnit(id: number, trays: AmsTray[]): AmsUnit {
  return { id, humidity_percent: 20, temperature: 25, firmware: '05.00.22.22', trays };
}

function filament(id: number, overrides: Partial<ParsedFilament> = {}): ParsedFilament {
  return {
    id,
    type: 'PLA',
    color_hex: '#FFFFFF',
    tray_info_idx: 'OFu1evlr',
    used_grams: 12.5,
    used_meters: 4.1,
    ...overrides,
  };
}

function external(overrides: Partial<ExternalSpool> = {}): ExternalSpool {
  return {
    present: true,
    material: 'PETG',
    name: 'PETG',
    color_hex: '#112233FF',
    remain_percent: null,
    bambu_spool: false,
    in_use: true,
    filament_id: 'GFG99',
    ...overrides,
  };
}

describe('material and colour helpers', () => {
  it('normalises materials case-insensitively and preserves distinct material subtypes', () => {
    expect(normalizeMaterial(' pla ')).toBe('PLA');
    expect(normalizeMaterial('PLA-CF')).toBe('PLA-CF');
    expect(normalizeMaterial('')).toBeNull();
  });

  it('compares RGB hex ignoring alpha channel and casing', () => {
    expect(rgbKey('#ffffff')).toBe('FFFFFF');
    expect(rgbKey('#FFFFFFFF')).toBe('FFFFFF');
    expect(rgbKey('11223380')).toBe('112233');
    expect(rgbKey('invalid')).toBeNull();
  });

  it('recognises unused filaments (0 g and 0 m) vs used or unspecified filaments', () => {
    expect(isFilamentUsed(filament(1, { used_grams: 0, used_meters: 0 }))).toBe(false);
    expect(isFilamentUsed(filament(1, { used_grams: 0, used_meters: null }))).toBe(false);
    expect(isFilamentUsed(filament(1, { used_grams: 0.5, used_meters: 0 }))).toBe(true);
    expect(isFilamentUsed(filament(1, { used_grams: null, used_meters: null }))).toBe(true);
  });
});

describe('AMS mapping rules (material + colour, never by filament id)', () => {
  it('maps OrcaSlicer OF... filament ids to Bambu GF... AMS trays by material and colour', () => {
    const ams = [
      amsUnit(0, [
        tray(0, { material: 'PCTG', color_hex: '#112233FF', filament_id: 'GFG97' }),
        emptyTray(1),
        tray(2, { material: 'TPU-AMS', color_hex: '#161616FF', filament_id: 'GFU98' }),
        tray(3, { material: 'PETG', color_hex: '#FFFFFFFF', filament_id: 'GFG03' }),
      ]),
    ];

    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PCTG', color_hex: '#112233', tray_info_idx: 'OFu1evlr', used_grams: 20 }),
        filament(2, {
          type: 'PLA',
          color_hex: '#FF0000',
          tray_info_idx: 'OFunused',
          used_grams: 0,
          used_meters: 0,
        }),
        filament(3, { type: 'PETG', color_hex: '#FFFFFF', tray_info_idx: 'OF999999', used_grams: 10 }),
      ],
      ams,
      external_spool: null,
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.entries).toMatchObject([
      {
        filament_id: 1,
        status: 'mapped',
        match_kind: 'auto_exact',
        target: { kind: 'ams', unit: 0, slot: 0 },
      },
      {
        filament_id: 3,
        status: 'mapped',
        match_kind: 'auto_exact',
        target: { kind: 'ams', unit: 0, slot: 3 },
      },
    ]);
    // Unused filament id=2 stays -1 / {255, 255} in the middle of the array.
    expect(res.print_mapping).toEqual({
      use_ams: true,
      ams_mapping: [0, -1, 3],
      ams_mapping2: [
        { ams_id: 0, slot_id: 0 },
        { ams_id: 255, slot_id: 255 },
        { ams_id: 0, slot_id: 3 },
      ],
    });
  });

  it('never matches by tray_info_idx when material differs', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PETG', color_hex: '#FFFFFF', filament_id: 'GFG97' })])];

    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'GFG97' })],
      ams,
      external_spool: null,
    });

    expect(res.blockers).toEqual([
      { code: 'filament_no_matching_material', scope: 'job', filament_id: 1, expected: 'PLA' },
    ]);
    expect(res.print_mapping).toBeNull();
  });

  it('distinguishes material subtypes (PLA-CF does not match plain PLA)', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#000000' })])];

    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA-CF', color_hex: '#000000' })],
      ams,
      external_spool: null,
    });

    expect(res.blockers).toEqual([
      { code: 'filament_no_matching_material', scope: 'job', filament_id: 1, expected: 'PLA-CF' },
    ]);
  });

  it('never matches PETG with PCTG or PETG-HF, in either direction', () => {
    const petgFile = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#161616' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PCTG', color_hex: '#161616FF' }),
          tray(1, { material: 'PETG-HF', color_hex: '#161616FF' }),
        ]),
      ],
      external_spool: null,
    });
    expect(petgFile.blockers).toEqual([
      { code: 'filament_no_matching_material', scope: 'job', filament_id: 1, expected: 'PETG' },
    ]);
    expect(petgFile.print_mapping).toBeNull();

    const pctgFile = mapFilaments({
      filaments: [filament(1, { type: 'PCTG', color_hex: '#161616' })],
      ams: [amsUnit(0, [tray(0, { material: 'PETG', color_hex: '#161616FF' })])],
      external_spool: null,
    });
    expect(pctgFile.blockers.map((b) => b.code)).toEqual(['filament_no_matching_material']);
  });

  it('warns (does not block) when exactly one loaded tray has the right material in a different colour', () => {
    const ams = [amsUnit(0, [tray(2, { material: 'PLA', color_hex: '#0000FFFF' })])];

    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FF0000' })],
      ams,
      external_spool: null,
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([
      {
        code: 'color_mismatch',
        scope: 'job',
        filament_id: 1,
        target: { kind: 'ams', unit: 0, slot: 2 },
        expected: '#FF0000',
        actual: '#0000FF',
      },
    ]);
    expect(res.entries[0]).toMatchObject({ status: 'mapped', match_kind: 'auto_material' });
    expect(res.print_mapping).toEqual({
      use_ams: true,
      ams_mapping: [2],
      ams_mapping2: [{ ams_id: 0, slot_id: 2 }],
    });
  });

  it('blocks as ambiguous when multiple trays match the same material and exact colour', () => {
    const ams = [
      amsUnit(0, [
        tray(0, { material: 'PLA', color_hex: '#FFFFFFFF' }),
        tray(2, { material: 'PLA', color_hex: '#FFFFFFFF' }),
      ]),
    ];

    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FFFFFF' })],
      ams,
      external_spool: null,
    });

    expect(res.print_mapping).toBeNull();
    expect(res.blockers).toEqual([
      {
        code: 'filament_ambiguous',
        scope: 'job',
        filament_id: 1,
        expected: 'PLA',
        candidates: [
          { kind: 'ams', unit: 0, slot: 0 },
          { kind: 'ams', unit: 0, slot: 2 },
        ],
      },
    ]);
    expect(res.entries[0]?.status).toBe('ambiguous');
  });

  it('blocks as ambiguous when multiple trays match the material but none matches the colour', () => {
    const ams = [
      amsUnit(0, [
        tray(0, { material: 'PLA', color_hex: '#0000FFFF' }),
        tray(1, { material: 'PLA', color_hex: '#00FF00FF' }),
      ]),
    ];

    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FF0000' })],
      ams,
      external_spool: null,
    });

    expect(res.print_mapping).toBeNull();
    expect(res.blockers[0]).toMatchObject({
      code: 'filament_ambiguous',
      scope: 'job',
      filament_id: 1,
      candidates: [
        { kind: 'ams', unit: 0, slot: 0 },
        { kind: 'ams', unit: 0, slot: 1 },
      ],
    });
  });

  it('blocks as ambiguous when two auto-mapped filaments compete for the same single tray', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#FFFFFFFF' })])];

    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PLA', color_hex: '#FF0000' }),
        filament(2, { type: 'PLA', color_hex: '#00FF00' }),
      ],
      ams,
      external_spool: null,
    });

    expect(res.print_mapping).toBeNull();
    expect(res.blockers.map((b) => [b.code, b.filament_id])).toEqual([
      ['filament_ambiguous', 1],
      ['filament_ambiguous', 2],
    ]);
  });

  it('resolves ambiguity cleanly with a manual override, and supports multi-unit & AMS HT addressing', () => {
    const ams = [
      amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#FFFFFF' })]),
      amsUnit(1, [tray(2, { material: 'PLA', color_hex: '#FFFFFF' })]),
      amsUnit(128, [tray(0, { material: 'PA', color_hex: '#222222' })]),
    ];

    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PLA', color_hex: '#FFFFFF' }),
        filament(2, { type: 'PA', color_hex: '#222222' }),
      ],
      ams,
      external_spool: null,
      overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 1, slot: 2 } }],
    });

    expect(res.blockers).toEqual([]);
    expect(res.print_mapping).toEqual({
      use_ams: true,
      ams_mapping: [6, 128],
      ams_mapping2: [
        { ams_id: 1, slot_id: 2 },
        { ams_id: 128, slot_id: 0 },
      ],
    });
  });

  describe('manual overrides and the automatic match never share a tray silently', () => {
    const whiteAndBlack = [
      amsUnit(0, [
        tray(0, { material: 'PLA', color_hex: '#FFFFFFFF' }),
        tray(1, { material: 'PLA', color_hex: '#000000FF' }),
      ]),
    ];

    it("blocks when an override takes the tray another filament's exact colour sits in", () => {
      // Filament 1 (white) is sent to the black tray by hand; filament 2 (black) must not follow it there.
      const res = mapFilaments({
        filaments: [
          filament(1, { type: 'PLA', color_hex: '#FFFFFF' }),
          filament(2, { type: 'PLA', color_hex: '#000000' }),
        ],
        ams: whiteAndBlack,
        external_spool: null,
        overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: 1 } }],
      });

      expect(res.print_mapping).toBeNull();
      expect(res.blockers.map((b) => [b.code, b.filament_id])).toEqual([['filament_ambiguous', 2]]);
      expect(res.entries.map((e) => [e.filament_id, e.status, e.match_kind, e.target])).toEqual([
        [1, 'mapped', 'manual', { kind: 'ams', unit: 0, slot: 1 }],
        [2, 'ambiguous', 'unmapped', null],
      ]);
    });

    it('blocks when an override takes the tray an automatic exact match would have used', () => {
      // Filament 2 (red) is sent to the white tray by hand; filament 1 (white) must not share it, nor fall back
      // to the red tray as a guess.
      const res = mapFilaments({
        filaments: [
          filament(1, { type: 'PLA', color_hex: '#FFFFFF' }),
          filament(2, { type: 'PLA', color_hex: '#FF0000' }),
        ],
        ams: [
          amsUnit(0, [
            tray(0, { material: 'PLA', color_hex: '#FFFFFFFF' }),
            tray(1, { material: 'PLA', color_hex: '#FF0000FF' }),
          ]),
        ],
        external_spool: null,
        overrides: [{ filament_id: 2, target: { kind: 'ams', unit: 0, slot: 0 } }],
      });

      expect(res.print_mapping).toBeNull();
      expect(res.blockers.map((b) => [b.code, b.filament_id])).toEqual([['filament_ambiguous', 1]]);
      expect(res.entries[0]).toMatchObject({ status: 'ambiguous', target: null });
      expect(res.entries[1]).toMatchObject({
        match_kind: 'manual',
        target: { kind: 'ams', unit: 0, slot: 0 },
      });
    });

    it('blocks when the only tray with the material is taken by an override', () => {
      const res = mapFilaments({
        filaments: [
          filament(1, { type: 'PLA', color_hex: '#FFFFFF' }),
          filament(2, { type: 'PLA', color_hex: '#FFFFFF' }),
        ],
        ams: [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#FFFFFFFF' })])],
        external_spool: null,
        overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: 0 } }],
      });

      expect(res.print_mapping).toBeNull();
      expect(res.blockers).toEqual([
        {
          code: 'filament_ambiguous',
          scope: 'job',
          filament_id: 2,
          expected: 'PLA',
          candidates: [{ kind: 'ams', unit: 0, slot: 0 }],
        },
      ]);
    });

    it('still maps the other filament automatically when its exact colour is in a free tray', () => {
      const res = mapFilaments({
        filaments: [
          filament(1, { type: 'PLA', color_hex: '#FFFFFF' }),
          filament(2, { type: 'PLA', color_hex: '#000000' }),
        ],
        ams: whiteAndBlack,
        external_spool: null,
        overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: 0 } }],
      });

      expect(res.blockers).toEqual([]);
      expect(res.entries.map((e) => e.match_kind)).toEqual(['manual', 'auto_exact']);
      expect(res.print_mapping?.ams_mapping).toEqual([0, 1]);
    });

    it('lets two deliberate manual overrides share one tray', () => {
      const res = mapFilaments({
        filaments: [
          filament(1, { type: 'PLA', color_hex: '#FFFFFF' }),
          filament(2, { type: 'PLA', color_hex: '#000000' }),
        ],
        ams: whiteAndBlack,
        external_spool: null,
        overrides: [
          { filament_id: 1, target: { kind: 'ams', unit: 0, slot: 0 } },
          { filament_id: 2, target: { kind: 'ams', unit: 0, slot: 0 } },
        ],
      });

      expect(res.blockers).toEqual([]);
      expect(res.print_mapping?.ams_mapping).toEqual([0, 0]);
    });
  });

  it('warns when the matched tray reports no colour (automatic and manual)', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PLA', color_hex: null })])];
    const unknownColour = {
      code: 'color_unknown',
      scope: 'job',
      filament_id: 1,
      target: { kind: 'ams', unit: 0, slot: 0 },
      expected: '#FFFFFF',
    };

    const auto = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FFFFFF' })],
      ams,
      external_spool: null,
    });
    expect(auto.blockers).toEqual([]);
    expect(auto.entries[0]?.match_kind).toBe('auto_material');
    expect(auto.warnings).toEqual([unknownColour]);

    const manual = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FFFFFF' })],
      ams,
      external_spool: null,
      overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: 0 } }],
    });
    expect(manual.warnings).toEqual([unknownColour]);

    // No colour in the file either: nothing to compare, no warning.
    const noneAsked = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: null })],
      ams,
      external_spool: null,
    });
    expect(noneAsked.warnings).toEqual([]);
  });

  it('warns (scope moment) when a spool is loaded from the external holder while the print maps to the AMS', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PCTG', color_hex: '#161616' })],
      ams: [amsUnit(0, [tray(0, { material: 'PCTG', color_hex: '#161616FF' })])],
      external_spool: external({ present: true, in_use: true, material: 'PLA', color_hex: '#FFFFFFFF' }),
    });

    expect(res.blockers).toEqual([]);
    expect(res.print_mapping?.use_ams).toBe(true);
    expect(res.warnings).toEqual([
      { code: 'external_spool_loaded', scope: 'moment', target: { kind: 'external' } },
    ]);

    // Not loaded, or the print uses the external spool itself: no warning.
    const notLoaded = mapFilaments({
      filaments: [filament(1, { type: 'PCTG', color_hex: '#161616' })],
      ams: [amsUnit(0, [tray(0, { material: 'PCTG', color_hex: '#161616FF' })])],
      external_spool: external({ present: true, in_use: false, material: 'PLA' }),
    });
    expect(notLoaded.warnings).toEqual([]);
    const usesExternal = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#112233' })],
      ams: [],
      external_spool: external({ present: true, in_use: true, material: 'PETG', color_hex: '#112233FF' }),
    });
    expect(usesExternal.print_mapping?.use_ams).toBe(false);
    expect(usesExternal.warnings).toEqual([]);
  });

  it('warns about an override for a filament that is not used on the plate, and ignores it', () => {
    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PLA', color_hex: '#FFFFFF' }),
        filament(2, { type: 'PLA', color_hex: '#000000', used_grams: 0, used_meters: 0 }),
      ],
      ams: [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#FFFFFFFF' })])],
      external_spool: null,
      overrides: [
        { filament_id: 7, target: { kind: 'ams', unit: 0, slot: 3 } },
        { filament_id: 2, target: { kind: 'ams', unit: 0, slot: 0 } },
      ],
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([
      {
        code: 'override_filament_not_used',
        scope: 'job',
        filament_id: 7,
        target: { kind: 'ams', unit: 0, slot: 3 },
      },
      {
        code: 'override_filament_not_used',
        scope: 'job',
        filament_id: 2,
        target: { kind: 'ams', unit: 0, slot: 0 },
      },
    ]);
    // The ignored override claims no tray: filament 1 still maps automatically.
    expect(res.entries[0]).toMatchObject({
      match_kind: 'auto_exact',
      target: { kind: 'ams', unit: 0, slot: 0 },
    });
    expect(res.print_mapping?.ams_mapping).toEqual([0, -1]);
  });

  it('blocks manual overrides that pick a wrong material or an empty slot', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PETG' }), emptyTray(1)])];

    const wrongMaterial = mapFilaments({
      filaments: [filament(1, { type: 'PLA' })],
      ams,
      external_spool: null,
      overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: 0 } }],
    });
    expect(wrongMaterial.blockers).toEqual([
      {
        code: 'filament_material_mismatch',
        scope: 'job',
        filament_id: 1,
        target: { kind: 'ams', unit: 0, slot: 0 },
        expected: 'PLA',
        actual: 'PETG',
      },
    ]);
    expect(wrongMaterial.print_mapping).toBeNull();

    const emptySlot = mapFilaments({
      filaments: [filament(1, { type: 'PLA' })],
      ams,
      external_spool: null,
      overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: 1 } }],
    });
    expect(emptySlot.blockers).toEqual([
      {
        code: 'filament_target_empty',
        scope: 'job',
        filament_id: 1,
        target: { kind: 'ams', unit: 0, slot: 1 },
      },
    ]);
  });

  it('maps a single-filament print to a loaded external spool with the tested P2S payload', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PLA' })])];

    const res = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#112233' })],
      ams,
      external_spool: external({ present: true, material: 'PETG', color_hex: '#112233FF' }),
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.print_mapping).toEqual({
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    });
  });

  it('ignores an unloaded external spool (stale vir_slot) during auto-mapping, but allows manual override with a warning', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PETG', color_hex: '#112233FF' })])];
    const staleExternal = external({
      present: null,
      in_use: false,
      material: 'PETG',
      color_hex: '#112233FF',
    });

    // Auto-mapping is NOT made ambiguous by stale unloaded vir_slot.
    const auto = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#112233' })],
      ams,
      external_spool: staleExternal,
    });
    expect(auto.blockers).toEqual([]);
    expect(auto.entries[0]?.target).toEqual({ kind: 'ams', unit: 0, slot: 0 });

    // Manual override to external spool succeeds with `external_spool_unverified` warning.
    const manual = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#112233' })],
      ams,
      external_spool: staleExternal,
      overrides: [{ filament_id: 1, target: { kind: 'external' } }],
    });
    expect(manual.blockers).toEqual([]);
    expect(manual.warnings).toEqual([
      { code: 'external_spool_unverified', scope: 'moment', filament_id: 1, target: { kind: 'external' } },
    ]);
    expect(manual.print_mapping).toEqual({
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    });
  });

  it('blocks external spool override on multi-filament prints', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PLA' })])];

    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA' }), filament(2, { type: 'PETG' })],
      ams,
      external_spool: external({ present: true, material: 'PETG' }),
      overrides: [{ filament_id: 2, target: { kind: 'external' } }],
    });

    expect(res.blockers).toContainEqual({
      code: 'external_spool_multi_filament',
      scope: 'job',
      filament_id: 2,
      target: { kind: 'external' },
    });
    expect(res.print_mapping).toBeNull();
  });

  it('warns when remaining filament is too low (both exact inventory grams and Bambu remain_percent estimate)', () => {
    const ams = [
      amsUnit(0, [
        tray(0, {
          material: 'PLA',
          color_hex: '#FFFFFF',
          bambu_spool: true,
          remain_percent: 3,
          nominal_weight_g: 1000,
        }),
        tray(1, { material: 'PETG', color_hex: '#000000', bambu_spool: false, remain_percent: null }),
      ]),
    ];

    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PLA', color_hex: '#FFFFFF', used_grams: 45 }),
        filament(2, { type: 'PETG', color_hex: '#000000', used_grams: 80 }),
      ],
      ams,
      external_spool: null,
      spools: [{ target: { kind: 'ams', unit: 0, slot: 1 }, remaining_grams: 50 }],
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([
      {
        code: 'low_filament',
        scope: 'job',
        target: { kind: 'ams', unit: 0, slot: 0 },
        required_grams: 45,
        remaining_grams: 30,
        estimated: true,
      },
      {
        code: 'low_filament',
        scope: 'job',
        target: { kind: 'ams', unit: 0, slot: 1 },
        required_grams: 80,
        remaining_grams: 50,
        estimated: false,
      },
    ]);
  });

  it('gives no low-filament warning when the weight is unknown (to-do preflight-spool-remaining)', () => {
    const ams = [
      amsUnit(0, [
        // A Bambu spool whose tag names no spool weight: its percent alone says nothing in grams.
        tray(0, { material: 'PLA', color_hex: '#FFFFFF', bambu_spool: true, remain_percent: 1 }),
        // A Bambu spool still estimating (`remain` -1 reads as null).
        tray(1, {
          material: 'PETG',
          color_hex: '#000000',
          bambu_spool: true,
          remain_percent: null,
          nominal_weight_g: 1000,
        }),
        // A third-party spool, nothing in the copy.
        tray(2, { material: 'ABS', color_hex: '#FF0000', bambu_spool: false, remain_percent: null }),
      ]),
    ];

    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PLA', color_hex: '#FFFFFF', used_grams: 500 }),
        filament(2, { type: 'PETG', color_hex: '#000000', used_grams: 500 }),
        filament(3, { type: 'ABS', color_hex: '#FF0000', used_grams: 500 }),
      ],
      ams,
      external_spool: null,
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('takes the copy before the AMS estimate and warns for the external holder too', () => {
    const ams = [
      amsUnit(0, [
        tray(0, {
          material: 'PLA',
          color_hex: '#FFFFFF',
          bambu_spool: true,
          remain_percent: 90,
          nominal_weight_g: 1000,
        }),
      ]),
    ];
    const lowIn = (res: ReturnType<typeof mapFilaments>) =>
      res.warnings.filter((w) => w.code === 'low_filament');

    // The AMS estimates 900 g, the copy says 20 g are left: the app's weight counts.
    const fromAms = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FFFFFF', used_grams: 30 })],
      ams,
      external_spool: null,
      spools: [{ target: { kind: 'ams', unit: 0, slot: 0 }, remaining_grams: 20 }],
    });
    expect(lowIn(fromAms)).toEqual([
      {
        code: 'low_filament',
        scope: 'job',
        target: { kind: 'ams', unit: 0, slot: 0 },
        required_grams: 30,
        remaining_grams: 20,
        estimated: false,
      },
    ]);

    // A single-filament print from the external holder: its spool's weight from the copy.
    const fromHolder = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#000000', used_grams: 25 })],
      ams: [],
      external_spool: {
        present: true,
        material: 'PETG',
        name: null,
        color_hex: '#000000',
        remain_percent: null,
        bambu_spool: false,
        in_use: true,
      },
      spools: [{ target: { kind: 'external' }, remaining_grams: 24.5 }],
    });
    expect(fromHolder.print_mapping).not.toBeNull();
    expect(lowIn(fromHolder)).toEqual([
      {
        code: 'low_filament',
        scope: 'job',
        target: { kind: 'external' },
        required_grams: 25,
        remaining_grams: 24.5,
        estimated: false,
      },
    ]);
  });
});

describe('colour by what a person sees, not by equal RGB (to-do preflight-colour-hue-matching)', () => {
  const slot = (s: number) => ({ kind: 'ams', unit: 0, slot: s });
  const distance = (x: string, y: string) => compareColors(x, y).distance as number;

  it('maps a green to the only green slot among several of the material, without a warning', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#3F8E43FF' }),
          tray(1, { material: 'PLA', color_hex: '#000000FF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.entries[0]).toMatchObject({ status: 'mapped', match_kind: 'auto_color', target: slot(0) });
    expect(res.print_mapping?.ams_mapping).toEqual([0]);
  });

  // The owner: "matching a green on a green is fine". The review's sequence (pull request 77, second look): the file
  // asks for Bambu green, the slots hold a dark green, white, black and blue.
  const green = () => filament(1, { type: 'PLA', color_hex: '#00AE42' });
  const darkGreen = tray(0, { material: 'PLA', color_hex: '#1F6C3FFF' });
  const others = [
    tray(1, { material: 'PLA', color_hex: '#FFFFFFFF' }),
    tray(2, { material: 'PLA', color_hex: '#000000FF' }),
    tray(3, { material: 'PLA', color_hex: '#0A2989FF' }),
  ];

  it('takes the only slot in a similar colour when every other slot of the material is a different colour', () => {
    expect(compareColors('#00AE42', '#1F6C3F').judgement).toBe('similar');
    const res = mapFilaments({
      filaments: [green()],
      ams: [amsUnit(0, [darkGreen, ...others])],
      external_spool: null,
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.entries[0]).toMatchObject({ status: 'mapped', match_kind: 'auto_similar', target: slot(0) });
    expect(res.print_mapping?.ams_mapping).toEqual([0]);

    // Alone in the AMS the same: the class it was, not "the only slot of the material".
    const alone = mapFilaments({
      filaments: [green()],
      ams: [amsUnit(0, [darkGreen])],
      external_spool: null,
    });
    expect(alone.warnings).toEqual([]);
    expect(alone.entries[0]).toMatchObject({ match_kind: 'auto_similar', target: slot(0) });
  });

  it('keeps the neighbours of that sequence for a person: a second near slot, a slot without a colour', () => {
    // A lime beside the dark green: two similar slots, none the same green.
    const lime = mapFilaments({
      filaments: [green()],
      ams: [
        amsUnit(0, [darkGreen, tray(1, { material: 'PLA', color_hex: '#BECF00FF' }), ...others.slice(1)]),
      ],
      external_spool: null,
    });
    expect(lime.blockers).toMatchObject([{ code: 'filament_ambiguous', candidates: [slot(0), slot(1)] }]);

    // A slot of the material that reports no colour could be the green one.
    const unknown = mapFilaments({
      filaments: [green()],
      ams: [amsUnit(0, [darkGreen, tray(1, { material: 'PLA', color_hex: null }), ...others.slice(1)])],
      external_spool: null,
    });
    expect(unknown.blockers.map((b) => b.code)).toEqual(['filament_ambiguous']);

    // A green slot an override took for another filament: the dark green is not the only near one, so no guess.
    const taken = mapFilaments({
      filaments: [green(), filament(2, { type: 'PLA', color_hex: '#FFFFFF' })],
      ams: [
        amsUnit(0, [darkGreen, tray(1, { material: 'PLA', color_hex: '#00AE42FF' }), ...others.slice(1)]),
      ],
      external_spool: null,
      overrides: [{ filament_id: 2, target: slot(1) as { kind: 'ams'; unit: number; slot: number } }],
    });
    expect(taken.entries[0]).toMatchObject({ status: 'ambiguous' });

    // Another material in the same green is no candidate: the dark green PLA wins, the material decides first.
    const petg = mapFilaments({
      filaments: [green()],
      ams: [
        amsUnit(0, [darkGreen, tray(1, { material: 'PETG', color_hex: '#00AE42FF' }), ...others.slice(1)]),
      ],
      external_spool: null,
    });
    expect(petg.entries[0]).toMatchObject({ match_kind: 'auto_similar', target: slot(0) });
  });

  it('takes a similar neighbour when it is the only near slot (dark grey for black): the material is right', () => {
    const greyForBlack = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#000000' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#545454FF' }),
          tray(1, { material: 'PLA', color_hex: '#FFFFFFFF' }),
          tray(2, { material: 'PLA', color_hex: '#0A2989FF' }),
        ]),
      ],
      external_spool: null,
    });
    expect(compareColors('#000000', '#545454').judgement).toBe('similar');
    expect(greyForBlack.entries[0]).toMatchObject({ match_kind: 'auto_similar', target: slot(0) });
    expect(greyForBlack.warnings).toEqual([]);
  });

  it.each<[string, string, string[]]>([
    ['#FF0000', 'red, slots pale pink, blue, black, white', ['#F7ADA6', '#0A2989', '#000000', '#FFFFFF']],
    [
      '#8B0000',
      'dark red, slots pale pink, blue, black, white',
      ['#F7ADA6', '#0A2989', '#000000', '#FFFFFF'],
    ],
    [
      '#8B4513',
      'saddle brown, slots beige, black, blue, green',
      ['#ECC3B2', '#000000', '#0A2989', '#00AE42'],
    ],
    ['#FFFFFF', 'white, slots baby blue, black, red, green', ['#B9D9EB', '#000000', '#C12E1F', '#00AE42']],
    ['#808080', 'grey, slots four greens', ['#68724D', '#00AE42', '#3F8E43', '#1F6C3F']],
  ])('picks nothing silently for %s (%s): a person chooses', (wanted, _label, colors) => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: wanted })],
      ams: [
        amsUnit(
          0,
          colors.map((c, i) => tray(i, { material: 'PLA', color_hex: `${c}FF` })),
        ),
      ],
      external_spool: null,
    });

    expect(res.print_mapping).toBeNull();
    expect(res.entries[0]).toMatchObject({ status: 'ambiguous', target: null });
    expect(res.blockers.map((b) => b.code)).toEqual(['filament_ambiguous']);
  });

  it('takes the clearly nearest of several slots in the same or a similar colour', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#1F6C3FFF' }),
          tray(1, { material: 'PLA', color_hex: '#3CB371FF' }),
          tray(2, { material: 'PLA', color_hex: '#000000FF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.blockers).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.entries[0]).toMatchObject({ match_kind: 'auto_color', target: slot(1) });
  });

  it('lets a similar slot nearer than the same one stop the pick (when in doubt, a person chooses)', () => {
    // Cream is only similar to white, Bambu's beige the same white; cream is near enough to make it a choice.
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FFFFFF' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#F7E6DEFF' }),
          tray(1, { material: 'PLA', color_hex: '#F9DFB9FF' }),
          tray(2, { material: 'PLA', color_hex: '#000000FF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(compareColors('#FFFFFF', '#F7E6DE').judgement).toBe('same');
    expect(compareColors('#FFFFFF', '#F9DFB9').judgement).toBe('similar');
    expect(res.print_mapping).toBeNull();
    expect(res.blockers).toEqual([
      {
        code: 'filament_ambiguous',
        scope: 'job',
        filament_id: 1,
        expected: 'PLA',
        candidates: [slot(0), slot(1)],
      },
    ]);
  });

  it('stays ambiguous when two slots in the same colour are about equally near, naming those two', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#228B22FF' }),
          tray(1, { material: 'PLA', color_hex: '#61C680FF' }),
          tray(2, { material: 'PLA', color_hex: '#000000FF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.print_mapping).toBeNull();
    expect(res.blockers).toEqual([
      {
        code: 'filament_ambiguous',
        scope: 'job',
        filament_id: 1,
        expected: 'PLA',
        candidates: [slot(0), slot(1)],
      },
    ]);
    expect(res.entries[0]).toMatchObject({ status: 'ambiguous', candidates: [slot(0), slot(1)] });
  });

  describe("two about equally near slots, settled by the spools' remaining weight (to-do preflight-slot-choice-by-weight)", () => {
    const slot = (s: number) => ({ kind: 'ams' as const, unit: 0, slot: s });
    // Slots 0 and 1 are both a green a person calls the same, about equally near (see the test above); slot 2 is black.
    const tied = (
      grams: number,
      spools: { slot: number; remaining_grams: number }[],
      trayOverrides: Partial<AmsTray>[] = [{}, {}],
    ) =>
      mapFilaments({
        filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42', used_grams: grams })],
        ams: [
          amsUnit(0, [
            tray(0, { material: 'PLA', color_hex: '#228B22FF', ...trayOverrides[0] }),
            tray(1, { material: 'PLA', color_hex: '#61C680FF', ...trayOverrides[1] }),
            tray(2, { material: 'PLA', color_hex: '#000000FF' }),
          ]),
        ],
        external_spool: null,
        spools: spools.map((spool) => ({ target: slot(spool.slot), remaining_grams: spool.remaining_grams })),
      });

    it('takes the slot whose spool has enough when the other is known to be short, and says so', () => {
      for (const [enoughSlot, shortSlot] of [
        [0, 1],
        [1, 0],
      ] as const) {
        const res = tied(40, [
          { slot: enoughSlot, remaining_grams: 300 },
          { slot: shortSlot, remaining_grams: 12 },
        ]);
        expect(res.blockers).toEqual([]);
        expect(res.entries[0]).toMatchObject({
          status: 'mapped',
          match_kind: 'auto_color',
          target: slot(enoughSlot),
          decided_by_weight: true,
        });
        expect(res.print_mapping).not.toBeNull();
        expect(res.warnings.filter((w) => w.code === 'low_filament')).toEqual([]);
      }
    });

    it("also counts a Bambu spool's own estimate where the copy has no weight", () => {
      const res = tied(
        40,
        [],
        [
          { remain_percent: 2, nominal_weight_g: 1000 },
          { remain_percent: 90, nominal_weight_g: 1000 },
        ],
      );
      expect(res.entries[0]).toMatchObject({ status: 'mapped', target: slot(1), decided_by_weight: true });
    });

    it('stays ambiguous when both have enough, or neither has', () => {
      for (const [a, b] of [
        [300, 500],
        [5, 12],
      ] as const) {
        const res = tied(40, [
          { slot: 0, remaining_grams: a },
          { slot: 1, remaining_grams: b },
        ]);
        expect(res.blockers.map((blocker) => blocker.code)).toEqual(['filament_ambiguous']);
        expect(res.entries[0]).toMatchObject({ status: 'ambiguous', candidates: [slot(0), slot(1)] });
        expect(res.entries[0]).not.toHaveProperty('decided_by_weight');
      }
    });

    it('stays ambiguous when a weight is unknown: unknown never wins or loses', () => {
      const oneUnknown = tied(40, [{ slot: 0, remaining_grams: 300 }]);
      expect(oneUnknown.entries[0]).toMatchObject({ status: 'ambiguous' });
      const otherUnknown = tied(40, [{ slot: 1, remaining_grams: 5 }]);
      expect(otherUnknown.entries[0]).toMatchObject({ status: 'ambiguous' });
      const noneKnown = tied(40, []);
      expect(noneKnown.entries[0]).toMatchObject({ status: 'ambiguous' });
    });

    it('does not decide without grams to compare', () => {
      const res = mapFilaments({
        filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42', used_grams: null })],
        ams: [
          amsUnit(0, [
            tray(0, { material: 'PLA', color_hex: '#228B22FF' }),
            tray(1, { material: 'PLA', color_hex: '#61C680FF' }),
          ]),
        ],
        external_spool: null,
        spools: [
          { target: slot(0), remaining_grams: 300 },
          { target: slot(1), remaining_grams: 5 },
        ],
      });
      expect(res.entries[0]).toMatchObject({ status: 'ambiguous' });
    });

    it("never lets weight beat a similar slot that is as near: the choice stays a person's", () => {
      // A `similar` slot as near as the `same` one: weight never beats the colour rules.
      const res = mapFilaments({
        filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42', used_grams: 40 })],
        ams: [
          amsUnit(0, [
            tray(0, { material: 'PLA', color_hex: '#228B22FF' }),
            tray(1, { material: 'PLA', color_hex: '#8FD3A4FF' }),
          ]),
        ],
        external_spool: null,
        spools: [
          { target: slot(0), remaining_grams: 5 },
          { target: slot(1), remaining_grams: 300 },
        ],
      });
      expect(res.entries[0]).toMatchObject({ status: 'ambiguous' });
      expect(res.entries[0]).not.toHaveProperty('decided_by_weight');
    });

    it('keeps a clear colour winner with little filament, and warns about it (low_filament)', () => {
      const res = mapFilaments({
        filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42', used_grams: 40 })],
        ams: [
          amsUnit(0, [
            tray(0, { material: 'PLA', color_hex: '#00A040FF' }),
            tray(1, { material: 'PLA', color_hex: '#61C680FF' }),
          ]),
        ],
        external_spool: null,
        spools: [
          { target: slot(0), remaining_grams: 10 },
          { target: slot(1), remaining_grams: 500 },
        ],
      });
      expect(res.entries[0]).toMatchObject({ status: 'mapped', match_kind: 'auto_color', target: slot(0) });
      expect(res.entries[0]).not.toHaveProperty('decided_by_weight');
      expect(res.warnings).toContainEqual({
        code: 'low_filament',
        scope: 'job',
        target: slot(0),
        required_grams: 40,
        remaining_grams: 10,
        estimated: false,
      });
    });
  });

  it.each<[string, string, number | null, string]>([
    ['#3CB371', '#61C680', null, 'the next is less than twice as far'],
    ['#00A040', '#61C680', 0, 'the next is more than twice as far and far enough to see'],
    ['#00B044', '#00B347', null, 'twice as far, but closer than one just noticeable difference'],
  ])('defines "clearly nearer" for %s and %s (winner %s): %s', (first, second, winner) => {
    const d1 = distance('#00AE42', first);
    const d2 = distance('#00AE42', second);
    const clearly = d2 >= CLEARLY_NEARER_RATIO * d1 && d2 - d1 >= CLEARLY_NEARER_GAP;
    expect(clearly).toBe(winner !== null);

    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: `${first}FF` }),
          tray(1, { material: 'PLA', color_hex: `${second}FF` }),
        ]),
      ],
      external_spool: null,
    });
    if (winner === null) {
      expect(res.blockers.map((b) => b.code)).toEqual(['filament_ambiguous']);
    } else {
      expect(res.blockers).toEqual([]);
      expect(res.entries[0]?.target).toEqual(slot(winner));
    }
  });

  it('never guesses the nearest slot when none of the material has the same colour', () => {
    // Orange is nearer to red than blue is, but it is not red: a person chooses.
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FF0000' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#FF6A13FF' }),
          tray(1, { material: 'PLA', color_hex: '#0000FFFF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.print_mapping).toBeNull();
    expect(res.blockers[0]).toMatchObject({ code: 'filament_ambiguous', candidates: [slot(0), slot(1)] });
  });

  it('takes the only slot of the material silently when its colour is the same, and warns only when different', () => {
    const blackSlot = [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#161616FF' })])];

    const black = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#000000' })],
      ams: blackSlot,
      external_spool: null,
    });
    expect(black.blockers).toEqual([]);
    expect(black.warnings).toEqual([]);
    expect(black.entries[0]).toMatchObject({ match_kind: 'auto_color', target: slot(0) });

    const white = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FFFFFF' })],
      ams: blackSlot,
      external_spool: null,
    });
    expect(white.blockers).toEqual([]);
    expect(white.entries[0]).toMatchObject({ match_kind: 'auto_material', target: slot(0) });
    expect(white.warnings).toEqual([
      {
        code: 'color_mismatch',
        scope: 'job',
        filament_id: 1,
        target: slot(0),
        expected: '#FFFFFF',
        actual: '#161616',
      },
    ]);
  });

  it.each([null, '#00000000'])(
    'never prefers a slot without a colour or a clear one (%s) over one that fits',
    (other) => {
      const res = mapFilaments({
        filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
        ams: [
          amsUnit(0, [
            tray(0, { material: 'PLA', color_hex: other }),
            tray(1, { material: 'PLA', color_hex: '#3F8E43FF' }),
          ]),
        ],
        external_spool: null,
      });

      expect(res.blockers).toEqual([]);
      expect(res.warnings).toEqual([]);
      expect(res.entries[0]).toMatchObject({ match_kind: 'auto_color', target: slot(1) });
    },
  );

  it("takes 00000000 as Bambu's clear: equal to OrcaSlicer's #000000 for a synced clear slot", () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#000000' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PETG', color_hex: '#00000000' }),
          tray(1, { material: 'PETG', color_hex: '#FFFFFFFF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.blockers).toEqual([]);
    // Warned until a sliced file proves the premise: black on clear is a strong deviation should it be wrong.
    expect(res.warnings).toEqual([
      {
        code: 'color_mismatch',
        scope: 'job',
        filament_id: 1,
        target: slot(0),
        expected: '#000000',
        actual: '#00000000',
      },
    ]);
    expect(res.entries[0]).toMatchObject({ match_kind: 'auto_exact', target: slot(0) });
  });

  it('lets a person choose when #000000 could mean the clear slot or a black one', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#000000' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PETG', color_hex: '#00000000' }),
          tray(1, { material: 'PETG', color_hex: '#161616FF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.print_mapping).toBeNull();
    expect(res.blockers).toEqual([
      {
        code: 'filament_ambiguous',
        scope: 'job',
        filament_id: 1,
        expected: 'PETG',
        candidates: [slot(0), slot(1)],
      },
    ]);
  });

  it.each<[string, string]>([
    ['#0A2989', '#0A2989'],
    ['#000000FF', '#000000'],
  ])(
    'warns about a clear slot for %s with the alpha shown, never as "#000000 but #000000"',
    (wanted, shown) => {
      const res = mapFilaments({
        filaments: [filament(1, { type: 'PETG', color_hex: wanted })],
        ams: [amsUnit(0, [tray(0, { material: 'PETG', color_hex: '#00000000' })])],
        external_spool: null,
      });

      expect(res.entries[0]).toMatchObject({ match_kind: 'auto_material', target: slot(0) });
      expect(res.warnings).toEqual([
        {
          code: 'color_mismatch',
          scope: 'job',
          filament_id: 1,
          target: slot(0),
          expected: shown,
          actual: '#00000000',
        },
      ]);
    },
  );

  it('warns color_unknown when the slot reports no colour at all', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#000000' })],
      ams: [amsUnit(0, [tray(0, { material: 'PLA', color_hex: null })])],
      external_spool: null,
    });

    expect(res.entries[0]).toMatchObject({ match_kind: 'auto_material', target: slot(0) });
    expect(res.warnings).toEqual([
      { code: 'color_unknown', scope: 'job', filament_id: 1, target: slot(0), expected: '#000000' },
    ]);
  });

  it('still lets one equal RGB win over a nearer-looking slot of the same colour', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#00B044FF' }),
          tray(1, { material: 'PLA', color_hex: '#00AE42FF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.entries[0]).toMatchObject({ match_kind: 'auto_exact', target: slot(1) });
  });

  it('warns about a slot chosen by hand only when its colour is different', () => {
    const ams = [
      amsUnit(0, [
        tray(0, { material: 'PLA', color_hex: '#1F6C3FFF' }),
        tray(1, { material: 'PLA', color_hex: '#FFFFFFFF' }),
      ]),
    ];
    const byHand = (s: number) =>
      mapFilaments({
        filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
        ams,
        external_spool: null,
        overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: s } }],
      });

    expect(byHand(0).warnings).toEqual([]);
    expect(byHand(1).warnings.map((w) => [w.code, w.expected, w.actual])).toEqual([
      ['color_mismatch', '#00AE42', '#FFFFFF'],
    ]);
  });

  it('maps a filament to a slot of its colour left over after an override took another', () => {
    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PLA', color_hex: '#00AE42' }),
        filament(2, { type: 'PLA', color_hex: '#00AE42' }),
      ],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#00AE42FF' }),
          tray(1, { material: 'PLA', color_hex: '#3F8E43FF' }),
        ]),
      ],
      external_spool: null,
      overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: 0 } }],
    });

    expect(res.blockers).toEqual([]);
    expect(res.entries.map((e) => [e.match_kind, e.target])).toEqual([
      ['manual', slot(0)],
      ['auto_color', slot(1)],
    ]);
  });

  it('still never lets two automatically mapped filaments share a tray through a colour match', () => {
    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PLA', color_hex: '#FFFFFF' }),
        filament(2, { type: 'PLA', color_hex: '#F0F0F0' }),
      ],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#FFFFFFFF' }),
          tray(1, { material: 'PLA', color_hex: '#000000FF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.print_mapping).toBeNull();
    expect(res.blockers.map((b) => [b.code, b.filament_id])).toEqual([
      ['filament_ambiguous', 1],
      ['filament_ambiguous', 2],
    ]);
  });

  it('keeps every mapping the rule of equal RGB made (no queued job changes its mapping at the update)', () => {
    // The rule before: one equal RGB among the slots of the material (alpha ignored), or else the only slot of the
    // material. With alpha values: clear `00000000`, opaque black with its alpha, a translucent orange.
    const palette = [
      '#FFFFFF',
      '#F5F5F5',
      '#000000',
      '#161616',
      '#00AE42',
      '#1F6C3F',
      '#FF0000',
      '#0000FF',
      null,
      '#00000000',
      '#000000FF',
      '#FF911A80',
      '#FF911A',
    ];
    const isClear = (c: string | null) =>
      c !== null && c.length === 9 && Number.parseInt(c.slice(7), 16) <= CLEAR_ALPHA_MAX;
    // The two deliberate changes, both for a clear slot equal to the file's colour only by its RGB:
    //   (a) both colours give an alpha and only one is clear (opaque black against clear; OrcaSlicer never writes an
    //       alpha into a file, so a file with one is rare): no longer an equal colour;
    //   (b) the file gives no alpha (OrcaSlicer's `#000000` for a synced clear slot) and another slot of the material
    //       is the same colour: a person chooses (ambiguous), never another slot.
    let deliberate = 0;
    const materials = ['PLA', 'PETG'];
    const before = (wanted: string | null, trays: { material: string; color: string | null }[]) => {
      const ofMaterial = trays.map((t, i) => ({ ...t, i })).filter((t) => t.material === 'PLA');
      const equal = ofMaterial.filter((t) => wanted !== null && rgbKey(t.color) === rgbKey(wanted));
      if (equal.length === 1) return equal[0]!.i;
      if (equal.length === 0 && ofMaterial.length === 1) return ofMaterial[0]!.i;
      return null;
    };
    let compared = 0;
    for (const wanted of palette) {
      for (const c0 of palette) {
        for (const c1 of palette) {
          for (const m1 of materials) {
            const trays = [
              { material: 'PLA', color: c0 },
              { material: m1, color: c1 },
            ];
            const old = before(wanted, trays);
            if (old === null) continue;
            const res = mapFilaments({
              filaments: [filament(1, { type: 'PLA', color_hex: wanted })],
              ams: [
                amsUnit(
                  0,
                  trays.map((t, i) => tray(i, { material: t.material, color_hex: t.color })),
                ),
              ],
              external_spool: null,
            });
            const why = `${wanted} on ${JSON.stringify(trays)}`;
            const picked = trays[old]?.color ?? null;
            const byRgb = wanted !== null && rgbKey(picked) === rgbKey(wanted);
            if (byRgb && wanted.length === 9 && picked?.length === 9 && isClear(wanted) !== isClear(picked)) {
              deliberate += 1; // (a)
              continue;
            }
            const alike = trays.some(
              (t, i) =>
                i !== old && t.material === 'PLA' && compareColors(wanted, t.color).judgement === 'same',
            );
            if (byRgb && isClear(picked) && !isClear(wanted) && alike) {
              expect(res.entries[0]?.status, why).toBe('ambiguous'); // (b)
              deliberate += 1;
              continue;
            }
            expect(res.entries[0]?.target, why).toEqual(slot(old));
            compared += 1;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(300);
    expect(deliberate).toBeGreaterThan(0);
  });
});

describe('a slot the AMS is reading (no automatic choice until the read ends, none needed for an equal colour)', () => {
  const slot = (s: number) => ({ kind: 'ams', unit: 0, slot: s });
  const reading = (s: number): AmsTray => ({
    ...tray(s, { material: null, color_hex: null }),
    reading: true,
  });

  it('maps an equal colour during a read elsewhere, but makes no choice by colour until it ends', () => {
    // One equal RGB needs no choice: a job mapped entirely by exact matches starts during a read.
    const exact = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
      ams: [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#00AE42FF' }), reading(1)])],
      external_spool: null,
    });
    expect(exact.blockers).toEqual([]);
    expect(exact.entries[0]).toMatchObject({ match_kind: 'auto_exact', target: slot(0) });

    // A near colour is a choice: the spool being read could be the same green.
    const near = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
      ams: [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#3F8E43FF' }), reading(1)])],
      external_spool: null,
    });
    expect(near.print_mapping).toBeNull();
    expect(near.blockers).toEqual([{ code: 'ams_reading', scope: 'job', filament_id: 1, target: slot(1) }]);
    expect(near.entries[0]).toMatchObject({ status: 'unmapped', target: null, candidates: [slot(0)] });
  });

  it('holds up only the filaments that need a choice: the exact one of a job is mapped, the other waits', () => {
    const res = mapFilaments({
      filaments: [
        filament(1, { type: 'PLA', color_hex: '#00AE42' }),
        filament(2, { type: 'PLA', color_hex: '#FFFFFF' }),
      ],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#00AE42FF' }),
          tray(1, { material: 'PLA', color_hex: '#F9DFB9FF' }),
          reading(2),
        ]),
      ],
      external_spool: null,
    });
    expect(res.blockers).toEqual([{ code: 'ams_reading', scope: 'job', filament_id: 2, target: slot(2) }]);
    expect(res.entries[0]).toMatchObject({ match_kind: 'auto_exact', target: slot(0) });
  });

  it('waits when no slot holds the material yet, or for a clear slot that only #000000 matches', () => {
    const none = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#000000' })],
      ams: [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#00AE42FF' }), reading(1)])],
      external_spool: null,
    });
    expect(none.blockers.map((b) => b.code)).toEqual(['ams_reading']);

    const clear = mapFilaments({
      filaments: [filament(1, { type: 'PETG', color_hex: '#000000' })],
      ams: [amsUnit(0, [tray(0, { material: 'PETG', color_hex: '#00000000' }), reading(1)])],
      external_spool: null,
    });
    expect(clear.blockers.map((b) => b.code)).toEqual(['ams_reading']);
  });

  it('does not take "the only slot of the material" while another slot is read', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#FFFFFF' })],
      ams: [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#000000FF' }), reading(3)])],
      external_spool: null,
    });

    expect(res.blockers.map((b) => b.code)).toEqual(['ams_reading']);
  });

  it('waits with a manual choice of the slot being read, and keeps a manual choice of another slot', () => {
    const ams = [amsUnit(0, [tray(0, { material: 'PLA', color_hex: '#00AE42FF' }), reading(1)])];
    const byHand = (s: number) =>
      mapFilaments({
        filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
        ams,
        external_spool: null,
        overrides: [{ filament_id: 1, target: { kind: 'ams', unit: 0, slot: s } }],
      });

    expect(byHand(1).blockers).toEqual([
      { code: 'ams_reading', scope: 'job', filament_id: 1, target: slot(1) },
    ]);
    expect(byHand(0).blockers).toEqual([]);
    expect(byHand(0).entries[0]).toMatchObject({ match_kind: 'manual', target: slot(0) });
  });

  it('maps as before once the read is over', () => {
    const res = mapFilaments({
      filaments: [filament(1, { type: 'PLA', color_hex: '#00AE42' })],
      ams: [
        amsUnit(0, [
          tray(0, { material: 'PLA', color_hex: '#00AE42FF' }),
          tray(1, { material: 'PETG', color_hex: '#FFFFFFFF' }),
        ]),
      ],
      external_spool: null,
    });

    expect(res.blockers).toEqual([]);
    expect(res.entries[0]).toMatchObject({ match_kind: 'auto_exact', target: slot(0) });
  });
});
