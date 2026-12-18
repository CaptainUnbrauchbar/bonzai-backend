// Between the app's items and the spool copy.

import { describe, expect, it } from 'vitest';
import { AppItemSchema, type AppItem } from '../../src/adapters/app/client.ts';
import {
  appItemCreateOf,
  colorHexOf,
  copyRowOf,
  nfcUidOf,
  PRESET_NAME_MAX,
  rangeOf,
  rangeText,
  rowsOf,
  trayUuidOf,
} from '../../src/services/spools/mapping.ts';
import { SpoolCreateSchema } from '../../src/shared/spools.ts';

const item = (id: number, attributes: AppItem['attributes'], extra: Partial<AppItem> = {}): AppItem => ({
  id,
  item_type: 'filament',
  name: `Spool ${id}`,
  quantity: 500,
  attributes,
  updated_at: '2026-12-18T10:00:00Z',
  ...extra,
});

describe('values of the app', () => {
  it.each([
    ['230–250', { min: 230, max: 250 }],
    ['240', { min: 240, max: 240 }],
    [240, { min: 240, max: 240 }],
    ['250-230', { min: 230, max: 250 }],
    ['230 bis 250 °C', { min: 230, max: 250 }],
    ['62,5', { min: 62.5, max: 62.5 }],
    ['hot', null],
    ['1–2–3', null],
    [true, null],
    [undefined, null],
  ] as const)('reads the range %s', (value, expected) => {
    expect(rangeOf(value)).toEqual(expected);
  });

  it('writes a range as the app stores it', () => {
    expect(rangeText(230, 250)).toBe('230–250');
    expect(rangeText(240, 240)).toBe('240');
    expect(rangeText(240, undefined)).toBe('240');
    expect(rangeText(undefined, undefined)).toBeUndefined();
  });

  it.each([
    ['#1a1a1a', '#1A1A1A'],
    ['FFAA00', '#FFAA00'],
    ['#FFAA00CC', '#FFAA00'],
    ['red', null],
    [123, null],
  ] as const)('reads the colour %s', (value, expected) => {
    expect(colorHexOf(value)).toBe(expected);
  });

  it.each([
    ['04a1b2c3d4e5f6', '04A1B2C3D4E5F6'],
    ['04:A1:B2:C3:D4:E5:F6', '04A1B2C3D4E5F6'],
    ['A1B2C3D4', 'A1B2C3D4'],
    ['04A1B2', null],
    ['ZZZZZZZZ', null],
  ])('reads the tag UID %s', (value, expected) => {
    expect(nfcUidOf(value)).toBe(expected);
  });

  // As the app's normalizeTrayUuid (AP-32): spaces, colons and dashes dropped, never all zeros.
  it.each([
    ['a1b2c3d4e5f60718293a4b5c6d7e8f90', 'A1B2C3D4E5F60718293A4B5C6D7E8F90'],
    ['A1B2C3D4-E5F6-0718-293A-4B5C6D7E8F90', 'A1B2C3D4E5F60718293A4B5C6D7E8F90'],
    [' A1B2 C3D4:E5F6 0718 293A 4B5C 6D7E 8F90 ', 'A1B2C3D4E5F60718293A4B5C6D7E8F90'],
    ['0'.repeat(32), null],
    ['A1B2C3D4E5F60718293A4B5C6D7E8F9', null],
  ])('reads the AMS spool ID %s', (value, expected) => {
    expect(trayUuidOf(value)).toBe(expected);
  });
});

describe('copyRowOf', () => {
  it("takes the app's OrcaSlicer preset of the spool's category, as one trimmed line", () => {
    const preset = (value: unknown) =>
      copyRowOf(item(1, { material: 'PLA' }, { slicer_preset: value } as Partial<AppItem>), 'x')
        ?.slicer_preset;
    expect(preset(' Sunlu PLA+ @BBL P2S ')).toBe('Sunlu PLA+ @BBL P2S');
    expect([preset(null), preset(undefined), preset(''), preset('  '), preset('a\nb'), preset(3)]).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it("drops a preset name that breaks the app's rule (one line, at most 120 characters) rather than cut it", () => {
    const preset = (value: string) =>
      copyRowOf(item(1, { material: 'PLA' }, { slicer_preset: value } as Partial<AppItem>), 'x')
        ?.slicer_preset;
    const longest = `${'Ä'.repeat(PRESET_NAME_MAX - 9)} @BBL P2S`; // characters, not UTF-16 units or bytes
    expect(longest).toHaveLength(PRESET_NAME_MAX);
    expect(preset(longest)).toBe(longest);
    expect(preset(` ${longest} `)).toBe(longest); // the spaces around do not count
    expect(preset(`${longest}x`)).toBeNull();
    expect(preset('😀'.repeat(PRESET_NAME_MAX))).toBe('😀'.repeat(PRESET_NAME_MAX));
    for (const broken of [
      'a\rb',
      'a\tb',
      'a\u0000b',
      'a\u0007b',
      'a\u001bb',
      'a\u007fb',
      'a\u0085b',
      'a\u2028b',
    ])
      expect(preset(broken)).toBeNull();
  });

  it('keeps an item whose preset is no string, as without one', () => {
    const parsed = AppItemSchema.parse({ ...item(1, { material: 'PLA' }), slicer_preset: 42 });
    expect(parsed.slicer_preset).toBeNull();
    expect(AppItemSchema.parse(item(2, {})).slicer_preset).toBeUndefined(); // an app without the field
  });

  it('takes what scanning, loading and printing need', () => {
    const row = copyRowOf(
      item(7, {
        material: ' PETG ',
        hersteller: 'eSUN',
        farbe_name: 'Black',
        farbe_hex: '#1a1a1a',
        durchmesser_mm: '1,75',
        temp_duese: '230–250',
        temp_bett: 70,
        nenngewicht_g: 1000,
        nfc_uid: '04a1b2c3d4e5f6',
        bambu_tray_uuid: '0123456789abcdef0123456789abcdef',
        tray_info_idx: 'GFG99',
        notes_extra: 'ignored',
      }),
      '2026-12-18T11:00:00Z',
    );

    expect(row).toEqual({
      app_id: 7,
      name: 'Spool 7',
      material: 'PETG',
      color_name: 'Black',
      color_hex: '#1A1A1A',
      maker: 'eSUN',
      diameter_mm: 1.75,
      nozzle_temp_min: 230,
      nozzle_temp_max: 250,
      bed_temp_min: 70,
      bed_temp_max: 70,
      quantity_g: 500,
      nominal_weight_g: 1000,
      nfc_uid: '04A1B2C3D4E5F6',
      bambu_tray_uuid: '0123456789ABCDEF0123456789ABCDEF',
      tray_info_idx: 'GFG99',
      filament_id: 'GFG99',
      slicer_preset: null, // an app without the field (v1.9.0)
      updated_at: '2026-12-18T10:00:00Z',
      synced_at: '2026-12-18T11:00:00Z',
    });
  });

  it("prefers the app's filament_id, and takes no all-zero Bambu spool ID", () => {
    const row = copyRowOf(
      item(1, { material: 'PLA', bambu_tray_uuid: '0'.repeat(32) }, { filament_id: 'GFL99' }),
      'now',
    );
    expect(row).toMatchObject({ tray_info_idx: null, filament_id: 'GFL99', bambu_tray_uuid: null });
    expect(SpoolCreateSchema.safeParse({ material: 'PLA', bambu_tray_uuid: '0'.repeat(32) }).success).toBe(
      false,
    );
    expect(
      SpoolCreateSchema.safeParse({ material: 'PLA', nfc_uid: '04A1B2C3D4E5F6', tray_info_idx: 'G' }).success,
    ).toBe(false);
  });

  it('leaves what it cannot read empty, and skips an item that is not filament', () => {
    const row = copyRowOf(item(1, { farbe_hex: 'red', nfc_uid: 'nope', temp_duese: 'hot' }), 'now');
    expect(row).toMatchObject({ material: null, color_hex: null, nfc_uid: null, nozzle_temp_min: null });
    expect(copyRowOf(item(2, {}, { item_type: 'part' }), 'now')).toBeNull();
  });
});

describe('rowsOf', () => {
  it('gives a tag UID held twice to the spool changed last only', () => {
    const { rows, duplicates } = rowsOf(
      [
        item(1, { nfc_uid: '04A1B2C3D4E5F6' }, { updated_at: '2026-12-01T00:00:00Z' }),
        item(2, { nfc_uid: '04A1B2C3D4E5F6' }, { updated_at: '2026-12-10T00:00:00Z' }),
        item(3, { nfc_uid: '04A1B2C3D4E5F7' }),
      ],
      'now',
    );

    expect(duplicates).toBe(1);
    expect(Object.fromEntries(rows.map((row) => [row.app_id, row.nfc_uid]))).toEqual({
      1: null,
      2: '04A1B2C3D4E5F6',
      3: '04A1B2C3D4E5F7',
    });
  });
});

describe('appItemCreateOf', () => {
  it('maps the form onto the app’s filament attributes', () => {
    const input = SpoolCreateSchema.parse({
      material: 'PLA',
      variant: 'Basic',
      maker: 'Bambu Lab',
      color_name: 'White',
      color_hex: 'ffffff',
      diameter_mm: 1.75,
      nozzle_temp_min: 190,
      nozzle_temp_max: 230,
      bed_temp_min: 55,
      nominal_weight_g: 1000,
      empty_weight_g: 256,
      nfc_uid: '04a1b2c3d4e5f6',
      tray_info_idx: 'GFA00',
    });

    expect(appItemCreateOf(input)).toEqual({
      item_type: 'filament',
      category: 'Filament',
      quantity: 1000,
      attributes: {
        material: 'PLA',
        zusatz: 'Basic',
        hersteller: 'Bambu Lab',
        farbe_name: 'White',
        farbe_hex: '#FFFFFF',
        durchmesser_mm: 1.75,
        temp_duese: '190–230',
        temp_bett: '55',
        nenngewicht_g: 1000,
        leergewicht_g: 256,
        nfc_uid: '04A1B2C3D4E5F6',
        tray_info_idx: 'GFA00',
      },
    });
  });

  it('leaves the quantity to the app when the empty and gross weight give it, and keeps a given one', () => {
    const base = { material: 'PLA', nfc_uid: '04A1B2C3D4E5F6', nominal_weight_g: 1000 };
    expect(
      appItemCreateOf(SpoolCreateSchema.parse({ ...base, empty_weight_g: 200, gross_weight_g: 900 })),
    ).not.toHaveProperty('quantity');
    expect(appItemCreateOf(SpoolCreateSchema.parse({ ...base, quantity_g: 420 })).quantity).toBe(420);
    expect(
      appItemCreateOf(SpoolCreateSchema.parse({ material: 'PLA', nfc_uid: '04A1B2C3D4E5F6' })),
    ).not.toHaveProperty('quantity');
  });

  it('needs a tag UID or a Bambu spool ID, and ordered temperatures', () => {
    const missing = SpoolCreateSchema.safeParse({ material: 'PLA' });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues[0]).toMatchObject({ message: 'spoolIdentifier', path: ['nfc_uid'] });
    const reversed = SpoolCreateSchema.safeParse({
      material: 'PLA',
      bambu_tray_uuid: '0123456789abcdef0123456789abcdef',
      nozzle_temp_min: 250,
      nozzle_temp_max: 200,
    });
    expect(reversed.error?.issues[0]).toMatchObject({
      message: 'spoolTemperatures',
      path: ['nozzle_temp_max'],
    });
  });
});
