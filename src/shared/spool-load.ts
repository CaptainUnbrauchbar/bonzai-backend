// The load window (AP-33, step 2): after a scan at the NFC reader the bridge waits 60 s for the spool to be pushed
// into an AMS slot (or for a slot chosen by hand), waits until the AMS has read the slot, writes it and selects its K
// profile – or, for an original Bambu spool, assigns it by its spool ID and learns the scanned tag. Pure zod, no
// Hono; the single source for the types and the OpenAPI document. The touch panel builds its dialog on this.
import { z } from 'zod';
import { KProfileResultSchema } from './slots.ts';
import { SpoolSchema } from './spools.ts';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-18T14:03:00Z' });

/** `load`: the scanned tag belongs to a spool of the copy. `learn`: an unknown tag of an original Bambu spool. */
export const SPOOL_LOAD_MODES = ['load', 'learn'] as const;
export type SpoolLoadMode = (typeof SPOOL_LOAD_MODES)[number];

/** The first three are an open window; the others say how one ended. */
export const SPOOL_LOAD_STATUSES = [
  'waiting',
  'reading',
  'writing',
  'assigned',
  'unknown_spool',
  'expired',
  'cancelled',
  'failed',
] as const;
export type SpoolLoadStatus = (typeof SPOOL_LOAD_STATUSES)[number];

/** Why a window ended as `failed`. */
export const SPOOL_LOAD_FAILURES = [
  'not_read',
  'bambu_mismatch',
  'bambu_not_recognised',
  'read_timeout',
  'printer_unreachable',
  'awaiting_slots',
  'control_busy',
  'filament_change',
  'write_failed',
  'internal',
] as const;
export type SpoolLoadFailureCode = (typeof SPOOL_LOAD_FAILURES)[number];

/** Why a window was cancelled. */
export const SPOOL_LOAD_CANCEL_REASONS = ['user', 'replaced', 'other_tag'] as const;
export type SpoolLoadCancelReason = (typeof SPOOL_LOAD_CANCEL_REASONS)[number];

/** Why a tag that was placed opened no window. */
export const SPOOL_LOAD_NO_WINDOW_REASONS = [
  'busy',
  'unknown_tag',
  'unsupported',
  'unreadable',
  'already_on_reader',
  'back_on_reader',
] as const;
export type SpoolLoadNoWindowReason = (typeof SPOOL_LOAD_NO_WINDOW_REASONS)[number];

export const SPOOL_LOAD_EVENT_KINDS = [
  'opened',
  'extended',
  'slot_detected',
  'ambiguous',
  'slot_lost',
  'writing',
  'assigned',
  'unknown_spool',
  'expired',
  'cancelled',
  'failed',
  'taught',
  'no_window',
] as const;
export type SpoolLoadEventKind = (typeof SPOOL_LOAD_EVENT_KINDS)[number];

/** A text in every language of the bridge: the live WebSocket has no language of a request. */
export const LocalisedTextSchema = z
  .object({ en: z.string(), de: z.string() })
  .meta({ id: 'LocalisedText', description: 'The same text in English and German' });
export type LocalisedText = z.infer<typeof LocalisedTextSchema>;

export const SpoolLoadSlotSchema = z
  .object({
    ams_id: z
      .number()
      .int()
      .min(0)
      .max(255)
      .meta({ description: 'The AMS unit; 255 for the external holder', example: 0 }),
    tray_id: z
      .number()
      .int()
      .min(0)
      .max(254)
      .meta({ description: 'The slot within the unit; 254 for the external holder', example: 3 }),
  })
  .meta({ id: 'SpoolLoadSlot' });
export type SpoolLoadSlot = z.infer<typeof SpoolLoadSlotSchema>;

export const SpoolLoadTeachSchema = z
  .object({
    status: z.enum(['pending', 'linked', 'already_linked', 'failed', 'not_verified']).meta({
      description:
        '`pending`: the spool is assigned and the bridge is storing the tag in the app; the event `taught` brings ' +
        'the outcome. `linked`: the app now keeps the scanned tag UID on the spool. `already_linked`: the spool ' +
        'has another tag UID in the app (an original Bambu spool has two tags, the app keeps one), which is not ' +
        'replaced. `failed`: the app could not be reached or refused it – nothing is queued, the next scan ' +
        'followed by an insertion tries again. `not_verified`: the AMS read another tag than the scanned one – ' +
        'the other tag of this spool, or another spool that was pushed in – so the scanned tag is not stored. ' +
        'None of them undoes the assignment: the spool in the slot is assigned by what the AMS read',
    }),
    verified: z.boolean().meta({
      description:
        'The AMS read the very tag that was scanned (`tag_uid` of the slot begins with the scanned UID). Only ' +
        'such a tag is stored; `false` goes with `not_verified`',
    }),
    message: LocalisedTextSchema.nullable().meta({
      description: 'With `already_linked`, `failed` and `not_verified`',
    }),
  })
  .meta({ id: 'SpoolLoadTeach' });
export type SpoolLoadTeach = z.infer<typeof SpoolLoadTeachSchema>;

export const SpoolLoadFailureSchema = z
  .object({
    code: z.enum(SPOOL_LOAD_FAILURES).meta({
      description:
        '`not_read`: the AMS did not read the spool (a print runs or filament is loaded), so the bridge cannot ' +
        'tell an original Bambu spool – re-read the tag later. `bambu_mismatch`: the slot holds an original Bambu ' +
        'spool that is not the scanned spool; never written. `bambu_not_recognised`: the AMS found no original ' +
        'Bambu spool where one was expected. `read_timeout`: the AMS did not finish reading the slot in time. ' +
        '`printer_unreachable`: no fresh report of the printer. `awaiting_slots`: the printer is connected but ' +
        'has not reported the slots again since the connection was made. `control_busy`: another printer ' +
        'command stayed under way. `filament_change`: the AMS was busy with a filament change for too long ' +
        '(the window waits for a change to end – its own time stands still – but not for ever). `write_failed`: writing or assigning the slot failed – `error_code` and ' +
        '`message` are those of `PUT /api/slots/{ams_id}/{tray_id}`. `internal`: an unexpected error',
    }),
    error_code: z.string().nullable().meta({
      description:
        'With `write_failed`: the error code of the refusal (`conflict`, `unavailable`, `timeout`, …)',
      example: 'conflict',
    }),
    message: LocalisedTextSchema,
  })
  .meta({ id: 'SpoolLoadFailure' });
export type SpoolLoadFailure = z.infer<typeof SpoolLoadFailureSchema>;

export const SpoolLoadWindowSchema = z
  .object({
    id: z.number().int().positive().meta({ description: 'Counts the windows since the bridge started' }),
    mode: z.enum(SPOOL_LOAD_MODES).meta({
      description:
        '`load`: the scanned tag belongs to `spool`. `learn`: the tag of an original Bambu spool the copy does ' +
        'not know by this tag – ask to push the spool into the AMS; the bridge then knows it by its Bambu spool ' +
        'ID and stores the tag, if the AMS read that very tag (`teach`)',
    }),
    status: z.enum(SPOOL_LOAD_STATUSES).meta({
      description:
        '`waiting` for an insertion or a slot chosen by hand, until `expires_at`. `reading`: a slot is set and ' +
        'the AMS still reads it, or turns the original Bambu spool it has read to measure what is left (about ' +
        '20 s more). `writing`: the bridge writes the slot and selects its K profile, or assigns an ' +
        'original Bambu spool and stores its tag. Ended: `assigned` (the spool sits in `slot`), `unknown_spool` ' +
        '(`learn`: the AMS read an original Bambu spool the copy does not know – create or link it with ' +
        '`tray_uuid`, and with `uid` only when `tag_verified` is `true`), `expired` (no insertion in time: the ' +
        'spool counts as put aside), `cancelled`, `failed`',
    }),
    uid: z.string().meta({ description: 'UID of the scanned tag, uppercase hex', example: '04A1B2C3D4E5F6' }),
    spool: SpoolSchema.nullable().meta({
      description:
        'The spool from the copy: with `load` the scanned one; with `learn` `null` until the AMS has named it',
    }),
    opened_at: timestamp(),
    expires_at: timestamp().nullable().meta({ description: 'While `waiting`; `null` otherwise' }),
    expires_in_seconds: z
      .number()
      .int()
      .min(0)
      .nullable()
      .meta({ description: 'The same as seconds from now, for clients whose clock is off' }),
    slot: SpoolLoadSlotSchema.nullable().meta({ description: 'The slot detected or chosen; `null` before' }),
    detection: z
      .enum(['automatic', 'manual', 'elsewhere'])
      .nullable()
      .meta({
        description:
          'How `slot` came about: `automatic` (the AMS reported the insertion), `manual` (chosen through ' +
          '`PUT /api/spool-load/slot`), `elsewhere` (the spool was assigned a slot by another way meanwhile: ' +
          '`PUT /api/slots/…` or, for an original Bambu spool, the bridge by its spool ID)',
      }),
    candidates: z.array(SpoolLoadSlotSchema).meta({
      description:
        'Several slots were filled at the same moment: the bridge cannot tell which one took the scanned spool. ' +
        'Choose one of them by hand (`PUT /api/spool-load/slot`); empty otherwise',
    }),
    source: z
      .enum(['scan', 'bambu', 'manual'])
      .nullable()
      .meta({
        description:
          'With `assigned`: how the assignment is kept (`GET /api/slots`) – `scan` (the bridge wrote the slot), ' +
          '`bambu` (an original Bambu spool, never written), `manual` (assigned through `PUT /api/slots/…`)',
      }),
    k_profile: KProfileResultSchema.nullable().meta({
      description: 'With `assigned` after the bridge wrote the slot: the K profile step; `null` otherwise',
    }),
    tray_uuid: z
      .string()
      .nullable()
      .meta({ description: 'The Bambu spool ID the AMS read in `slot`, with an original Bambu spool' }),
    tag_verified: z
      .boolean()
      .nullable()
      .meta({
        description:
          'With an original Bambu spool in `slot` (`assigned` as `bambu`, `unknown_spool`): whether the AMS read ' +
          'the very tag that was scanned (`tag_uid` of the slot begins with `uid`). `false`: `uid` may be the ' +
          'other tag of this spool or the tag of another spool – never store it on the spool. `null` otherwise',
      }),
    teach: SpoolLoadTeachSchema.nullable().meta({
      description:
        'With `learn` and `assigned`: whether the scanned tag UID was stored on the spool in the app. With a tag ' +
        'the AMS itself read the window ends `assigned` with `pending` and is updated once the app has answered ' +
        '(event `taught`) – unless another scan opened a new window meanwhile; with any other tag it ends ' +
        '`assigned` with `not_verified`, and nothing is stored',
    }),
    failure: SpoolLoadFailureSchema.nullable().meta({ description: 'With `failed`' }),
    cancel_reason: z
      .enum(SPOOL_LOAD_CANCEL_REASONS)
      .nullable()
      .meta({
        description:
          'With `cancelled`: `user` (`DELETE /api/spool-load`), `replaced` (another tag was scanned; its own window ' +
          'or `no_window` follows) or `other_tag` (another card showed on the reader without a scan while the window ' +
          'waited: a tag the reader has held and shows again – a spool picked up once more within seconds, or a tag ' +
          'that rests on the reader and shows when the scanned one is taken away –, a tag found when the reader came ' +
          'up, or a card that could not be read. The bridge then no longer knows which spool is pushed in next and ' +
          'writes nothing: show `cancel_message`)',
      }),
    cancel_message: LocalisedTextSchema.nullable().meta({
      description: 'With `cancelled` as `other_tag`: what to tell the person; `null` otherwise',
    }),
    finished_at: timestamp().nullable(),
  })
  .meta({ id: 'SpoolLoadWindow' });
export type SpoolLoadWindow = z.infer<typeof SpoolLoadWindowSchema>;

export const SpoolLoadStateSchema = z
  .object({
    enabled: z.boolean().meta({
      description:
        '`false`: no window ever opens – NFC is off, the bridge has no slot assignment, or it replays a recording',
    }),
    window_seconds: z.number().int().positive().meta({ description: 'How long a window waits', example: 60 }),
    window: SpoolLoadWindowSchema.nullable().meta({
      description: 'The open window, or the last one since the bridge started; `null` before the first',
    }),
  })
  .meta({ id: 'SpoolLoadState' });
export type SpoolLoadState = z.infer<typeof SpoolLoadStateSchema>;

export const SpoolLoadEventSchema = z
  .object({
    kind: z.enum(SPOOL_LOAD_EVENT_KINDS).meta({
      description:
        '`opened`: a scan opened a window. `extended`: the same tag was scanned again, the time starts anew. ' +
        '`slot_detected`: a slot is set, by the AMS’s report or by hand (`window.status` `reading`). `ambiguous`: ' +
        'several slots were filled at once (`window.candidates`). `slot_lost`: the spool was pulled out again ' +
        'before the slot was set up; the window waits again. `writing`: the AMS has read the slot, the bridge ' +
        'sets it up. `assigned`, `unknown_spool`, `expired`, `cancelled`, `failed`: the window ended that way. ' +
        '`taught`: the link of a learned tag to its spool in the app ended, after `assigned`: `window.teach` is no ' +
        'longer `pending` (the window is still `assigned`). `no_window`: a tag showed on the reader and opened ' +
        'none (`reason`); the state is as the event before left it',
    }),
    at: timestamp(),
    window_id: z
      .number()
      .int()
      .positive()
      .nullable()
      .meta({ description: 'The window concerned; `null` with `no_window`' }),
    uid: z
      .string()
      .nullable()
      .meta({ description: 'UID of the tag concerned; `null` when it could not be read' }),
    reason: z
      .enum(SPOOL_LOAD_NO_WINDOW_REASONS)
      .nullable()
      .meta({
        description:
          'With `no_window`: `busy` (a slot is being read or written for another spool – scan again afterwards), ' +
          '`unknown_tag` (an NTAG no spool of the copy has: offer to create or link a spool), `unsupported` ' +
          '(another chip than an NTAG or the MIFARE Classic 1K of an original Bambu spool), `unreadable`, ' +
          '`already_on_reader` (nobody placed the tag: it lay on the reader when the reader came up – a start of ' +
          'the bridge, the reader plugged in again; `POST /api/spool-load` opens its window on purpose), ' +
          '`back_on_reader` (nobody placed the tag either: the reader lost it for a moment, it was lifted for ' +
          'less than 10 s, or it lay under a scanned tag that was taken away; no error to show for the tag ' +
          'itself; `POST /api/spool-load`, or taking everything off the reader for 10 s, opens its window). A ' +
          'window that waited for another tag was cancelled just before (`cancelled`, `cancel_reason` ' +
          '`other_tag`) when the reason is `already_on_reader`, `back_on_reader` or `unreadable`',
      }),
  })
  .meta({ id: 'SpoolLoadEvent' });
export type SpoolLoadEvent = z.infer<typeof SpoolLoadEventSchema>;

export const SpoolLoadCancelResultSchema = z
  .object({
    cancelled: z.boolean().meta({ description: 'Whether an open window was cancelled' }),
    state: SpoolLoadStateSchema,
  })
  .meta({ id: 'SpoolLoadCancelResult' });
export type SpoolLoadCancelResult = z.infer<typeof SpoolLoadCancelResultSchema>;

export const SpoolLoadScanResultSchema = z
  .object({
    opened: z.boolean().meta({
      description:
        'A window waits for the tag on the reader now: opened, or its time started anew. `false` while a slot is ' +
        'being read or set up, also for the tag of that very window (`busy`)',
    }),
    reason: z
      .enum(SPOOL_LOAD_NO_WINDOW_REASONS)
      .nullable()
      .meta({ description: 'Why none is, as the event `no_window` names it; `null` with `opened`' }),
    state: SpoolLoadStateSchema,
  })
  .meta({ id: 'SpoolLoadScanResult' });
export type SpoolLoadScanResult = z.infer<typeof SpoolLoadScanResultSchema>;
