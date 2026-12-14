// Looks into a .gcode.3mf (a ZIP) with yauzl, one of the two candidates for the bridge's ZIP reader.
// Reads the central directory and single entries without loading the whole file.

import yauzl from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';

export interface ZipEntryInfo {
  name: string;
  size: number;
  compressedSize: number;
  method: number;
}

export interface ZipReport {
  entries: ZipEntryInfo[];
  hasSliceInfo: boolean;
  /** Plate numbers N of every Metadata/plate_N.gcode, sorted. */
  plates: number[];
  /** Short summary of Metadata/slice_info.config, if present and readable. */
  sliceInfo?: string;
}

const PLATE_GCODE = /^Metadata\/plate_(\d+)\.gcode$/;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

async function open(path: string): Promise<ZipFile> {
  return yauzl.openPromise(path, { lazyEntries: true, autoClose: false, strictFileNames: false });
}

async function readText(zip: ZipFile, entry: Entry): Promise<string> {
  if (entry.uncompressedSize > MAX_TEXT_BYTES)
    throw new Error(`${entry.fileName} is too large to read as text`);
  const stream = await zip.openReadStreamPromise(entry);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Reads one entry as text; undefined if the entry does not exist. */
export async function readEntryText(path: string, name: string): Promise<string | undefined> {
  const zip = await open(path);
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName === name) return await readText(zip, entry);
    }
    return undefined;
  } finally {
    zip.close();
  }
}

/** Picks a few values out of slice_info.config (an XML file) with regular expressions, best effort. */
export function summariseSliceInfo(xml: string): string {
  const meta = (key: string): string[] =>
    [...xml.matchAll(new RegExp(`<metadata key="${key}" value="([^"]*)"`, 'g'))].map((m) => m[1] ?? '');
  const parts: string[] = [];
  const add = (label: string, values: string[]): void => {
    if (values.length > 0) parts.push(`${label}=${values.join('|')}`);
  };
  add('plate', meta('index'));
  add('printer_model_id', meta('printer_model_id'));
  add('nozzle_diameters', meta('nozzle_diameters'));
  add('prediction_s', meta('prediction'));
  add('weight_g', meta('weight'));
  const filaments = [...xml.matchAll(/<filament ([^>]*)\/?>/g)].map((m) => {
    const attrs = m[1] ?? '';
    const attr = (name: string): string => new RegExp(`${name}="([^"]*)"`).exec(attrs)?.[1] ?? '?';
    return `${attr('id')}:${attr('type')}:${attr('color')}:${attr('used_g')}g`;
  });
  add('filaments(id:type:color:used)', filaments);
  return parts.length > 0 ? parts.join(' ') : '(no known keys found)';
}

export async function inspectZip(path: string): Promise<ZipReport> {
  const zip = await open(path);
  const report: ZipReport = { entries: [], hasSliceInfo: false, plates: [] };
  try {
    for await (const entry of zip.eachEntry()) {
      report.entries.push({
        name: entry.fileName,
        size: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
        method: entry.compressionMethod,
      });
      const plate = PLATE_GCODE.exec(entry.fileName);
      if (plate?.[1]) report.plates.push(Number(plate[1]));
      if (entry.fileName === 'Metadata/slice_info.config') {
        report.hasSliceInfo = true;
        try {
          report.sliceInfo = summariseSliceInfo(await readText(zip, entry));
        } catch (err) {
          report.sliceInfo = `(could not read: ${(err as Error).message})`;
        }
      }
    }
  } finally {
    zip.close();
  }
  report.plates.sort((a, b) => a - b);
  return report;
}
