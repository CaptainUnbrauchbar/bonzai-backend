// Metadata parsed from a sliced `.gcode.3mf` file (AP-20). Pure zod, no Hono; single source for validation,
// types and OpenAPI schemas reused by the queue (AP-22), pre-flight (AP-23), print start (AP-24) and upload
// endpoints (AP-25).
import { z } from 'zod';

const ColorHexSchema = z
  .string()
  .regex(/^#[0-9A-F]{6}([0-9A-F]{2})?$/)
  .meta({ description: 'Colour as `#RRGGBB` or `#RRGGBBAA` in upper case', example: '#FFAA00' });

export const ParsedFilamentSchema = z
  .object({
    id: z.number().int().min(1).meta({
      description: '1-based filament slot index in the slicer project (`ams_mapping` index is `id - 1`)',
      example: 1,
    }),
    type: z
      .string()
      .min(1)
      .meta({ description: 'Filament material type, e.g. `PLA`, `PETG`', example: 'PLA' }),
    color_hex: ColorHexSchema.nullable().meta({
      description: 'Filament colour in `#RRGGBB` or `#RRGGBBAA`; `null` when absent or invalid',
    }),
    tray_info_idx: z.string().nullable().meta({
      description:
        'Filament identifier written by the slicer (Bambu `GF…` or OrcaSlicer `OF…`); `null` when empty or absent',
      example: 'GFL99',
    }),
    used_grams: z.number().min(0).nullable().meta({
      description: 'Estimated filament weight used on this plate, in grams; `null` when absent',
      example: 15.89,
    }),
    used_meters: z.number().min(0).nullable().meta({
      description: 'Estimated filament length used on this plate, in metres; `null` when absent',
      example: 5.0,
    }),
  })
  .meta({ id: 'ParsedFilament' });
export type ParsedFilament = z.infer<typeof ParsedFilamentSchema>;

export const ParsedObjectSchema = z
  .object({
    id: z.number().int().meta({
      description: 'Object `identify_id` from `Metadata/slice_info.config` (used by `skip_objects`)',
      example: 139,
    }),
    name: z.string().meta({ description: 'Object name as written by the slicer', example: 'Bracket' }),
    skipped: z.boolean().meta({ description: 'Whether the object is already marked skipped in the file' }),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable().meta({
      description:
        'Bounding box `[min_x, min_y, max_x, max_y]` in millimetres from `plate_N.json`; `null` if absent',
    }),
  })
  .meta({ id: 'ParsedObject' });
export type ParsedObject = z.infer<typeof ParsedObjectSchema>;

export const ParsedPlateSchema = z
  .object({
    index: z.number().int().min(1).meta({
      description: '1-based plate number matching `Metadata/plate_<index>.gcode`',
      example: 1,
    }),
    name: z.string().nullable().meta({
      description: 'Optional plate name (`plater_name` in `model_settings.config`); `null` when unset',
    }),
    gcode_entry: z.string().meta({
      description: 'Path of the plate G-code inside the archive',
      example: 'Metadata/plate_1.gcode',
    }),
    gcode_size_bytes: z.number().int().min(1).meta({
      description: 'Uncompressed size of the plate G-code in bytes, read from the ZIP central directory',
    }),
    md5: z
      .string()
      .regex(/^[0-9A-F]{32}$/)
      .nullable()
      .meta({
        description:
          'MD5 checksum of `Metadata/plate_<index>.gcode` from `Metadata/plate_<index>.gcode.md5` (32 upper-case hex digits); `null` if absent or malformed',
        example: '6C196557369032C6C4DD846594A41BD5',
      }),
    prediction_seconds: z.number().int().min(0).nullable().meta({
      description: 'Estimated print duration in seconds; `null` when absent',
      example: 5450,
    }),
    weight_grams: z.number().min(0).nullable().meta({
      description: 'Total estimated filament weight for the plate in grams; `null` when absent',
      example: 26.91,
    }),
    plate_type: z
      .string()
      .nullable()
      .meta({
        description:
          'Normalised plate type (`textured_plate`, `cool_plate`, `eng_plate`, `hot_plate`, `textured_cool_plate`, ' +
          '`supertack_plate`, or an unrecognised non-empty value from the file); `null` when unknown or `auto`',
        example: 'textured_plate',
      }),
    nozzle_diameter: z.number().positive().nullable().meta({
      description: 'Nozzle diameter in millimetres for this plate; `null` when absent',
      example: 0.4,
    }),
    printer_model_id: z.string().nullable().meta({
      description:
        'Bambu/OrcaSlicer printer model id from `slice_info.config`, e.g. `N7` for the P2S; `null` when empty or absent',
      example: 'N7',
    }),
    support_used: z.boolean().nullable().meta({
      description: 'Whether supports are used on this plate; `null` when absent',
    }),
    has_thumbnail: z.boolean().meta({ description: 'Whether a thumbnail PNG entry exists for this plate' }),
    thumbnail_entry: z.string().nullable().meta({
      description: 'Archive path of the thumbnail image for this plate; `null` when none exists',
      example: 'Metadata/plate_1.png',
    }),
    filaments: z.array(ParsedFilamentSchema).meta({
      description: 'Filaments declared for this plate in `slice_info.config`, ordered by `id`',
    }),
    objects: z.array(ParsedObjectSchema).meta({
      description: 'Objects on this plate with their `identify_id` for `skip_objects`',
    }),
  })
  .meta({ id: 'ParsedPlate' });
export type ParsedPlate = z.infer<typeof ParsedPlateSchema>;

export const ParsedThreeMfSchema = z
  .object({
    printer_model_id: z.string().nullable().meta({
      description:
        'Printer model id from `slice_info.config` (e.g. `N7` for the P2S); `null` when empty or absent',
      example: 'N7',
    }),
    printer_model: z.string().nullable().meta({
      description:
        'Printer model name from `Metadata/project_settings.config`, e.g. `Bambu Lab P2S`; `null` when absent',
      example: 'Bambu Lab P2S',
    }),
    nozzle_diameter: z.number().positive().nullable().meta({
      description: 'Nozzle diameter in millimetres; `null` when absent',
      example: 0.4,
    }),
    slicer_version: z.string().nullable().meta({
      description:
        'Slicer version from `slice_info.config` header (`X-BBL-Client-Version`); `null` when absent',
      example: '02.05.04.00',
    }),
    plates: z.array(ParsedPlateSchema).min(1).meta({
      description: 'Sliced plates present in the archive, ordered by plate index',
    }),
  })
  .meta({ id: 'ParsedThreeMf' });
export type ParsedThreeMf = z.infer<typeof ParsedThreeMfSchema>;
