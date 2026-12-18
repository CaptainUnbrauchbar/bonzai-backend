// The live printer API (step 1.10): the snapshot of `GET /api/printer`, and then every change of it, over a
// WebSocket. Pure zod, no Hono; the single source for the types and the OpenAPI document.
//
// Every message is one JSON object with a `type`. A reader ignores a `type` it does not know: new kinds of message
// may appear without notice. The snapshot inside a `snapshot` message is the same contract as the REST answer, with
// its own `schema_version`.
import { z } from 'zod';
import { NfcEventSchema, NfcStateSchema } from './nfc.ts';
import { PrinterSnapshotSchema } from './printer.ts';
import { SlotEventSchema, SlotFreshnessSchema, SlotSchema } from './slots.ts';
import { SpoolLoadEventSchema, SpoolLoadStateSchema } from './spool-load.ts';

/** The path of the WebSocket. A ticket is valid for this path only. */
export const PRINTER_LIVE_PATH = '/api/printer/live';

const timestamp = () => z.string().meta({ description: 'ISO 8601 in UTC', example: '2026-12-17T14:03:00Z' });

export const LiveTicketSchema = z
  .object({
    ticket: z.string().meta({
      description:
        'Opens one WebSocket on the path it was fetched for (`GET /api/printer/live?ticket=…` or ' +
        '`GET /api/camera/live?ticket=…`), once, for the kind of token that fetched it',
      example: 'pXr0b3Jx3m2hVb8fJ2kq1Zl7Wc9yT4nA6dEeF5gHiJk',
    }),
    expires_at: timestamp().meta({ description: 'Unused after this time, the ticket is void' }),
    expires_in_seconds: z
      .number()
      .int()
      .positive()
      .meta({ description: 'The same as seconds from now, for clients whose clock is off' }),
  })
  .meta({ id: 'LiveTicket' });
export type LiveTicket = z.infer<typeof LiveTicketSchema>;

export const PrinterLiveSnapshotMessageSchema = z
  .object({
    type: z.literal('snapshot'),
    snapshot: PrinterSnapshotSchema,
  })
  .meta({
    id: 'PrinterLiveSnapshotMessage',
    description:
      'The whole snapshot: first right after the connection opens, then whenever it changed (`generated_at` ' +
      'alone is no change), at most one per second',
  });

export const PrinterLiveHeartbeatMessageSchema = z
  .object({
    type: z.literal('heartbeat'),
    sent_at: timestamp(),
  })
  .meta({
    id: 'PrinterLiveHeartbeatMessage',
    description:
      'Sent every 30 s when no other message went out in that time, so that a client can tell a quiet printer ' +
      'from a dead connection',
  });

export const PrinterLiveNfcMessageSchema = z
  .object({
    type: z.literal('nfc'),
    event: NfcEventSchema.nullable().meta({
      description:
        'What happened; `null` for the state right after the connection opens or a change without a named event',
    }),
    state: NfcStateSchema.meta({ description: 'The NFC state after it, as `GET /api/nfc` answers' }),
  })
  .meta({
    id: 'PrinterLiveNfcMessage',
    description:
      'The NFC reader (admin and panel only): its state right after the snapshot when the connection opens, then ' +
      'every event at once – reader connected or disconnected, tag placed or removed, a write started or finished',
  });

export const PrinterLiveSlotsMessageSchema = z
  .object({
    type: z.literal('slots'),
    event: SlotEventSchema.nullable().meta({
      description:
        'What changed; `null` for the list right after the connection opens, and when only `fresh`, ' +
        '`stale_since` or `stale_reason` changed',
    }),
    slots: z.array(SlotSchema).meta({ description: 'The slots afterwards, as `GET /api/slots` answers' }),
    ...SlotFreshnessSchema.shape,
  })
  .meta({
    id: 'PrinterLiveSlotsMessage',
    description:
      'The spools in the slots (admin and panel only): the list right after the snapshot when the connection ' +
      'opens, then at once whenever an assignment begins or ends, and within a moment whenever the list stops ' +
      'or starts being the printer’s (`fresh`, as `GET /api/slots` answers). A change of what the printer ' +
      'reports of a slot sends no message: the snapshot shows the AMS',
  });

export const PrinterLiveSpoolLoadMessageSchema = z
  .object({
    type: z.literal('spool_load'),
    event: SpoolLoadEventSchema.nullable().meta({
      description: 'What happened; `null` for the state right after the connection opens',
    }),
    state: SpoolLoadStateSchema.meta({
      description: 'The load window after it, as `GET /api/spool-load` answers',
    }),
  })
  .meta({
    id: 'PrinterLiveSpoolLoadMessage',
    description:
      'The load window after an NFC scan (admin and panel only): its state right after the slots when the ' +
      'connection opens, then every event at once – a window opened, its slot detected, the slot being set up, ' +
      'and how it ended. Count the seconds down from `state.window.expires_in_seconds` of the message',
  });

export const PrinterLiveMessageSchema = z
  .discriminatedUnion('type', [
    PrinterLiveSnapshotMessageSchema,
    PrinterLiveHeartbeatMessageSchema,
    PrinterLiveNfcMessageSchema,
    PrinterLiveSlotsMessageSchema,
    PrinterLiveSpoolLoadMessageSchema,
  ])
  .meta({ id: 'PrinterLiveMessage' });
export type PrinterLiveMessage = z.infer<typeof PrinterLiveMessageSchema>;
