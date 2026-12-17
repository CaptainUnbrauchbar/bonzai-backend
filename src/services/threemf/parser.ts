// Random-access parser for sliced `.gcode.3mf` archives (AP-20, B7).
//
// Uses `yauzl` (MIT) to read only the ZIP central directory and the small metadata / thumbnail entries. Large
// entries such as `Metadata/plate_N.gcode` and `3D/3dmodel.model` are never read or decompressed into memory.
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import { AppError, validationError } from '../../lib/errors.ts';
import type { ParsedObject, ParsedPlate, ParsedThreeMf } from '../../shared/threemf.ts';
import {
  normalizeZipPath,
  parseMd5,
  parseModelSettingsXml,
  parsePlateJson,
  parseProjectSettingsJson,
  parseSliceInfoXml,
  type ModelPlateSettings,
  type PlateBboxObject,
  type PlateJsonInfo,
} from './metadata.ts';

export const MAX_ARCHIVE_ENTRIES = 2_000;
export const MAX_METADATA_BYTES = 4 * 1024 * 1024;
export const MAX_MD5_BYTES = 1024;
export const MAX_THUMBNAIL_BYTES = 4 * 1024 * 1024;

const PLATE_GCODE_RE = /^Metadata\/plate_(\d+)\.gcode$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FS_ERROR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
  'EMFILE',
  'ENFILE',
  'EBUSY',
]);

function isFsError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && FS_ERROR_CODES.has(code);
}

async function openZip(filePath: string): Promise<ZipFile> {
  try {
    return await yauzl.openPromise(filePath, {
      lazyEntries: true,
      autoClose: false,
      strictFileNames: false,
    });
  } catch (err) {
    if (isFsError(err)) throw err;
    throw validationError((m) => m.threemf.invalidArchive);
  }
}

/** Reads only the ZIP central directory into a map keyed by normalised safe path. */
async function indexEntries(zip: ZipFile): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  let count = 0;
  try {
    for await (const entry of zip.eachEntry()) {
      count += 1;
      if (count > MAX_ARCHIVE_ENTRIES) {
        throw validationError((m) => m.threemf.tooManyEntries);
      }
      const normalized = normalizeZipPath(entry.fileName);
      if (normalized !== null) entries.set(normalized, entry);
    }
  } catch (err) {
    if (err instanceof AppError || isFsError(err)) throw err;
    throw validationError((m) => m.threemf.invalidArchive);
  }
  return entries;
}

/** Streams a single ZIP entry into memory up to `maxBytes`, aborting early if the stream exceeds the cap. */
async function readEntryBuffer(zip: ZipFile, entry: Entry, label: string, maxBytes: number): Promise<Buffer> {
  if (entry.uncompressedSize > maxBytes) {
    throw validationError((m) => m.threemf.entryTooLarge(label));
  }
  let stream;
  try {
    stream = await zip.openReadStreamPromise(entry);
  } catch (err) {
    if (isFsError(err)) throw err;
    throw validationError((m) => m.threemf.corruptMetadata(label));
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.length;
      if (total > maxBytes) {
        stream.destroy();
        throw validationError((m) => m.threemf.entryTooLarge(label));
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof AppError || isFsError(err)) throw err;
    throw validationError((m) => m.threemf.corruptMetadata(label));
  }
  return Buffer.concat(chunks, total);
}

async function readEntryText(zip: ZipFile, entry: Entry, label: string, maxBytes: number): Promise<string> {
  return (await readEntryBuffer(zip, entry, label, maxBytes)).toString('utf8');
}

function pickThumbnailEntry(
  entries: Map<string, Entry>,
  plateIndex: number,
  modelPlate: ModelPlateSettings | undefined,
): string | null {
  const candidates = [
    modelPlate?.thumbnail_file ?? null,
    `Metadata/plate_${plateIndex}.png`,
    `Metadata/plate_${plateIndex}_small.png`,
  ];
  for (const path of candidates) {
    if (path === null) continue;
    const entry = entries.get(path);
    if (entry && entry.uncompressedSize > 0) return path;
  }
  return null;
}

function mergeObjects(
  sliceObjects: readonly { id: number; name: string; skipped: boolean }[],
  bboxObjects: readonly PlateBboxObject[],
): ParsedObject[] {
  const bboxById = new Map<number, PlateBboxObject>();
  for (const item of bboxObjects) bboxById.set(item.id, item);

  if (sliceObjects.length > 0) {
    return sliceObjects.map((obj) => ({
      id: obj.id,
      name: obj.name,
      skipped: obj.skipped,
      bbox: bboxById.get(obj.id)?.bbox ?? null,
    }));
  }

  return bboxObjects.map((obj) => ({
    id: obj.id,
    name: obj.name,
    skipped: false,
    bbox: obj.bbox,
  }));
}

/**
 * Parses metadata from a sliced `.gcode.3mf` file without loading the whole archive into memory.
 * Rejects non-ZIP, corrupt, or unsliced files with a localised `AppError` (`validation_error`, 400).
 */
export async function parseThreeMf(filePath: string): Promise<ParsedThreeMf> {
  const zip = await openZip(filePath);
  try {
    const entries = await indexEntries(zip);

    const gcodePlates = new Map<number, { path: string; entry: Entry }>();
    for (const [path, entry] of entries) {
      const match = PLATE_GCODE_RE.exec(path);
      if (!match?.[1]) continue;
      const plateIndex = Number(match[1]);
      if (!Number.isSafeInteger(plateIndex) || plateIndex < 1) continue;
      if (entry.uncompressedSize <= 0) continue;
      gcodePlates.set(plateIndex, { path, entry });
    }

    if (gcodePlates.size === 0) {
      throw validationError((m) => m.threemf.notSliced);
    }

    const sliceInfoEntry = entries.get('Metadata/slice_info.config');
    if (!sliceInfoEntry) {
      throw validationError((m) => m.threemf.missingSliceInfo);
    }

    const sliceInfo = parseSliceInfoXml(
      await readEntryText(zip, sliceInfoEntry, 'Metadata/slice_info.config', MAX_METADATA_BYTES),
    );

    const modelSettingsEntry = entries.get('Metadata/model_settings.config');
    const modelSettings = modelSettingsEntry
      ? parseModelSettingsXml(
          await readEntryText(zip, modelSettingsEntry, 'Metadata/model_settings.config', MAX_METADATA_BYTES),
        )
      : new Map<number, ModelPlateSettings>();

    const projectSettingsEntry = entries.get('Metadata/project_settings.config');
    const projectSettings = projectSettingsEntry
      ? parseProjectSettingsJson(
          await readEntryText(
            zip,
            projectSettingsEntry,
            'Metadata/project_settings.config',
            MAX_METADATA_BYTES,
          ),
        )
      : { printer_model: null, nozzle_diameter: null, plate_type: null };

    const plateIndices = [...gcodePlates.keys()].sort((a, b) => a - b);
    const plates: ParsedPlate[] = [];

    for (const index of plateIndices) {
      const gcode = gcodePlates.get(index);
      const slicePlate = sliceInfo.plates.get(index);
      if (!gcode || !slicePlate) continue;

      const modelPlate = modelSettings.get(index);

      const plateJsonPath = `Metadata/plate_${index}.json`;
      const plateJsonEntry = entries.get(plateJsonPath);
      const plateJson: PlateJsonInfo | null = plateJsonEntry
        ? parsePlateJson(
            await readEntryText(zip, plateJsonEntry, plateJsonPath, MAX_METADATA_BYTES),
            plateJsonPath,
          )
        : null;

      const md5Path = `Metadata/plate_${index}.gcode.md5`;
      const md5Entry = entries.get(md5Path);
      const md5 = md5Entry ? parseMd5(await readEntryText(zip, md5Entry, md5Path, MAX_MD5_BYTES)) : null;

      const thumbnailEntry = pickThumbnailEntry(entries, index, modelPlate);

      plates.push({
        index,
        name: modelPlate?.name ?? null,
        gcode_entry: gcode.path,
        gcode_size_bytes: gcode.entry.uncompressedSize,
        md5,
        prediction_seconds: slicePlate.prediction_seconds,
        weight_grams: slicePlate.weight_grams,
        plate_type: plateJson?.plate_type ?? modelPlate?.plate_type ?? projectSettings.plate_type ?? null,
        nozzle_diameter:
          slicePlate.nozzle_diameter ?? plateJson?.nozzle_diameter ?? projectSettings.nozzle_diameter ?? null,
        printer_model_id: slicePlate.printer_model_id,
        support_used: slicePlate.support_used,
        has_thumbnail: thumbnailEntry !== null,
        thumbnail_entry: thumbnailEntry,
        filaments: slicePlate.filaments,
        objects: mergeObjects(slicePlate.objects, plateJson?.bbox_objects ?? []),
      });
    }

    if (plates.length === 0) {
      throw validationError((m) => m.threemf.notSliced);
    }

    return {
      printer_model_id: plates.find((p) => p.printer_model_id !== null)?.printer_model_id ?? null,
      printer_model: projectSettings.printer_model,
      nozzle_diameter:
        plates.find((p) => p.nozzle_diameter !== null)?.nozzle_diameter ?? projectSettings.nozzle_diameter,
      slicer_version: sliceInfo.slicer_version,
      plates,
    };
  } finally {
    zip.close();
  }
}

/**
 * Extracts the thumbnail PNG for a single plate without reading the rest of the archive.
 * Returns `null` when the plate has no thumbnail; rejects corrupt or non-PNG thumbnail entries.
 */
export async function extractThreeMfThumbnail(filePath: string, plate: number): Promise<Buffer | null> {
  if (!Number.isInteger(plate) || plate < 1) return null;
  const zip = await openZip(filePath);
  try {
    const entries = await indexEntries(zip);
    const modelSettingsEntry = entries.get('Metadata/model_settings.config');
    const modelPlate = modelSettingsEntry
      ? parseModelSettingsXml(
          await readEntryText(zip, modelSettingsEntry, 'Metadata/model_settings.config', MAX_METADATA_BYTES),
        ).get(plate)
      : undefined;

    const thumbPath = pickThumbnailEntry(entries, plate, modelPlate);
    if (thumbPath === null) return null;
    const entry = entries.get(thumbPath);
    if (!entry) return null;

    const bytes = await readEntryBuffer(zip, entry, thumbPath, MAX_THUMBNAIL_BYTES);
    if (
      bytes.length < PNG_SIGNATURE.length ||
      !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
    ) {
      throw validationError((m) => m.threemf.invalidThumbnail(plate));
    }
    return bytes;
  } finally {
    zip.close();
  }
}
