// The bridge's access to the app (to-do `bridge-app-access`): the copy of the app's filament spools, creating and
// linking spools in the app, and the state of the connection. Pure zod, no Hono; the single source for the types
// and the OpenAPI document.
//
// Spools belong to the app (inventory items of type filament). The bridge keeps a read-only copy of what scanning,
// loading and printing need, refreshed from the app, and changes nothing in it except by a refresh or by the answer
// of the app to a create or a link. A spool is found by the UID of its NFC tag (`nfc_uid`) or, for an original
// Bambu spool, by the spool ID the AMS reports (`bambu_tray_uuid`).
import { z } from 'zod';
import { APP_FAILURES } from './app-failures.ts';
import { OutboxSummarySchema } from './outbox.ts';
import { ErrorResponseSchema } from './schemas.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-18T14:03:00Z' });

/** UID of an NFC tag as the copy holds it: 4, 7 or 10 bytes, uppercase hex without separators. */
export const SPOOL_NFC_UID_PATTERN = /^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/;
/**
 * The spool ID of an original Bambu spool (`tray_uuid` of the AMS): 32 hex digits, uppercase, not all zeros – the AMS
 * reports zeros for a spool without a Bambu tag, which is no ID.
 */
export const TRAY_UUID_PATTERN = /^(?!0{32}$)[0-9A-F]{32}$/;
/** A filament ID such as Bambu's `GFA00` or OrcaSlicer's `OFL01` (`tray_info_idx`): 2 to 16 letters and digits. */
export const TRAY_INFO_IDX_PATTERN = /^[A-Za-z0-9]{2,16}$/;

const nfcUidInput = () =>
  z
    .string()
    .regex(/^(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{14}|[0-9A-Fa-f]{20})$/, { error: 'nfcUid' })
    .transform((value) => value.toUpperCase())
    .meta({
      description: 'UID of the NFC tag in hex, 4, 7 or 10 bytes, either case',
      example: '04A1B2C3D4E5F6',
    });

const trayUuidInput = () =>
  z
    .string()
    .regex(/^(?!0{32}$)[0-9A-Fa-f]{32}$/, { error: 'trayUuid' })
    .transform((value) => value.toUpperCase())
    .meta({
      description: 'Spool ID of an original Bambu spool as the AMS reports it (`tray_uuid`), 32 hex digits',
      example: 'A1B2C3D4E5F60718293A4B5C6D7E8F90',
    });

const trayInfoIdxInput = () =>
  z.string().regex(TRAY_INFO_IDX_PATTERN, { error: 'trayInfoIdx' }).meta({
    description: 'Filament ID (`tray_info_idx`), such as Bambu `GFA00` or OrcaSlicer `OFL01`',
    example: 'GFA00',
  });

export const SpoolSchema = z
  .object({
    id: z.number().int().positive().meta({ description: 'ID of the item in the app' }),
    name: z.string().meta({ example: 'PLA Basic White' }),
    material: z.string().nullable().meta({ example: 'PLA' }),
    color_name: z.string().nullable().meta({ example: 'White' }),
    color_hex: z
      .string()
      .nullable()
      .meta({ description: 'Colour as `#RRGGBB`; `null` without a valid one', example: '#FFFFFF' }),
    maker: z.string().nullable().meta({ example: 'Bambu Lab' }),
    diameter_mm: z.number().nullable().meta({ example: 1.75 }),
    nozzle_temp_min: z.number().nullable().meta({ example: 190 }),
    nozzle_temp_max: z.number().nullable().meta({ example: 230 }),
    bed_temp_min: z.number().nullable().meta({ example: 55 }),
    bed_temp_max: z.number().nullable().meta({ example: 65 }),
    quantity_g: z.number().meta({ description: 'Filament left on the spool, in g (`quantity` in the app)' }),
    nominal_weight_g: z
      .number()
      .nullable()
      .meta({ description: 'Filament on a full spool, in g, for the fill level; `null` when unknown' }),
    nfc_uid: z.string().nullable().meta({ example: '04A1B2C3D4E5F6' }),
    bambu_tray_uuid: z.string().nullable(),
    tray_info_idx: z.string().nullable().meta({
      description: 'The filament ID set on the spool in the app; `null` when none is set',
      example: 'GFA00',
    }),
    filament_id: z
      .string()
      .nullable()
      .meta({
        description:
          "The filament ID to use: the app's `filament_id` (the spool's `tray_info_idx`, otherwise the default of " +
          'its material), or `tray_info_idx` from an app without it',
        example: 'GFA00',
      }),
    slicer_preset: z
      .string()
      .nullable()
      .optional()
      .meta({
        description:
          "The OrcaSlicer filament preset of the spool's category in the app, passed on per AMS slot in the " +
          'printer snapshot; `null` when the category names none or the app does not send it. It changes with the ' +
          'category, not with the item (`updated_at` stays): the next refresh takes it.',
        example: 'Sunlu PLA+ @BBL P2S',
      }),
    updated_at: timestamp().meta({ description: 'When the item last changed in the app' }),
    synced_at: timestamp().meta({ description: 'When the bridge took this state from the app' }),
  })
  .meta({ id: 'Spool' });
export type Spool = z.infer<typeof SpoolSchema>;

export const SpoolListSchema = z
  .object({
    spools: z.array(SpoolSchema),
    synced_at: timestamp()
      .nullable()
      .meta({ description: 'Last successful refresh of the copy; `null`: never' }),
  })
  .meta({ id: 'SpoolList' });
export type SpoolList = z.infer<typeof SpoolListSchema>;

export const SpoolSearchQuerySchema = z.object({
  q: z
    .string()
    .max(200)
    .optional()
    .meta({
      description:
        'Search words; every word must occur in the name, material, colour, colour code or maker (any case). ' +
        'Without one: all spools',
    }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .meta({ description: 'At most this many, by name' }),
});

export const NfcUidParamSchema = z.object({ uid: nfcUidInput() });
export const TrayUuidParamSchema = z.object({ uuid: trayUuidInput() });
export const SpoolIdParamSchema = z.object({
  id: z.coerce.number().int().positive().meta({ description: 'ID of the item in the app', example: 7 }),
});

const text = (max: number) => z.string().trim().min(1).max(max);
const temperature = () => z.number().min(0).max(500);
const weight = () => z.number().min(0).max(100_000);

const hasIdentifier = (value: { nfc_uid?: string; bambu_tray_uuid?: string }) =>
  value.nfc_uid !== undefined || value.bambu_tray_uuid !== undefined;

const orderedPair = (min: number | undefined, max: number | undefined) =>
  min === undefined || max === undefined || min <= max;

export const SpoolCreateSchema = z
  .object({
    name: text(200).optional().meta({
      description: 'Without one the app builds it from material, variant and colour name (“PLA Basic White”)',
    }),
    material: text(40).meta({ example: 'PLA' }),
    variant: text(60)
      .optional()
      .meta({ description: 'Such as Basic, Matte, Silk (`zusatz`)', example: 'Basic' }),
    maker: text(60).optional().meta({ example: 'Bambu Lab' }),
    color_name: text(60).optional().meta({ example: 'White' }),
    color_hex: z
      .string()
      .regex(/^#?[0-9A-Fa-f]{6}$/, { error: 'spoolColor' })
      .transform((value) => `#${value.replace(/^#/, '').toUpperCase()}`)
      .optional()
      .meta({ description: '`RRGGBB` or `#RRGGBB`', example: '#FFFFFF' }),
    diameter_mm: z.number().min(1).max(5).optional().meta({ example: 1.75 }),
    nozzle_temp_min: temperature().optional(),
    nozzle_temp_max: temperature().optional(),
    bed_temp_min: temperature().optional(),
    bed_temp_max: temperature().optional(),
    nominal_weight_g: weight()
      .optional()
      .meta({ description: 'Filament on a full spool, in g', example: 1000 }),
    empty_weight_g: weight().optional().meta({ description: 'The empty spool, in g', example: 256 }),
    gross_weight_g: weight().optional().meta({
      description: 'The spool with its filament, in g; with the empty weight it gives the quantity',
    }),
    quantity_g: weight()
      .optional()
      .meta({
        description:
          'Filament left, in g. Without it: from the empty and gross weight if both are given, otherwise the ' +
          'nominal weight (a new spool is full), otherwise 0',
      }),
    nfc_uid: nfcUidInput().optional(),
    bambu_tray_uuid: trayUuidInput().optional(),
    tray_info_idx: trayInfoIdxInput().optional(),
  })
  .refine(hasIdentifier, { error: 'spoolIdentifier', path: ['nfc_uid'] })
  .refine((v) => orderedPair(v.nozzle_temp_min, v.nozzle_temp_max), {
    error: 'spoolTemperatures',
    path: ['nozzle_temp_max'],
  })
  .refine((v) => orderedPair(v.bed_temp_min, v.bed_temp_max), {
    error: 'spoolTemperatures',
    path: ['bed_temp_max'],
  })
  .meta({
    id: 'SpoolCreate',
    example: {
      material: 'PLA',
      variant: 'Basic',
      maker: 'Bambu Lab',
      color_name: 'White',
      color_hex: '#FFFFFF',
      diameter_mm: 1.75,
      nozzle_temp_min: 190,
      nozzle_temp_max: 230,
      nominal_weight_g: 1000,
      empty_weight_g: 256,
      nfc_uid: '04A1B2C3D4E5F6',
      tray_info_idx: 'GFA00',
    },
  });
export type SpoolCreate = z.infer<typeof SpoolCreateSchema>;

export const SpoolLinkSchema = z
  .object({
    nfc_uid: nfcUidInput().optional(),
    bambu_tray_uuid: trayUuidInput().optional(),
    tray_info_idx: trayInfoIdxInput().optional(),
    replace: z.boolean().default(false).meta({
      description:
        '`true`: replace another tag UID or spool ID the spool already has. Without it such a spool is refused (409)',
    }),
  })
  .refine(hasIdentifier, { error: 'spoolIdentifier', path: ['nfc_uid'] })
  .meta({ id: 'SpoolLink', example: { nfc_uid: '04A1B2C3D4E5F6' } });
export type SpoolLink = z.infer<typeof SpoolLinkSchema>;

export { APP_FAILURES, type AppFailure } from './app-failures.ts';

export const AppAccessStatusSchema = z
  .object({
    configured: z.boolean().meta({
      description:
        'Whether the bridge reaches an app: `APP_URL` and `APP_API_TOKEN` set, or the fake app of mock hardware',
    }),
    source: z.enum(['app', 'fake']).nullable().meta({
      description: '`app`: the app at `APP_URL`. `fake`: a fake app in memory (mock hardware). `null`: off',
    }),
    missing_variable: z
      .enum(['APP_URL', 'APP_API_TOKEN'])
      .nullable()
      .meta({ description: 'The one of the two variables that is missing while the other is set' }),
    reachable: z.boolean().nullable().meta({
      description:
        'Whether the last request reached the app (also when the app refused the token); `null`: none yet',
    }),
    refreshing: z.boolean(),
    last_attempt_at: timestamp().nullable(),
    last_success_at: timestamp().nullable().meta({ description: 'Last successful refresh of the copy' }),
    spool_count: z.number().int().min(0).meta({ description: 'Spools in the copy' }),
    sync_interval_minutes: z.number().int().positive(),
    last_error: z
      .object({
        code: z.enum(APP_FAILURES),
        message: z.string().meta({ description: 'In the language of the request' }),
        at: timestamp(),
      })
      .nullable()
      .meta({ description: 'Why the last refresh failed; `null` once one succeeded again' }),
    outbox: OutboxSummarySchema.nullable().meta({
      description:
        'The outbox of events and usage bookings for the app: what waits and why, and whether it is paused ' +
        'because the app refused the token; `null` on a bridge without one',
    }),
  })
  .meta({ id: 'AppAccessStatus' });
export type AppAccessStatus = z.infer<typeof AppAccessStatusSchema>;

export const SpoolConflictSchema = ErrorResponseSchema.extend({
  spool: SpoolSchema.nullable().meta({
    description:
      'With `spools.nfc_uid_taken` and `spools.tray_uuid_taken`: the spool that has it, if the copy knows it',
  }),
}).meta({ id: 'SpoolConflict' });
