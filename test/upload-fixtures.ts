// Builders shared by the upload tests: an OrcaSlicer-like `.gcode.3mf`, a raw multipart body and a ready P2S.

import { createHash } from 'node:crypto';
import type { PrinterStateSource } from '../src/services/printer/source.ts';
import { buildZip, TINY_PNG } from './threemf/zip-builder.ts';

function md5Hex(data: Buffer | string): string {
  return createHash('md5').update(data).digest('hex').toUpperCase();
}

/**
 * Builds a `.gcode.3mf` matching OrcaSlicer 2.5.4 uploads (spike A): can carry thumbnails for extra plates while
 * only including G-code + slice_info for `slicedPlates`.
 */
export function makeOrcaThreeMf(
  slicedPlates: number[],
  options: {
    extraThumbnails?: number[];
    material?: string;
    color?: string;
    plateType?: string;
  } = {},
): Buffer {
  const entries = [];
  const plateXml: string[] = [];
  const material = options.material ?? 'PLA';
  const color = options.color ?? '#FFFFFF';

  for (const thumbPlate of options.extraThumbnails ?? []) {
    entries.push({ name: `Metadata/plate_${thumbPlate}.png`, data: TINY_PNG, deflate: false });
  }

  for (const n of slicedPlates) {
    const gcode = Buffer.from(`; plate ${n}\nG28\nM104 S0\n`);
    entries.push({ name: `Metadata/plate_${n}.gcode`, data: gcode });
    entries.push({ name: `Metadata/plate_${n}.gcode.md5`, data: md5Hex(gcode), deflate: false });
    entries.push({
      name: `Metadata/plate_${n}.json`,
      data: JSON.stringify({
        bed_type: options.plateType ?? (n === 1 ? 'textured_plate' : 'supertack_plate'),
        nozzle_diameter: 0.4,
        bbox_objects: [{ id: 10 + n, name: `Part ${n}`, bbox: [0, 0, 20, 20] }],
      }),
    });
    entries.push({ name: `Metadata/plate_${n}.png`, data: TINY_PNG, deflate: false });
    plateXml.push(
      `  <plate>`,
      `    <metadata key="index" value="${n}"/>`,
      `    <metadata key="printer_model_id" value="N7"/>`,
      `    <metadata key="nozzle_diameters" value="0.4"/>`,
      `    <metadata key="prediction" value="${900 * n}"/>`,
      `    <metadata key="weight" value="${(15 * n).toFixed(2)}"/>`,
      `    <object identify_id="${10 + n}" name="Part ${n}" skipped="false"/>`,
      `    <filament id="1" tray_info_idx="OFu1evlr" type="${material}" color="${color}" used_m="5.0" used_g="${(15 * n).toFixed(2)}"/>`,
      `  </plate>`,
    );
  }

  entries.push({
    name: 'Metadata/project_settings.config',
    data: JSON.stringify({ printer_model: 'Bambu Lab P2S', nozzle_diameter: ['0.4'] }),
  });
  entries.push({
    name: 'Metadata/slice_info.config',
    data: ['<?xml version="1.0" encoding="UTF-8"?>', '<config>', ...plateXml, '</config>'].join('\n'),
  });

  return buildZip(entries);
}

/** Builds a raw multipart/form-data payload with explicit part ordering (e.g. file before plateindex). */
export function buildMultipart(
  parts: (
    | { kind: 'field'; name: string; value: string }
    | { kind: 'file'; name: string; filename: string; data: Buffer; contentType?: string }
  )[],
  boundary = '----BonzaiTestBoundary12345',
): { body: Buffer; contentType: string } {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if (part.kind === 'field') {
      chunks.push(
        Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`),
      );
    } else {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n` +
            `Content-Type: ${part.contentType ?? 'application/octet-stream'}\r\n\r\n`,
        ),
      );
      chunks.push(part.data);
      chunks.push(Buffer.from('\r\n'));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/**
 * A ready P2S printer state source with PLA #FFFFFF loaded in AMS slot 0 so pre-flight can pass. `slot` says where
 * the spool lies at each reading (a spool moved to another slot changes the mapping).
 */
export function readyP2sSource(slot: () => number = () => 0): PrinterStateSource {
  return {
    kind: 'printer',
    current: () => ({
      connection: {
        reachable: true,
        since: '2026-12-17T10:00:00Z',
        last_report_at: '2026-12-17T10:05:00Z',
      },
      state: 'idle',
      job: null,
      temperatures: { nozzle: { current: 24, target: 0 }, bed: { current: 23, target: 0 }, chamber: null },
      ams: [
        {
          id: 0,
          humidity_percent: 20,
          temperature: 25,
          firmware: '05.00.22.22',
          trays: [
            {
              slot: slot(),
              present: true,
              material: 'PLA',
              name: 'PLA Basic',
              color_hex: '#FFFFFFFF',
              remain_percent: 80,
              bambu_spool: true,
              in_use: false,
              filament_id: 'GFA00',
            },
          ],
        },
      ],
      external_spool: null,
      firmware: {
        printer: '01.03.00.00',
        modules: [{ name: 'ota', product: 'Bambu Lab P2S', version: '01.03.00.00' }],
      },
      usb_stick: true,
      usb_stick_space: { free_bytes: 100 * 1024 * 1024 * 1024, total_bytes: 115 * 1024 * 1024 * 1024 },
      door_open: false,
      nozzle_diameter: 0.4,
    }),
  };
}
