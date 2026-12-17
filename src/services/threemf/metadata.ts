// Pure parsers for the metadata files inside a `.gcode.3mf` archive (no ZIP, no filesystem, no Hono):
//   - Metadata/slice_info.config      (XML: plates, time, weight, printer_model_id, nozzle_diameters, filaments, objects)
//   - Metadata/model_settings.config  (XML: per-plate name, bed_type, thumbnail_file)
//   - Metadata/project_settings.config (JSON: printer_model, nozzle_diameter, curr_bed_type)
//   - Metadata/plate_N.json           (JSON: bed_type, nozzle_diameter, bbox_objects)
//   - Metadata/plate_N.gcode.md5      (text: 32 hex digits)
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { validationError } from '../../lib/errors.ts';
import { normalizePlateType } from '../../shared/plate.ts';
import type { ParsedFilament } from '../../shared/threemf.ts';

export type SliceObjectInfo = {
  id: number;
  name: string;
  skipped: boolean;
};

export type SlicePlateInfo = {
  index: number;
  printer_model_id: string | null;
  nozzle_diameter: number | null;
  prediction_seconds: number | null;
  weight_grams: number | null;
  support_used: boolean | null;
  filaments: ParsedFilament[];
  objects: SliceObjectInfo[];
};

export type SliceInfo = {
  slicer_version: string | null;
  plates: Map<number, SlicePlateInfo>;
};

export type ModelPlateSettings = {
  index: number;
  name: string | null;
  plate_type: string | null;
  thumbnail_file: string | null;
};

export type ProjectSettings = {
  printer_model: string | null;
  nozzle_diameter: number | null;
  plate_type: string | null;
};

export type PlateBboxObject = {
  id: number;
  name: string;
  bbox: [number, number, number, number] | null;
};

export type PlateJsonInfo = {
  plate_type: string | null;
  nozzle_diameter: number | null;
  bbox_objects: PlateBboxObject[];
};

const ARRAY_TAGS = new Set(['plate', 'metadata', 'filament', 'object', 'header_item']);
const DISALLOWED_XML_DECLARATION = /<!\s*(DOCTYPE|ENTITY)\b/i;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
  processEntities: {
    enabled: true,
    maxEntityCount: 0,
    maxExpansionDepth: 1,
    maxTotalExpansions: 1000,
    maxExpandedLength: 100_000,
  },
  isArray: (tagName) => ARRAY_TAGS.has(tagName),
});

type XmlRecord = Record<string, unknown>;

function isRecord(value: unknown): value is XmlRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function attr(node: XmlRecord, name: string): string | undefined {
  const value = node[`@_${name}`];
  return typeof value === 'string' ? value : undefined;
}

function nonEmpty(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function parseIntStrict(value: string | undefined): number | null {
  const s = nonEmpty(value);
  if (s === null || !/^-?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function parseNonNegativeNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parsePositiveNumber(value: unknown): number | null {
  const n = parseNonNegativeNumber(value);
  return n !== null && n > 0 ? n : null;
}

function parseNozzleDiameter(raw: string | undefined): number | null {
  const s = nonEmpty(raw);
  if (s === null) return null;
  for (const part of s.split(',')) {
    const n = parsePositiveNumber(part);
    if (n !== null) return n;
  }
  return null;
}

function parseBooleanString(value: string | undefined): boolean | null {
  const s = nonEmpty(value)?.toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  return null;
}

/** Normalises `#RRGGBB`, `RRGGBB`, `#RRGGBBAA` or `RRGGBBAA` into upper-case `#RRGGBB(AA)`. */
export function normalizeColorHex(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const hex = raw.trim().replace(/^#/, '').toUpperCase();
  return /^[0-9A-F]{6}([0-9A-F]{2})?$/.test(hex) ? `#${hex}` : null;
}

/** Normalises a ZIP path to forward slashes without leading `./` or `/`. Rejects traversal or NUL bytes. */
export function normalizeZipPath(raw: string): string | null {
  if (raw.includes('\0')) return null;
  const posix = raw
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '');
  if (posix === '' || posix.endsWith('/')) return null;
  const segments = posix.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return posix;
}

/** Parses `Metadata/plate_N.gcode.md5`: 32 hex digits, normalised to upper case; `null` otherwise. */
export function parseMd5(text: string): string | null {
  const trimmed = text.trim();
  return /^[0-9a-fA-F]{32}$/.test(trimmed) ? trimmed.toUpperCase() : null;
}

function parseXmlConfig(xml: string, entryName: string): XmlRecord {
  const corrupt = () => validationError((m) => m.threemf.corruptMetadata(entryName));
  if (xml.trim() === '' || DISALLOWED_XML_DECLARATION.test(xml)) throw corrupt();
  if (XMLValidator.validate(xml) !== true) throw corrupt();
  let root: unknown;
  try {
    root = xmlParser.parse(xml);
  } catch {
    throw corrupt();
  }
  if (!isRecord(root) || !isRecord(root.config)) throw corrupt();
  return root.config;
}

function metadataMap(node: XmlRecord): Map<string, string> {
  const map = new Map<string, string>();
  const items = Array.isArray(node.metadata) ? node.metadata : [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    const key = nonEmpty(attr(item, 'key'));
    const value = attr(item, 'value');
    if (key !== null && value !== undefined) map.set(key, value);
  }
  return map;
}

/** Parses `Metadata/slice_info.config`. Throws `validation_error` when the XML or required attributes are broken. */
export function parseSliceInfoXml(xml: string, entryName = 'Metadata/slice_info.config'): SliceInfo {
  const corrupt = () => validationError((m) => m.threemf.corruptMetadata(entryName));
  const config = parseXmlConfig(xml, entryName);

  let slicerVersion: string | null = null;
  if (isRecord(config.header) && Array.isArray(config.header.header_item)) {
    for (const item of config.header.header_item) {
      if (!isRecord(item)) continue;
      if (attr(item, 'key') === 'X-BBL-Client-Version') {
        slicerVersion = nonEmpty(attr(item, 'value'));
      }
    }
  }

  const plates = new Map<number, SlicePlateInfo>();
  const plateNodes = Array.isArray(config.plate) ? config.plate : [];
  for (const plateNode of plateNodes) {
    if (!isRecord(plateNode)) continue;
    const meta = metadataMap(plateNode);
    const index = parseIntStrict(meta.get('index'));
    if (index === null || index < 1) throw corrupt();

    const predictionRaw = parseNonNegativeNumber(meta.get('prediction'));
    const filaments: ParsedFilament[] = [];
    const filamentNodes = Array.isArray(plateNode.filament) ? plateNode.filament : [];
    for (const fNode of filamentNodes) {
      if (!isRecord(fNode)) continue;
      const id = parseIntStrict(attr(fNode, 'id'));
      const type = nonEmpty(attr(fNode, 'type'));
      if (id === null || id < 1 || type === null) throw corrupt();
      filaments.push({
        id,
        type,
        color_hex: normalizeColorHex(attr(fNode, 'color')),
        tray_info_idx: nonEmpty(attr(fNode, 'tray_info_idx')),
        used_grams: parseNonNegativeNumber(attr(fNode, 'used_g')),
        used_meters: parseNonNegativeNumber(attr(fNode, 'used_m')),
      });
    }
    filaments.sort((a, b) => a.id - b.id);

    const objects: SliceObjectInfo[] = [];
    const objectNodes = Array.isArray(plateNode.object) ? plateNode.object : [];
    for (const oNode of objectNodes) {
      if (!isRecord(oNode)) continue;
      const id = parseIntStrict(attr(oNode, 'identify_id'));
      if (id === null) continue;
      objects.push({
        id,
        name: attr(oNode, 'name')?.trim() ?? '',
        skipped: parseBooleanString(attr(oNode, 'skipped')) ?? false,
      });
    }

    plates.set(index, {
      index,
      printer_model_id: nonEmpty(meta.get('printer_model_id')),
      nozzle_diameter: parseNozzleDiameter(meta.get('nozzle_diameters')),
      prediction_seconds: predictionRaw === null ? null : Math.round(predictionRaw),
      weight_grams: parseNonNegativeNumber(meta.get('weight')),
      support_used: parseBooleanString(meta.get('support_used')),
      filaments,
      objects,
    });
  }

  return { slicer_version: slicerVersion, plates };
}

/** Parses `Metadata/model_settings.config` for per-plate names, bed types and thumbnail paths. */
export function parseModelSettingsXml(
  xml: string,
  entryName = 'Metadata/model_settings.config',
): Map<number, ModelPlateSettings> {
  const config = parseXmlConfig(xml, entryName);
  const plates = new Map<number, ModelPlateSettings>();
  const plateNodes = Array.isArray(config.plate) ? config.plate : [];
  for (const plateNode of plateNodes) {
    if (!isRecord(plateNode)) continue;
    const meta = metadataMap(plateNode);
    const index = parseIntStrict(meta.get('plater_id'));
    if (index === null || index < 1) continue;
    const thumbRaw = nonEmpty(meta.get('thumbnail_file'));
    plates.set(index, {
      index,
      name: nonEmpty(meta.get('plater_name')),
      plate_type: normalizePlateType(meta.get('bed_type')),
      thumbnail_file: thumbRaw === null ? null : normalizeZipPath(thumbRaw),
    });
  }
  return plates;
}

/** Parses `Metadata/project_settings.config` (JSON in Bambu Studio / OrcaSlicer; non-JSON legacy formats are ignored). */
export function parseProjectSettingsJson(
  text: string,
  entryName = 'Metadata/project_settings.config',
): ProjectSettings {
  const empty: ProjectSettings = { printer_model: null, nozzle_diameter: null, plate_type: null };
  const trimmed = text.trim();
  if (trimmed === '' || !trimmed.startsWith('{')) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw validationError((m) => m.threemf.corruptMetadata(entryName));
  }
  if (!isRecord(parsed)) throw validationError((m) => m.threemf.corruptMetadata(entryName));

  const printerModel = typeof parsed.printer_model === 'string' ? nonEmpty(parsed.printer_model) : null;
  let nozzle: number | null = null;
  if (Array.isArray(parsed.nozzle_diameter)) {
    for (const item of parsed.nozzle_diameter) {
      const n = parsePositiveNumber(item);
      if (n !== null) {
        nozzle = n;
        break;
      }
    }
  } else {
    nozzle = parsePositiveNumber(parsed.nozzle_diameter);
  }
  const plateType =
    typeof parsed.curr_bed_type === 'string' ? normalizePlateType(parsed.curr_bed_type) : null;

  return { printer_model: printerModel, nozzle_diameter: nozzle, plate_type: plateType };
}

function parseBbox(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const nums = value.map((item) => (typeof item === 'number' && Number.isFinite(item) ? item : null));
  if (nums.some((n) => n === null)) return null;
  return nums as [number, number, number, number];
}

/** Parses `Metadata/plate_N.json` for plate bed type, nozzle diameter and object bounding boxes. */
export function parsePlateJson(text: string, entryName: string): PlateJsonInfo {
  const corrupt = () => validationError((m) => m.threemf.corruptMetadata(entryName));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw corrupt();
  }
  if (!isRecord(parsed)) throw corrupt();

  const plateType = typeof parsed.bed_type === 'string' ? normalizePlateType(parsed.bed_type) : null;
  const nozzleDiameter = parsePositiveNumber(parsed.nozzle_diameter);
  const bboxObjects: PlateBboxObject[] = [];
  if (Array.isArray(parsed.bbox_objects)) {
    for (const item of parsed.bbox_objects) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === 'number' && Number.isSafeInteger(item.id) ? item.id : null;
      if (id === null) continue;
      bboxObjects.push({
        id,
        name: typeof item.name === 'string' ? item.name.trim() : '',
        bbox: parseBbox(item.bbox),
      });
    }
  }

  return { plate_type: plateType, nozzle_diameter: nozzleDiameter, bbox_objects: bboxObjects };
}
