import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  normalizeColorHex,
  normalizeZipPath,
  parseMd5,
  parseModelSettingsXml,
  parsePlateJson,
  parseProjectSettingsJson,
  parseSliceInfoXml,
} from '../../src/services/threemf/metadata.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import {
  isKnownPlateType,
  normalizePlateType,
  PLATE_TYPES,
  PlateTypeSchema,
} from '../../src/shared/plate.ts';

function expectValidationError(fn: () => unknown): AppError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const appErr = err as AppError;
    expect(appErr.code).toBe('validation_error');
    expect(appErr.status).toBe(400);
    return appErr;
  }
  throw new Error('Expected validation_error to be thrown');
}

describe('plate types (B16)', () => {
  it.each(PLATE_TYPES)('recognises canonical plate type %s', (plateType) => {
    expect(isKnownPlateType(plateType)).toBe(true);
    expect(PlateTypeSchema.safeParse(plateType).success).toBe(true);
    expect(normalizePlateType(plateType)).toBe(plateType);
  });

  it.each([
    ['Textured PEI Plate', 'textured_plate'],
    ['textured pei plate', 'textured_plate'],
    ['Cool Plate', 'cool_plate'],
    ['Engineering Plate', 'eng_plate'],
    ['engineering_plate', 'eng_plate'],
    ['High Temp Plate', 'hot_plate'],
    ['Smooth High Temp Plate', 'hot_plate'],
    ['Smooth PEI Plate', 'hot_plate'],
    ['Textured Cool Plate', 'textured_cool_plate'],
    ['Supertack Plate', 'supertack_plate'],
    ['Cool Plate (SuperTack)', 'supertack_plate'],
    ['Bambu Cool Plate SuperTack', 'supertack_plate'],
  ])('normalises slicer display name %s → %s', (raw, expected) => {
    expect(normalizePlateType(raw)).toBe(expected);
  });

  it.each([null, undefined, '', '   ', 'auto', 'AUTO', 'unknown', '0'])(
    'treats %s as unset (null)',
    (raw) => {
      expect(normalizePlateType(raw)).toBeNull();
    },
  );

  it('preserves an unrecognised future plate type trimmed instead of losing it', () => {
    expect(normalizePlateType('  Future Cryo Plate  ')).toBe('Future Cryo Plate');
    expect(isKnownPlateType('Future Cryo Plate')).toBe(false);
  });
});

describe('primitive helpers', () => {
  it.each([
    ['#ffaa00', '#FFAA00'],
    ['FFAA00', '#FFAA00'],
    ['#001122aa', '#001122AA'],
    ['001122FF', '#001122FF'],
    ['  #abc123  ', '#ABC123'],
    ['', null],
    ['#12345', null],
    ['#GGGGGG', null],
    [null, null],
    [undefined, null],
  ])('normalizeColorHex(%s) → %s', (input, expected) => {
    expect(normalizeColorHex(input)).toBe(expected);
  });

  it.each([
    ['Metadata/slice_info.config', 'Metadata/slice_info.config'],
    ['Metadata\\plate_1.gcode', 'Metadata/plate_1.gcode'],
    ['./Metadata/plate_1.png', 'Metadata/plate_1.png'],
    ['/Metadata/plate_1.png', 'Metadata/plate_1.png'],
    ['Metadata/../secret.txt', null],
    ['../evil.gcode', null],
    ['Metadata/', null],
    ['Metadata/plate\0.gcode', null],
    ['', null],
  ])('normalizeZipPath(%s) → %s', (input, expected) => {
    expect(normalizeZipPath(input)).toBe(expected);
  });

  it.each([
    ['6c196557369032c6c4dd846594a41bd5\r\n', '6C196557369032C6C4DD846594A41BD5'],
    ['6C196557369032C6C4DD846594A41BD5', '6C196557369032C6C4DD846594A41BD5'],
    ['not-an-md5', null],
    ['6C196557369032C6', null],
    ['', null],
  ])('parseMd5(%s) → %s', (input, expected) => {
    expect(parseMd5(input)).toBe(expected);
  });
});

describe('parseSliceInfoXml', () => {
  it('parses header, single plate, multiple filaments (OrcaSlicer OF... and Bambu GF...) and objects', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <header>
    <header_item key="X-BBL-Client-Type" value="slicer"/>
    <header_item key="X-BBL-Client-Version" value="02.05.04.00"/>
  </header>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="printer_model_id" value="N7"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="prediction" value="5450"/>
    <metadata key="weight" value="26.91"/>
    <metadata key="support_used" value="true"/>
    <object identify_id="139" name="Nut &amp; Bolt" skipped="false"/>
    <object identify_id="69" name="Cover &quot;A&quot;" skipped="true"/>
    <filament id="3" tray_info_idx="GFG97" type="PCTG" color="#112233ff" used_m="1.10" used_g="3.40"/>
    <filament id="1" tray_info_idx="OFu1evlr" type="PETG" color="#ffffff" used_m="5.20" used_g="15.50"/>
  </plate>
</config>`;

    const info = parseSliceInfoXml(xml);

    expect(info.slicer_version).toBe('02.05.04.00');
    expect([...info.plates.keys()]).toEqual([1]);
    const plate = info.plates.get(1);
    expect(plate).toEqual({
      index: 1,
      printer_model_id: 'N7',
      nozzle_diameter: 0.4,
      prediction_seconds: 5450,
      weight_grams: 26.91,
      support_used: true,
      filaments: [
        {
          id: 1,
          type: 'PETG',
          color_hex: '#FFFFFF',
          tray_info_idx: 'OFu1evlr',
          used_grams: 15.5,
          used_meters: 5.2,
        },
        {
          id: 3,
          type: 'PCTG',
          color_hex: '#112233FF',
          tray_info_idx: 'GFG97',
          used_grams: 3.4,
          used_meters: 1.1,
        },
      ],
      objects: [
        { id: 139, name: 'Nut & Bolt', skipped: false },
        { id: 69, name: 'Cover "A"', skipped: true },
      ],
    });
  });

  it('handles empty printer_model_id (OrcaSlicer 2.5.4 CLI) and comma-separated nozzle_diameters', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="2"/>
    <metadata key="printer_model_id" value=""/>
    <metadata key="nozzle_diameters" value="0.6,0.6"/>
    <metadata key="prediction" value="120.7"/>
    <metadata key="weight" value="4.2"/>
    <filament id="1" tray_info_idx="" type="PLA" color="" used_m="1.0" used_g="4.2"/>
  </plate>
</config>`;

    const plate = parseSliceInfoXml(xml).plates.get(2);
    expect(plate).toMatchObject({
      index: 2,
      printer_model_id: null,
      nozzle_diameter: 0.6,
      prediction_seconds: 121,
      weight_grams: 4.2,
      support_used: null,
      filaments: [
        { id: 1, type: 'PLA', color_hex: null, tray_info_idx: null, used_grams: 4.2, used_meters: 1.0 },
      ],
      objects: [],
    });
  });

  it('rejects malformed XML, non-config root, invalid plate index and DOCTYPE/ENTITY declarations', () => {
    const malformed = expectValidationError(() => parseSliceInfoXml('<config><plate></config>'));
    expect(malformed.toBody(API_MESSAGES.en).error.message).toContain('Metadata/slice_info.config');
    expect(malformed.toBody(API_MESSAGES.de).error.message).toContain('Metadata/slice_info.config');

    expectValidationError(() => parseSliceInfoXml('<other/>'));
    expectValidationError(() =>
      parseSliceInfoXml('<config><plate><metadata key="index" value="0"/></plate></config>'),
    );
    expectValidationError(() =>
      parseSliceInfoXml(
        '<config><plate><metadata key="index" value="1"/><filament id="0" type="PLA"/></plate></config>',
      ),
    );
    expectValidationError(() =>
      parseSliceInfoXml(
        '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY lol "lol">]><config><plate><metadata key="index" value="1"/></plate></config>',
      ),
    );
  });
});

describe('parseModelSettingsXml', () => {
  it('parses per-plate names, bed types and safe thumbnail paths', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="Left Bracket"/>
    <metadata key="bed_type" value="Textured PEI Plate"/>
    <metadata key="thumbnail_file" value="Metadata/plate_1.png"/>
  </plate>
  <plate>
    <metadata key="plater_id" value="2"/>
    <metadata key="bed_type" value="auto"/>
    <metadata key="thumbnail_file" value="../escape.png"/>
  </plate>
</config>`;

    const plates = parseModelSettingsXml(xml);
    expect(plates.get(1)).toEqual({
      index: 1,
      name: 'Left Bracket',
      plate_type: 'textured_plate',
      thumbnail_file: 'Metadata/plate_1.png',
    });
    expect(plates.get(2)).toEqual({
      index: 2,
      name: null,
      plate_type: null,
      thumbnail_file: null,
    });
  });
});

describe('parseProjectSettingsJson & parsePlateJson', () => {
  it('parses printer_model, nozzle_diameter and curr_bed_type from project_settings.config', () => {
    const settings = parseProjectSettingsJson(
      JSON.stringify({
        printer_model: 'Bambu Lab P2S',
        nozzle_diameter: ['0.4'],
        curr_bed_type: 'Cool Plate (SuperTack)',
      }),
    );

    expect(settings).toEqual({
      printer_model: 'Bambu Lab P2S',
      nozzle_diameter: 0.4,
      plate_type: 'supertack_plate',
    });
  });

  it('ignores legacy non-JSON project_settings.config and rejects broken JSON', () => {
    expect(parseProjectSettingsJson('printer_model = Legacy\n')).toEqual({
      printer_model: null,
      nozzle_diameter: null,
      plate_type: null,
    });
    expectValidationError(() => parseProjectSettingsJson('{ broken json'));
  });

  it('parses plate_N.json bed_type, nozzle_diameter and bbox_objects', () => {
    const info = parsePlateJson(
      JSON.stringify({
        version: 2,
        bed_type: 'textured_plate',
        nozzle_diameter: 0.4,
        bbox_objects: [
          { id: 139, name: 'Bracket', bbox: [5, 10, 100, 120] },
          { id: 140, name: 'NoBox' },
        ],
      }),
      'Metadata/plate_1.json',
    );

    expect(info).toEqual({
      plate_type: 'textured_plate',
      nozzle_diameter: 0.4,
      bbox_objects: [
        { id: 139, name: 'Bracket', bbox: [5, 10, 100, 120] },
        { id: 140, name: 'NoBox', bbox: null },
      ],
    });
    expectValidationError(() => parsePlateJson('not json', 'Metadata/plate_1.json'));
  });
});
