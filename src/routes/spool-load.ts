// The load window (AP-33, step 2): after a scan at the NFC reader the bridge waits for the spool to be pushed into a
// slot and sets that slot up. Reading the window, opening it again for the tag on the reader, cancelling it and
// choosing its slot by hand – for the touch panel and the app (admin); not for the slicer. The live WebSocket sends
// every event of it (`spool_load`).

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { unavailable } from '../lib/errors.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import { offSpoolLoadState, type SpoolLoadService } from '../services/spool-load/service.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';
import {
  SpoolLoadCancelResultSchema,
  SpoolLoadScanResultSchema,
  SpoolLoadSlotSchema,
  SpoolLoadStateSchema,
} from '../shared/spool-load.ts';

/** The kinds of token that see and steer the load window; the live feed sends them the `spool_load` messages too. */
export const SPOOL_LOAD_ROLES = ['admin', 'panel'] as const;

export type SpoolLoadRouteDeps = {
  /** `null`: no load window on this bridge (NFC off, no slot assignment, the replay of a recording). */
  spoolLoad: SpoolLoadService | null;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

export function spoolLoadRoutes({ spoolLoad }: SpoolLoadRouteDeps) {
  const app = createRouter();
  const service = () => {
    if (!spoolLoad) throw unavailable((m) => m.spoolLoad.off);
    return spoolLoad;
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/spool-load',
      ...allow(...SPOOL_LOAD_ROLES),
      tags: ['Spool load'],
      summary: 'The load window after a scan',
      description:
        'A tag placed on the NFC reader opens a window: for a tag a spool of the copy has (`mode` `load`, with ' +
        '`spool`), and for an unknown tag of an original Bambu spool (`mode` `learn`: ask to push it into the ' +
        'AMS). Only a tag a person placed does: one that lay on the reader when the reader came up (a start of ' +
        'the bridge, the reader plugged in again) opens nothing by itself (`no_window`, `already_on_reader`), nor ' +
        'does one the reader lost for a moment, that was lifted for less than 10 s or that lay under the ' +
        'scanned tag (`back_on_reader`). While a window waits, such a tag that is not the window’s own – and a ' +
        'card that could not be read, unless it shows within 2 s after the window’s own tag left the reader – ends ' +
        'it (`cancelled`, `cancel_reason` `other_tag`, `cancel_message`): the ' +
        'bridge never writes values for a spool it is not sure of, so the spool is scanned again. The window ' +
        'waits `window_seconds` (`expires_in_seconds` counts down) for the AMS to report filament pushed into a ' +
        'slot that was empty – or for a slot chosen by hand – then until the AMS has read the slot and, with an ' +
        'original Bambu spool, measured what is left on it (`reading`; 75 s at most together with the wait for a ' +
        'busy printer), and sets the slot up (`writing`): a ' +
        'third-party spool’s slot is written and its K profile selected, as `PUT /api/slots/{ams_id}/{tray_id}` ' +
        'does; an original Bambu spool is never written, only assigned by the spool ID the AMS read, and with ' +
        '`learn` the scanned tag UID is then stored on the spool in the app – only when the AMS read that very ' +
        'tag (otherwise `teach.status` `not_verified`: assigned, not stored), and after the window has ended ' +
        '`assigned`, so that a slow app holds nothing up: `teach` is `pending` until the app has answered (event ' +
        '`taught`). It ends `assigned`, `unknown_spool` (`learn`: no spool of the copy has that Bambu spool ID – ' +
        'create or link one with `tray_uuid`, and with `uid` only when `tag_verified` is `true`), `expired`, ' +
        '`cancelled` or `failed` (`failure.code` and a text in English and German). Answers the open window or ' +
        'the last one; the live WebSocket (`GET /api/printer/live`) sends the same state with every event as a ' +
        '`spool_load` message. Without the NFC reader or the slot assignment `enabled` is `false`.',
      responses: { 200: jsonContent(SpoolLoadStateSchema, 'The load window') },
    }),
    (c) => c.json(spoolLoad ? spoolLoad.state() : offSpoolLoadState(), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/spool-load',
      ...allow(...SPOOL_LOAD_ROLES),
      tags: ['Spool load'],
      summary: 'Open the load window for the tag on the reader',
      description:
        'Takes the tag that lies on the NFC reader as placed just now: opens its window, or starts the time of its ' +
        'waiting window anew. For the panel once it has created or linked a spool for a tag that opened no window ' +
        '(`no_window`, `unknown_tag`), so that the spool can be pushed in without lifting it off the reader first, ' +
        'to try again after a window expired or was cancelled because another tag showed (`other_tag`), and for ' +
        'a tag that lay on the reader when the reader came up or came back onto it (`no_window`, ' +
        '`already_on_reader` or `back_on_reader`). `opened` says whether a window ' +
        'waits for the tag now, `reason` why not – `busy` while a slot is being read or set up, also for the tag ' +
        'of that very window. 409 without a tag on the reader.',
      responses: {
        200: jsonContent(SpoolLoadScanResultSchema, 'Whether a window is open for the tag, and the state'),
        409: errorResponses[409],
        503: { description: 'No load window on this bridge (`unavailable`)', content: errorContent },
      },
    }),
    (c) => c.json(service().rescan(), 200),
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/spool-load',
      ...allow(...SPOOL_LOAD_ROLES),
      tags: ['Spool load'],
      summary: 'Cancel the load window',
      description:
        'Ends the open window as `cancelled`: the spool counts as put aside, and a spool already pushed into a ' +
        'slot stays there without an assignment. Without an open window `cancelled` is `false`. A slot that is ' +
        'being set up right now is not interrupted (409).',
      responses: {
        200: jsonContent(SpoolLoadCancelResultSchema, 'Whether a window was cancelled, and the state'),
        409: errorResponses[409],
      },
    }),
    (c) => c.json(spoolLoad ? spoolLoad.cancel() : { cancelled: false, state: offSpoolLoadState() }, 200),
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/spool-load/slot',
      ...allow(...SPOOL_LOAD_ROLES),
      tags: ['Spool load'],
      summary: 'Choose the slot of the scanned spool by hand',
      description:
        'Sets the slot of the waiting window: an AMS slot that holds a spool, or the external holder (`ams_id` ' +
        '255, `tray_id` 254), which reports no insertion and so goes only this way. Answers at once with the ' +
        'window (`reading` while the AMS still reads the slot or measures its Bambu spool, otherwise `writing`); ' +
        'how it ends comes with the events and `GET /api/spool-load`. With `candidates` (several slots filled at ' +
        'once) choose one of them. A window of mode `learn` takes only one of its candidates: an unknown tag is ' +
        'learned from what the AMS reads after an insertion. Refused at once (409) without a waiting window, for ' +
        'an empty AMS slot, for the slot the printer feeds from, for a slot that is neither ready nor being read, ' +
        'and in mode `learn` for any other slot than a candidate.',
      request: { body: jsonBody(SpoolLoadSlotSchema) },
      responses: {
        200: jsonContent(SpoolLoadStateSchema, 'The window with its slot'),
        400: errorResponses[400],
        404: { description: 'The printer reports no such slot (`not_found`)', content: errorContent },
        409: errorResponses[409],
        503: {
          description:
            'No recent report of the printer – with `details[0].path` `slots.awaiting_slots` while it is connected ' +
            'but has not reported the slots again –, or no load window on this bridge (`unavailable`)',
          content: errorContent,
        },
      },
    }),
    (c) => c.json(service().chooseSlot(c.req.valid('json')), 200),
  );

  return app;
}
