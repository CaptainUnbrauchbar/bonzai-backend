// The NFC reader at the printer (AP-30, AP-31): its state, the tag on it, OpenSpool data, write requests and the
// events of the live channel. Pure zod, no Hono; the single source for the types and the OpenAPI document.
//
// A tag is identified by its UID (uppercase hex). OpenSpool data (https://github.com/spuder/OpenSpool, one NDEF
// record `application/json`) is read from NTAG21x tags and written onto them; tags are never locked. Other chips
// (an original Bambu spool's MIFARE Classic, a bank card) are reported as `foreign` with their UID and are never
// read beyond that, never authenticated against and never written.
import { z } from 'zod';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-18T14:03:00Z' });

/** UID as the API answers it: 4, 7 or 10 bytes, uppercase hex without separators. */
export const NFC_UID_PATTERN = /^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/;
/** UID as a request may give it: the same in either case. */
const UID_INPUT_PATTERN = /^(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{14}|[0-9A-Fa-f]{20})$/;

const uid = () =>
  z
    .string()
    .regex(NFC_UID_PATTERN)
    .meta({ description: 'UID of the tag, uppercase hex (7 bytes for NTAG21x)', example: '04A1B2C3D4E5F6' });

const uidInput = () =>
  z
    .string()
    .regex(UID_INPUT_PATTERN, { error: 'nfcUid' })
    .meta({ description: 'UID in hex, 4, 7 or 10 bytes, either case', example: '04A1B2C3D4E5F6' });

/** A UID as the API carries it: uppercase hex. */
export function normalizeUid(value: string): string {
  return value.toUpperCase();
}

export const NFC_READER_STATUSES = ['off', 'unavailable', 'absent', 'ambiguous', 'connected'] as const;
export type NfcReaderStatus = (typeof NFC_READER_STATUSES)[number];

export const NfcReaderSchema = z
  .object({
    status: z.enum(NFC_READER_STATUSES).meta({
      description:
        '`off`: NFC is switched off in the configuration. `unavailable`: PC/SC cannot be reached or its library ' +
        'is missing (the bridge retries while PC/SC is away). `absent`: no reader whose name matches. ' +
        '`ambiguous`: more than one matches, so none is used. `connected`: the contactless reader is there',
    }),
    name: z.string().nullable().meta({
      description: 'Name of the reader in use, without the serial number the driver adds; `null` without one',
      example: 'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] 00 00',
    }),
    since: timestamp().nullable().meta({ description: 'When the status last changed' }),
  })
  .meta({ id: 'NfcReader' });
export type NfcReader = z.infer<typeof NfcReaderSchema>;

export const NFC_TAG_KINDS = ['openspool', 'empty', 'ntag_other_content', 'foreign', 'unreadable'] as const;
export type NfcTagKind = (typeof NFC_TAG_KINDS)[number];

export const NFC_CHIPS = [
  'ntag213',
  'ntag215',
  'ntag216',
  'ntag_or_ultralight',
  'mifare_classic_1k',
  'mifare_classic_4k',
  'mifare_mini',
  'storage_other',
  'iso14443_4',
  'unknown',
] as const;
export type NfcChip = (typeof NFC_CHIPS)[number];

/** Why a tag cannot take OpenSpool data. */
export const NFC_REFUSALS = [
  'foreign',
  'locked',
  'read_only',
  'not_formatted',
  'unsupported',
  'too_small',
  'unreadable',
] as const;
export type NfcRefusal = (typeof NFC_REFUSALS)[number];

const OPENSPOOL_TYPE = /^[A-Za-z0-9+\- ]{1,20}$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]{1,40}$/;

/** What is written onto a tag: the fields of an OpenSpool record. `protocol` and `version` are added. */
export const OpenSpoolRecordSchema = z
  .object({
    type: z
      .string()
      .regex(OPENSPOOL_TYPE, { error: 'openSpoolType' })
      .meta({ description: 'Material, 1–20 letters, digits, space, + or -', example: 'PLA' }),
    color_hex: z
      .string()
      .regex(/^#?[0-9A-Fa-f]{6}$/, { error: 'openSpoolColor' })
      .meta({
        description: 'Colour as RRGGBB, with or without `#`; written without it, in uppercase',
        example: 'FFAA00',
      }),
    brand: z
      .string()
      .regex(PRINTABLE_ASCII, { error: 'openSpoolBrand' })
      .meta({ description: 'Brand, 1–40 printable ASCII characters', example: 'Generic' }),
    min_temp: z.number().int().min(0).max(500).meta({ description: 'Lowest nozzle temperature in °C' }),
    max_temp: z.number().int().min(0).max(500).meta({ description: 'Highest nozzle temperature in °C' }),
  })
  .refine((record) => record.min_temp <= record.max_temp, {
    path: ['min_temp'],
    error: 'openSpoolTemperatures',
  })
  .meta({ id: 'OpenSpoolRecord' });
export type OpenSpoolRecord = z.infer<typeof OpenSpoolRecordSchema>;

/** A record in the form it is written in: the colour as `RRGGBB` in uppercase, without `#`. */
export function normalizeOpenSpoolRecord(record: OpenSpoolRecord): OpenSpoolRecord {
  return { ...record, color_hex: record.color_hex.replace(/^#/, '').toUpperCase() };
}

/** OpenSpool data as read from a tag: each field checked on its own, `null` where it is missing or malformed. */
export const OpenSpoolDataSchema = z
  .object({
    version: z.string().nullable().meta({ example: '1.0' }),
    type: z.string().nullable().meta({ example: 'PLA' }),
    color_hex: z
      .string()
      .regex(/^[0-9A-F]{6}$/)
      .nullable()
      .meta({ description: 'RRGGBB, uppercase; an alpha channel on the tag is dropped', example: 'FFAA00' }),
    brand: z.string().nullable().meta({ example: 'Generic' }),
    min_temp: z.number().int().nullable().meta({ description: '°C' }),
    max_temp: z.number().int().nullable().meta({ description: '°C' }),
  })
  .meta({ id: 'OpenSpoolData' });
export type OpenSpoolData = z.infer<typeof OpenSpoolDataSchema>;

export const NfcTagSchema = z
  .object({
    uid: uid()
      .nullable()
      .meta({ description: 'UID of the tag, uppercase hex; `null` if it could not be read' }),
    kind: z.enum(NFC_TAG_KINDS).meta({
      description:
        '`openspool`: an NTAG with an OpenSpool record. `empty`: an NTAG without data (also one that is not ' +
        'formatted for NDEF). `ntag_other_content`: an NTAG with other or damaged data. `foreign`: another chip, ' +
        'for example the MIFARE Classic of an original Bambu spool – only its UID is read. `unreadable`: reading ' +
        'failed',
    }),
    chip: z.enum(NFC_CHIPS).meta({
      description:
        'From the ATR and, for an NTAG, the size its capability container declares. `ntag_or_ultralight`: the ' +
        'MIFARE Ultralight family with another or an unknown size',
    }),
    atr: z.string().nullable().meta({ description: 'ATR as the reader reports it, uppercase hex' }),
    data_area_bytes: z
      .number()
      .int()
      .nullable()
      .meta({ description: 'Size of the NDEF data area of an NTAG (496 for an NTAG215)' }),
    writable: z.boolean().meta({ description: 'Whether the bridge would write OpenSpool data onto it' }),
    refusal: z
      .enum(NFC_REFUSALS)
      .nullable()
      .meta({
        description:
          'Why the bridge would not write onto it; `null` when writable. `unsupported`: an NTAG-like chip whose ' +
          'data area is not that of an NTAG213, NTAG215 or NTAG216',
      }),
    openspool: OpenSpoolDataSchema.nullable().meta({
      description: 'With `kind` `openspool`; `null` otherwise',
    }),
    placed_at: timestamp(),
  })
  .meta({ id: 'NfcTag' });
export type NfcTag = z.infer<typeof NfcTagSchema>;

export const NFC_WRITE_STATUSES = [
  'waiting',
  'writing',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
] as const;
export type NfcWriteStatus = (typeof NFC_WRITE_STATUSES)[number];

/** Why a write failed: the refusals of a tag, plus what can go wrong on the way. */
export const NFC_WRITE_FAILURES = [
  ...NFC_REFUSALS,
  'uid_mismatch',
  'tag_removed',
  'verify_failed',
  'io_error',
  'stopping',
] as const;
export type NfcWriteFailure = (typeof NFC_WRITE_FAILURES)[number];

export const NfcWriteSchema = z
  .object({
    id: z
      .number()
      .int()
      .positive()
      .meta({ description: 'Counts the write requests since the bridge started' }),
    status: z.enum(NFC_WRITE_STATUSES).meta({
      description:
        '`waiting` for a tag, `writing` it, or how it ended. A new request can start once it is no longer ' +
        '`waiting` or `writing`',
    }),
    openspool: OpenSpoolRecordSchema.meta({ description: 'What is to be written, the colour normalised' }),
    expected_uid: uid().nullable().meta({ description: 'Only a tag with this UID is written' }),
    uid: uid().nullable().meta({ description: 'The tag that was written, or tried' }),
    failure: z.enum(NFC_WRITE_FAILURES).nullable().meta({ description: 'With `failed`; `null` otherwise' }),
    started_at: timestamp(),
    expires_at: timestamp().meta({ description: 'Without a tag until then, the request times out' }),
    finished_at: timestamp().nullable(),
  })
  .meta({ id: 'NfcWrite' });
export type NfcWrite = z.infer<typeof NfcWriteSchema>;

export const NfcStateSchema = z
  .object({
    reader: NfcReaderSchema,
    tag: NfcTagSchema.nullable().meta({ description: 'The tag on the reader; `null` without one' }),
    write: NfcWriteSchema.nullable().meta({
      description: 'The current or last write request since the bridge started; `null` before the first',
    }),
    mock: z.boolean().meta({ description: 'A mock stands in for the reader (`MOCK_HARDWARE`)' }),
  })
  .meta({ id: 'NfcState' });
export type NfcState = z.infer<typeof NfcStateSchema>;

export const MAX_WRITE_TIMEOUT_SECONDS = 120;
export const DEFAULT_WRITE_TIMEOUT_SECONDS = 30;

export const NfcWriteRequestSchema = z
  .object({
    openspool: OpenSpoolRecordSchema,
    expected_uid: uidInput()
      .optional()
      .meta({ description: 'Write only onto the tag with this UID; another tag fails with `uid_mismatch`' }),
    timeout_seconds: z
      .number()
      .int()
      .min(1)
      .max(MAX_WRITE_TIMEOUT_SECONDS)
      .optional()
      .meta({ description: 'How long to wait for a tag when none is on the reader, 1–120 s; default 30' }),
  })
  .meta({ id: 'NfcWriteRequest' });
export type NfcWriteRequest = z.infer<typeof NfcWriteRequestSchema>;

export const NfcWriteResultSchema = z
  .object({
    uid: uid(),
    openspool: OpenSpoolDataSchema.meta({ description: 'What the tag holds now, read back after writing' }),
    written_at: timestamp(),
  })
  .meta({ id: 'NfcWriteResult' });
export type NfcWriteResult = z.infer<typeof NfcWriteResultSchema>;

export const NfcCancelResultSchema = z
  .object({
    cancelled: z.boolean().meta({ description: 'Whether a waiting write request was cancelled' }),
  })
  .meta({ id: 'NfcCancelResult' });

export const NfcEventSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('reader_connected'), at: timestamp() }),
    z.object({ kind: z.literal('reader_disconnected'), at: timestamp() }),
    z.object({
      kind: z.literal('tag_placed'),
      at: timestamp(),
      tag: NfcTagSchema,
      already_on_reader: z.boolean().meta({
        description:
          '`true`: nobody placed the tag just now – it lay on the reader when the reader came up (a start of the ' +
          'bridge, the reader plugged in again, PC/SC restarted) or became the one in use. A tag reported within ' +
          '5 s of its reader coming up counts as such. `false` otherwise',
      }),
      back_on_reader: z.boolean().meta({
        description:
          '`true`: nobody placed the tag just now either – the reader has held it since it was last empty for ' +
          '10 s: it lost the tag for a moment, the tag was lifted only briefly, or it lay under another tag that ' +
          'was taken away. A tag the reader has not held in that time is placed, also on top of one that lies ' +
          'there. Never `true` together with `already_on_reader`. A person placed the tag when both are `false`',
      }),
    }),
    z.object({ kind: z.literal('tag_removed'), at: timestamp(), uid: uid().nullable() }),
    z.object({ kind: z.literal('write_started'), at: timestamp(), write: NfcWriteSchema }),
    z.object({ kind: z.literal('write_finished'), at: timestamp(), write: NfcWriteSchema }),
  ])
  .meta({
    id: 'NfcEvent',
    description:
      '`reader_connected` / `reader_disconnected`: the reader status became or stopped being `connected`. ' +
      '`tag_placed`: a tag was put on the reader and read, once per placing – or found on a reader that came ' +
      'up (`already_on_reader`), or found again after the reader lost it for a moment (`back_on_reader`). ' +
      '`tag_removed`: it was taken off. ' +
      '`write_started` / `write_finished`: a write request began or ended (`write.status` says how)',
  });
export type NfcEvent = z.infer<typeof NfcEventSchema>;

/** Tags for the mock reader (`MOCK_HARDWARE=true`), for tests and development without the reader. */
export const MOCK_TAG_CHIPS = ['ntag213', 'ntag215', 'ntag216', 'mifare_classic_1k'] as const;
export type MockTagChip = (typeof MOCK_TAG_CHIPS)[number];
export const MOCK_TAG_CONTENTS = ['blank', 'unformatted', 'other', 'damaged'] as const;
export type MockTagContent = (typeof MOCK_TAG_CONTENTS)[number];

export const NfcMockTagRequestSchema = z
  .object({
    uid: uidInput().optional().meta({ description: 'Default: a random one of the right length' }),
    chip: z.enum(MOCK_TAG_CHIPS).optional().meta({ description: 'Default `ntag215`' }),
    content: z
      .enum(MOCK_TAG_CONTENTS)
      .optional()
      .meta({
        description:
          'NTAG only, without `openspool`: `blank` (formatted, no data; the default), `unformatted` (no ' +
          'capability container), `other` (a URI record), `damaged` (an NDEF TLV that runs past the data)',
      }),
    openspool: OpenSpoolRecordSchema.optional().meta({ description: 'NTAG only: an OpenSpool record on it' }),
    locked: z.boolean().optional().meta({ description: 'NTAG only: static lock bits set' }),
    read_only: z.boolean().optional().meta({ description: 'NTAG only: capability container read-only' }),
  })
  .meta({ id: 'NfcMockTagRequest' });
export type NfcMockTagRequest = z.infer<typeof NfcMockTagRequestSchema>;

export const NfcMockReaderRequestSchema = z
  .object({ connected: z.boolean().meta({ description: 'Plug the mock reader in or pull it' }) })
  .meta({ id: 'NfcMockReaderRequest' });
