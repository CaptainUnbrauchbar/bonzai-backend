// Builds a small fake .gcode.3mf (a ZIP) for tests of the upload endpoint, without a slicer. It contains
// Metadata/slice_info.config, Metadata/plate_N.gcode and Metadata/plate_N.gcode.md5. Written by hand with
// node:zlib (deflate + crc32); not a valid print file for a printer.

import { createHash } from 'node:crypto';
import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipInput {
  name: string;
  data: Buffer;
  /** true = deflate, false = store */
  deflate: boolean;
}

/** Minimal ZIP writer (no ZIP64, no data descriptors). Enough for test files. */
export function buildZip(files: ZipInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const body = file.deflate ? deflateRawSync(file.data) : file.data;
    const crc = crc32(file.data);
    const method = file.deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // flags: UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x21, 12); // date 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** A fake sliced project with the given number of plates. */
export function buildTest3mf(plates = 1): Buffer {
  const files: ZipInput[] = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<Types/>\n'),
      deflate: false,
    },
  ];
  const plateXml: string[] = [];
  for (let n = 1; n <= plates; n++) {
    const gcode = Buffer.from(`; fake plate ${n} for the upload spike\nG28\nM104 S0\n`.repeat(50));
    files.push({ name: `Metadata/plate_${n}.gcode`, data: gcode, deflate: true });
    files.push({
      name: `Metadata/plate_${n}.gcode.md5`,
      data: Buffer.from(createHash('md5').update(gcode).digest('hex').toUpperCase()),
      deflate: false,
    });
    plateXml.push(
      '  <plate>',
      `    <metadata key="index" value="${n}"/>`,
      '    <metadata key="printer_model_id" value="TEST"/>',
      '    <metadata key="nozzle_diameters" value="0.4"/>',
      '    <metadata key="prediction" value="600"/>',
      '    <metadata key="weight" value="1.50"/>',
      '    <filament id="1" tray_info_idx="GFL99" type="PLA" color="#FFAA00" used_m="0.50" used_g="1.50" />',
      '  </plate>',
    );
  }
  files.push({
    name: 'Metadata/slice_info.config',
    data: Buffer.from(
      ['<?xml version="1.0" encoding="UTF-8"?>', '<config>', ...plateXml, '</config>', ''].join('\n'),
    ),
    deflate: true,
  });
  return buildZip(files);
}
