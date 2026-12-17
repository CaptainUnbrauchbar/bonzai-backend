import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  extractThreeMfThumbnail,
  MAX_ARCHIVE_ENTRIES,
  MAX_MD5_BYTES,
  MAX_METADATA_BYTES,
  parseThreeMf,
} from '../../src/services/threemf/index.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { ParsedThreeMfSchema } from '../../src/shared/threemf.ts';
import { buildZip, TINY_PNG, type ZipEntryInput } from './zip-builder.ts';

let workDir: string;
let fileSeq = 0;

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'bonzai-threemf-'));
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function writeTempFile(name: string, data: Buffer | string): string {
  fileSeq += 1;
  const path = join(workDir, `${fileSeq}-${name}`);
  writeFileSync(path, data);
  return path;
}

function md5Hex(data: Buffer | string): string {
  return createHash('md5').update(data).digest('hex').toUpperCase();
}

async function expectValidationError(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const appErr = err as AppError;
    expect(appErr.code).toBe('validation_error');
    expect(appErr.status).toBe(400);
    return appErr;
  }
  throw new Error('Expected validation_error to be thrown');
}

describe('parseThreeMf', () => {
  it('parses a single-plate, single-filament P2S .gcode.3mf with objects, md5 and thumbnail', async () => {
    const gcode = Buffer.from('; Bambu Lab P2S\nG28\nM104 S0\n');
    const md5 = md5Hex(gcode);
    const file = writeTempFile(
      'single-plate.gcode.3mf',
      buildZip([
        { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
        { name: 'Metadata/plate_1.gcode', data: gcode },
        { name: 'Metadata/plate_1.gcode.md5', data: `${md5.toLowerCase()}\n`, deflate: false },
        { name: 'Metadata/plate_1.png', data: TINY_PNG, deflate: false },
        {
          name: 'Metadata/plate_1.json',
          data: JSON.stringify({
            version: 2,
            bed_type: 'textured_plate',
            nozzle_diameter: 0.4,
            bbox_objects: [{ id: 139, name: 'Bracket', bbox: [10, 20, 90, 80] }],
          }),
        },
        {
          name: 'Metadata/model_settings.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="Main Plate"/>
    <metadata key="bed_type" value="Textured PEI Plate"/>
    <metadata key="thumbnail_file" value="Metadata/plate_1.png"/>
  </plate>
</config>`,
        },
        {
          name: 'Metadata/project_settings.config',
          data: JSON.stringify({
            printer_model: 'Bambu Lab P2S',
            nozzle_diameter: ['0.4'],
            curr_bed_type: 'Textured PEI Plate',
          }),
        },
        {
          name: 'Metadata/slice_info.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <header>
    <header_item key="X-BBL-Client-Type" value="slicer"/>
    <header_item key="X-BBL-Client-Version" value="02.05.04.00"/>
  </header>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="printer_model_id" value="N7"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="prediction" value="1020"/>
    <metadata key="weight" value="14.25"/>
    <metadata key="support_used" value="false"/>
    <object identify_id="139" name="Bracket" skipped="false"/>
    <filament id="1" tray_info_idx="OFu1evlr" type="PETG" color="#FFFFFF" used_m="4.75" used_g="14.25"/>
  </plate>
</config>`,
        },
      ]),
    );

    const parsed = await parseThreeMf(file);

    expect(ParsedThreeMfSchema.parse(parsed)).toEqual({
      printer_model_id: 'N7',
      printer_model: 'Bambu Lab P2S',
      nozzle_diameter: 0.4,
      slicer_version: '02.05.04.00',
      plates: [
        {
          index: 1,
          name: 'Main Plate',
          gcode_entry: 'Metadata/plate_1.gcode',
          gcode_size_bytes: gcode.length,
          md5,
          prediction_seconds: 1020,
          weight_grams: 14.25,
          plate_type: 'textured_plate',
          nozzle_diameter: 0.4,
          printer_model_id: 'N7',
          support_used: false,
          has_thumbnail: true,
          thumbnail_entry: 'Metadata/plate_1.png',
          filaments: [
            {
              id: 1,
              type: 'PETG',
              color_hex: '#FFFFFF',
              tray_info_idx: 'OFu1evlr',
              used_grams: 14.25,
              used_meters: 4.75,
            },
          ],
          objects: [{ id: 139, name: 'Bracket', skipped: false, bbox: [10, 20, 90, 80] }],
        },
      ],
    });

    const thumb = await extractThreeMfThumbnail(file, 1);
    expect(thumb).toEqual(TINY_PNG);
  });

  it('parses a multi-plate, multi-filament .gcode.3mf with different plate types and sparse filament ids', async () => {
    const gcode1 = Buffer.from('; plate 1\nG28\n');
    const gcode2 = Buffer.from('; plate 2\nG28\nM84\n');
    const file = writeTempFile(
      'multi-plate.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: gcode1 },
        { name: 'Metadata/plate_1.gcode.md5', data: md5Hex(gcode1), deflate: false },
        { name: 'Metadata/plate_1.json', data: JSON.stringify({ bed_type: 'textured_plate' }) },
        { name: 'Metadata/plate_1.png', data: TINY_PNG, deflate: false },
        { name: 'Metadata/plate_2.gcode', data: gcode2 },
        { name: 'Metadata/plate_2.gcode.md5', data: md5Hex(gcode2), deflate: false },
        { name: 'Metadata/plate_2.json', data: JSON.stringify({ bed_type: 'supertack_plate' }) },
        { name: 'Metadata/plate_2_small.png', data: TINY_PNG, deflate: false },
        {
          name: 'Metadata/project_settings.config',
          data: JSON.stringify({ printer_model: 'Bambu Lab P2S', nozzle_diameter: ['0.4'] }),
        },
        {
          name: 'Metadata/slice_info.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="2"/>
    <metadata key="printer_model_id" value="N7"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="prediction" value="3600"/>
    <metadata key="weight" value="42.5"/>
    <object identify_id="201" name="Lid" skipped="false"/>
    <object identify_id="202" name="Latch" skipped="false"/>
    <filament id="4" tray_info_idx="GFU98" type="TPU" color="#161616FF" used_m="2.1" used_g="7.5"/>
    <filament id="1" tray_info_idx="OFa1b2c3" type="PLA" color="#FFAA00" used_m="11.5" used_g="35.0"/>
  </plate>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="printer_model_id" value="N7"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="prediction" value="900"/>
    <metadata key="weight" value="10.0"/>
    <filament id="2" tray_info_idx="GFG97" type="PCTG" color="#00AAFF" used_m="3.2" used_g="10.0"/>
  </plate>
</config>`,
        },
      ]),
    );

    const parsed = await parseThreeMf(file);

    expect(parsed.plates.map((p) => p.index)).toEqual([1, 2]);
    expect(parsed.plates[0]).toMatchObject({
      index: 1,
      plate_type: 'textured_plate',
      md5: md5Hex(gcode1),
      thumbnail_entry: 'Metadata/plate_1.png',
      filaments: [{ id: 2, type: 'PCTG', tray_info_idx: 'GFG97', color_hex: '#00AAFF', used_grams: 10 }],
    });
    expect(parsed.plates[1]).toMatchObject({
      index: 2,
      plate_type: 'supertack_plate',
      md5: md5Hex(gcode2),
      thumbnail_entry: 'Metadata/plate_2_small.png',
      filaments: [
        { id: 1, type: 'PLA', tray_info_idx: 'OFa1b2c3', color_hex: '#FFAA00', used_grams: 35 },
        { id: 4, type: 'TPU', tray_info_idx: 'GFU98', color_hex: '#161616FF', used_grams: 7.5 },
      ],
      objects: [
        { id: 201, name: 'Lid', skipped: false, bbox: null },
        { id: 202, name: 'Latch', skipped: false, bbox: null },
      ],
    });
    expect(await extractThreeMfThumbnail(file, 2)).toEqual(TINY_PNG);
  });

  it('handles an OrcaSlicer single-plate upload of plate 2 when thumbnails of all plates are present (spike A)', async () => {
    const gcode2 = Buffer.from('; only plate 2 was uploaded\nG28\n');
    const file = writeTempFile(
      'orca-upload-plate2.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.png', data: TINY_PNG, deflate: false },
        { name: 'Metadata/plate_2.png', data: TINY_PNG, deflate: false },
        { name: 'Metadata/plate_2.gcode', data: gcode2 },
        { name: 'Metadata/plate_2.gcode.md5', data: md5Hex(gcode2), deflate: false },
        {
          name: 'Metadata/model_settings.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="bed_type" value="Cool Plate"/>
  </plate>
  <plate>
    <metadata key="plater_id" value="2"/>
    <metadata key="plater_name" value="Second Plate"/>
    <metadata key="bed_type" value="Engineering Plate"/>
  </plate>
</config>`,
        },
        {
          name: 'Metadata/slice_info.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="2"/>
    <metadata key="printer_model_id" value="N7"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="prediction" value="1800"/>
    <metadata key="weight" value="19.5"/>
    <filament id="1" tray_info_idx="GFL99" type="PLA" color="#000000" used_m="6.4" used_g="19.5"/>
  </plate>
</config>`,
        },
      ]),
    );

    const parsed = await parseThreeMf(file);

    expect(parsed.plates).toHaveLength(1);
    expect(parsed.plates[0]).toMatchObject({
      index: 2,
      name: 'Second Plate',
      gcode_entry: 'Metadata/plate_2.gcode',
      plate_type: 'eng_plate',
      md5: md5Hex(gcode2),
      has_thumbnail: true,
      thumbnail_entry: 'Metadata/plate_2.png',
    });
  });

  it('handles CLI-sliced files without thumbnails, without md5 and with empty printer_model_id (spike D)', async () => {
    const file = writeTempFile(
      'cli-no-thumb.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: '; cli output\nG28\n' },
        {
          name: 'Metadata/project_settings.config',
          data: JSON.stringify({
            printer_model: 'Bambu Lab P2S',
            nozzle_diameter: [0.6],
            curr_bed_type: 'High Temp Plate',
          }),
        },
        {
          name: 'Metadata/plate_1.json',
          data: JSON.stringify({
            bbox_objects: [{ id: 10, name: 'Tee', bbox: [0, 0, 40, 30] }],
          }),
        },
        {
          name: 'Metadata/slice_info.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="printer_model_id" value=""/>
    <metadata key="prediction" value="420"/>
    <metadata key="weight" value="5.1"/>
    <filament id="1" tray_info_idx="GFA00" type="PLA" color="#FF0000" used_m="1.7" used_g="5.1"/>
  </plate>
</config>`,
        },
      ]),
    );

    const parsed = await parseThreeMf(file);

    expect(parsed.printer_model_id).toBeNull();
    expect(parsed.printer_model).toBe('Bambu Lab P2S');
    expect(parsed.nozzle_diameter).toBe(0.6);
    expect(parsed.plates[0]).toMatchObject({
      index: 1,
      md5: null,
      plate_type: 'hot_plate',
      nozzle_diameter: 0.6,
      has_thumbnail: false,
      thumbnail_entry: null,
      objects: [{ id: 10, name: 'Tee', skipped: false, bbox: [0, 0, 40, 30] }],
    });
    expect(await extractThreeMfThumbnail(file, 1)).toBeNull();
  });

  it('does not read or decompress Metadata/plate_N.gcode or 3D/3dmodel.model (random access)', async () => {
    // Both large entries contain invalid deflate bytes with a 50 MiB declared uncompressed size.
    // Reading or decompressing either entry would fail immediately with a zlib error.
    const file = writeTempFile(
      'random-access.gcode.3mf',
      buildZip([
        {
          name: '3D/3dmodel.model',
          rawBody: Buffer.from('not-valid-deflate-stream-at-all'),
          method: 8,
          uncompressedSize: 80 * 1024 * 1024,
        },
        {
          name: 'Metadata/plate_1.gcode',
          rawBody: Buffer.from('corrupt-deflate-bytes-never-touched'),
          method: 8,
          uncompressedSize: 50 * 1024 * 1024,
        },
        {
          name: 'Metadata/slice_info.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="printer_model_id" value="N7"/>
    <metadata key="nozzle_diameters" value="0.4"/>
    <metadata key="prediction" value="7200"/>
    <metadata key="weight" value="120.5"/>
    <filament id="1" tray_info_idx="GFL99" type="PLA" color="#222222" used_m="40.0" used_g="120.5"/>
  </plate>
</config>`,
        },
      ]),
    );

    const parsed = await parseThreeMf(file);

    expect(parsed.plates[0]?.gcode_size_bytes).toBe(50 * 1024 * 1024);
    expect(parsed.plates[0]?.prediction_seconds).toBe(7200);
  });

  it('rejects plain G-code, truncated ZIP and empty files with localised messages', async () => {
    const plainGcode = writeTempFile('plain.gcode', '; plain gcode\nG28\nG1 X10 Y10\n');
    const emptyFile = writeTempFile('empty.gcode.3mf', Buffer.alloc(0));
    const truncatedZip = writeTempFile(
      'truncated.gcode.3mf',
      buildZip([{ name: 'Metadata/plate_1.gcode', data: 'G28\n' }]).subarray(0, 40),
    );

    for (const bad of [plainGcode, emptyFile, truncatedZip]) {
      const err = await expectValidationError(parseThreeMf(bad));
      expect(err.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.threemf.invalidArchive);
      expect(err.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.threemf.invalidArchive);
    }
  });

  it('rejects unsliced .3mf projects and empty plate G-code', async () => {
    const unsliced = writeTempFile(
      'unsliced.3mf',
      buildZip([
        { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
        { name: '3D/3dmodel.model', data: '<model/>' },
        {
          name: 'Metadata/project_settings.config',
          data: JSON.stringify({ printer_model: 'Bambu Lab P2S' }),
        },
      ]),
    );
    const emptyGcode = writeTempFile(
      'empty-gcode.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: Buffer.alloc(0), deflate: false },
        {
          name: 'Metadata/slice_info.config',
          data: '<config><plate><metadata key="index" value="1"/></plate></config>',
        },
      ]),
    );

    for (const file of [unsliced, emptyGcode]) {
      const err = await expectValidationError(parseThreeMf(file));
      expect(err.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.threemf.notSliced);
      expect(err.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.threemf.notSliced);
    }
  });

  it('rejects archives missing slice_info.config or with broken metadata', async () => {
    const noSliceInfo = writeTempFile(
      'no-slice-info.gcode.3mf',
      buildZip([{ name: 'Metadata/plate_1.gcode', data: 'G28\n' }]),
    );
    const err1 = await expectValidationError(parseThreeMf(noSliceInfo));
    expect(err1.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.threemf.missingSliceInfo);
    expect(err1.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.threemf.missingSliceInfo);

    const badJson = writeTempFile(
      'bad-plate-json.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
        { name: 'Metadata/plate_1.json', data: '{ broken' },
        {
          name: 'Metadata/slice_info.config',
          data: '<config><plate><metadata key="index" value="1"/></plate></config>',
        },
      ]),
    );
    const err2 = await expectValidationError(parseThreeMf(badJson));
    expect(err2.toBody(API_MESSAGES.en).error.message).toContain('Metadata/plate_1.json');
    expect(err2.toBody(API_MESSAGES.de).error.message).toContain('Metadata/plate_1.json');
  });

  it('rejects oversized metadata entries and archives exceeding the entry cap', async () => {
    const oversized = writeTempFile(
      'oversized-meta.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
        {
          name: 'Metadata/slice_info.config',
          rawBody: Buffer.from('x'),
          method: 8,
          uncompressedSize: MAX_METADATA_BYTES + 1,
        },
      ]),
    );
    const err1 = await expectValidationError(parseThreeMf(oversized));
    expect(err1.toBody(API_MESSAGES.en).error.message).toContain('Metadata/slice_info.config');

    const manyEntries: ZipEntryInput[] = Array.from({ length: MAX_ARCHIVE_ENTRIES + 1 }, (_, i) => ({
      name: `extra/file_${i}.txt`,
      data: 'a',
      deflate: false,
    }));
    const flooded = writeTempFile('too-many-entries.gcode.3mf', buildZip(manyEntries));
    const err2 = await expectValidationError(parseThreeMf(flooded));
    expect(err2.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.threemf.tooManyEntries);
    expect(err2.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.threemf.tooManyEntries);
  });

  it('rejects a non-PNG thumbnail entry and propagates ENOENT for missing files', async () => {
    const fakePng = writeTempFile(
      'fake-thumb.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
        { name: 'Metadata/plate_1.png', data: 'not a png image', deflate: false },
        {
          name: 'Metadata/slice_info.config',
          data: '<config><plate><metadata key="index" value="1"/></plate></config>',
        },
      ]),
    );
    const err = await expectValidationError(extractThreeMfThumbnail(fakePng, 1));
    expect(err.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.threemf.invalidThumbnail(1));
    expect(err.toBody(API_MESSAGES.de).error.message).toBe(API_MESSAGES.de.threemf.invalidThumbnail(1));

    await expect(parseThreeMf(join(workDir, 'does-not-exist.gcode.3mf'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('handles Windows backslash entry paths, custom thumbnail_file and plate_type fallbacks', async () => {
    const file = writeTempFile(
      'fallbacks.gcode.3mf',
      buildZip([
        { name: 'Metadata\\plate_1.gcode', data: 'G28\n' },
        { name: 'Metadata\\plate_1.gcode.md5', data: 'invalid-short-md5', deflate: false },
        { name: 'Metadata\\plate_1.json', data: JSON.stringify({ bed_type: 'auto', nozzle_diameter: 0.2 }) },
        { name: 'Metadata\\top_1.png', data: TINY_PNG, deflate: false },
        {
          name: 'Metadata\\model_settings.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="bed_type" value="Cool Plate"/>
    <metadata key="thumbnail_file" value="Metadata/top_1.png"/>
  </plate>
</config>`,
        },
        {
          name: 'Metadata\\slice_info.config',
          data: `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="prediction" value="300"/>
    <metadata key="weight" value="2.5"/>
  </plate>
</config>`,
        },
      ]),
    );

    const parsed = await parseThreeMf(file);
    expect(parsed.nozzle_diameter).toBe(0.2);
    expect(parsed.plates[0]).toMatchObject({
      index: 1,
      md5: null,
      plate_type: 'cool_plate',
      nozzle_diameter: 0.2,
      has_thumbnail: true,
      thumbnail_entry: 'Metadata/top_1.png',
    });
    expect(await extractThreeMfThumbnail(file, 1)).toEqual(TINY_PNG);
    expect(await extractThreeMfThumbnail(file, 0)).toBeNull();
    expect(await extractThreeMfThumbnail(file, 99)).toBeNull();
  });

  it('rejects slice_info with no matching plate, corrupt deflate in metadata and oversized md5', async () => {
    const mismatched = writeTempFile(
      'mismatched-plate.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
        {
          name: 'Metadata/slice_info.config',
          data: '<config><plate><metadata key="index" value="2"/></plate></config>',
        },
      ]),
    );
    const errMismatch = await expectValidationError(parseThreeMf(mismatched));
    expect(errMismatch.toBody(API_MESSAGES.en).error.message).toBe(API_MESSAGES.en.threemf.notSliced);

    const corruptDeflate = writeTempFile(
      'corrupt-deflate.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
        {
          name: 'Metadata/slice_info.config',
          rawBody: Buffer.from('not-valid-deflate'),
          method: 8,
          uncompressedSize: 100,
        },
      ]),
    );
    const errDeflate = await expectValidationError(parseThreeMf(corruptDeflate));
    expect(errDeflate.toBody(API_MESSAGES.en).error.message).toContain('Metadata/slice_info.config');

    const hugeMd5 = writeTempFile(
      'huge-md5.gcode.3mf',
      buildZip([
        { name: 'Metadata/plate_1.gcode', data: 'G28\n' },
        { name: 'Metadata/plate_1.gcode.md5', data: 'a'.repeat(MAX_MD5_BYTES + 10) },
        {
          name: 'Metadata/slice_info.config',
          data: '<config><plate><metadata key="index" value="1"/></plate></config>',
        },
      ]),
    );
    const errMd5 = await expectValidationError(parseThreeMf(hugeMd5));
    expect(errMd5.toBody(API_MESSAGES.en).error.message).toContain('Metadata/plate_1.gcode.md5');
  });
});
