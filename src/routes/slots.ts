// The spools in the AMS slots and the external holder (AP-33): which spool sits where, putting a spool into a slot
// (the bridge writes the slot and selects its K profile) and forgetting one, and two actions of the AMS on one slot:
// the feed check and reading the tag again. For the touch panel and the app (admin); not for the slicer. The live
// WebSocket sends the list again whenever an assignment changes (`slots`). With mock hardware two more routes, admin
// only, take a spool out of a slot of the simulated AMS and push one in – so that the load window after an NFC scan
// (`/api/spool-load`) can be tried without the printer.

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { unavailable } from '../lib/errors.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import type { MockSlotControls } from '../adapters/printer/control-mock.ts';
import type { SlotService } from '../services/slots/service.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';
import {
  AmsMockDryingResultSchema,
  AmsMockDryingSchema,
  AmsMockParamSchema,
  SlotAssignBodySchema,
  SlotAssignResultSchema,
  SlotFeedCheckResultSchema,
  SlotListSchema,
  SlotMockInsertSchema,
  SlotParamSchema,
  SlotRereadResultSchema,
  SlotSchema,
} from '../shared/slots.ts';

/** The kinds of token that see and change the slots; the live feed sends them the `slots` messages too. */
export const SLOT_ROLES = ['admin', 'panel'] as const;

export type SlotRouteDeps = {
  /** `null`: no slot assignment (tests of other areas). */
  slots: SlotService | null;
  /** The simulated AMS's controls (`MOCK_HARDWARE=true`, simulation); without them the mock routes do not exist. */
  mock?: MockSlotControls | null;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

export function slotRoutes({ slots, mock = null }: SlotRouteDeps) {
  const app = createRouter();
  const service = () => {
    if (!slots) throw unavailable((m) => m.slots.off);
    return slots;
  };

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/slots',
      ...allow(...SLOT_ROLES),
      tags: ['Slots'],
      summary: 'The spools in the slots',
      description:
        'Every AMS slot the printer reports and the external holder (`ams_id` 255, `tray_id` 254): what the ' +
        'printer reports for it, the spool of the app assigned to it (from the copy) and whether it holds an ' +
        'original Bambu spool that no spool of the copy knows. Answers without the printer and without the app; ' +
        'a slot the printer does not report now is listed while it has an assignment.',
      responses: { 200: jsonContent(SlotListSchema, 'The slots'), 503: errorResponses[503] },
    }),
    (c) => c.json(service().list(), 200),
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/api/slots/{ams_id}/{tray_id}',
      ...allow(...SLOT_ROLES),
      tags: ['Slots'],
      summary: 'Put a spool into a slot',
      description:
        'Assigns a spool of the copy to the slot. Any slot but one with an original Bambu spool is written ' +
        'first: `ams_filament_setting` with the spool’s material, filament ID, colour and nozzle temperatures ' +
        '(the default of the material when the spool has none), confirmed by a later status report; then the ' +
        'printer’s K profile for the filament ID and the nozzle is selected – exactly one such profile, ' +
        'otherwise the printer default – and the result says so in `k_profile` (a K profile that could not be ' +
        'selected does not undo the write). A slot with an original Bambu spool is never written: it takes only ' +
        'the spool with its Bambu spool ID (`k_profile` `null`). A spool assigned elsewhere moves here. Refused ' +
        '(409) for the slot that feeds the extruder, an AMS slot that is empty or still being read, during a ' +
        'filament change, while another printer command waits, and for a spool without material, filament ID or ' +
        'colour.',
      request: { params: SlotParamSchema, body: jsonBody(SlotAssignBodySchema) },
      responses: {
        200: jsonContent(SlotAssignResultSchema, 'Assigned; the slot and the K profile step'),
        400: errorResponses[400],
        404: {
          description: 'The printer reports no such slot, or the copy has no such spool (`not_found`)',
          content: errorContent,
        },
        409: errorResponses[409],
        503: {
          description:
            'No recent report of the printer, the connection dropped, the printer refused the command, or the ' +
            'app access is off, or the bridge replays a recording (`unavailable`)',
          content: errorContent,
        },
        504: errorResponses[504],
      },
    }),
    async (c) => {
      const slot = c.req.valid('param');
      return c.json(await service().assign(slot, c.req.valid('json').spool_id), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/api/slots/{ams_id}/{tray_id}',
      ...allow(...SLOT_ROLES),
      tags: ['Slots'],
      summary: 'Forget the spool of a slot',
      description:
        'Forgets which spool sits in the slot; nothing is sent to the printer. A slot without an assignment is ' +
        'answered as it is. The bridge also forgets an AMS slot’s spool by itself once the AMS reports the slot ' +
        'empty, never the external holder’s, which has no sensor.',
      request: { params: SlotParamSchema },
      responses: {
        200: jsonContent(SlotSchema, 'The slot afterwards'),
        400: errorResponses[400],
        404: { description: 'The printer reports no such slot (`not_found`)', content: errorContent },
        503: {
          description: 'The bridge replays a recording, whose slots cannot be changed (`unavailable`)',
          content: errorContent,
        },
      },
    }),
    (c) => c.json(service().release(c.req.valid('param')), 200),
  );

  const amsSlotErrors = {
    400: {
      description: 'Not an AMS slot: the external holder has no feeder and no tag reader (`invalid_input`)',
      content: errorContent,
    },
    404: { description: 'The printer reports no such slot (`not_found`)', content: errorContent },
    503: {
      description:
        'No recent report of the printer, the connection dropped, the printer refused the command, or the ' +
        'bridge replays a recording (`unavailable`)',
      content: errorContent,
    },
    504: errorResponses[504],
  } as const;

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/slots/{ams_id}/{tray_id}/check',
      ...allow(...SLOT_ROLES),
      tags: ['Slots'],
      summary: 'Check the feed of an AMS slot',
      description:
        'Sends `ams_select_slot`: the AMS feeder moves the slot’s filament a little (about 4 s) to show that it ' +
        'grips. Answers once a later status report showed the feeder move (the slot’s hall sensor or tray state ' +
        '27) and the slot ready again (10 s, then 504). Only an AMS slot (400 for the external holder). Refused ' +
        '(409) during a print or a filament change, while another printer command waits, and for a slot that is ' +
        'empty, loaded in the extruder or still being read.',
      request: { params: SlotParamSchema },
      responses: {
        200: jsonContent(SlotFeedCheckResultSchema, 'Checked; the slot afterwards'),
        ...amsSlotErrors,
        409: errorResponses[409],
      },
    }),
    async (c) => c.json(await service().checkFeed(c.req.valid('param')), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/slots/{ams_id}/{tray_id}/reread',
      ...allow(...SLOT_ROLES),
      tags: ['Slots'],
      summary: 'Read the tag of an AMS slot again',
      description:
        'Sends `ams_get_rfid`: the AMS reads the slot’s spool again, as when it is pushed in – about 21 s for a ' +
        'third-party spool, which keeps its values, and about 37 s for an original Bambu spool, whose fill level ' +
        'is estimated again. Answers once a later status report showed the read begin (10 s, then 504) and the ' +
        'slot ready again with its tag fields (60 s, then 504). **The way out for an `unverified` slot:** ' +
        'afterwards the slot is verified, an original Bambu spool the copy knows is assigned by its spool ID, and ' +
        'any other slot keeps its assignment. Only an AMS slot (400 for the external holder). Refused (409) unless ' +
        'the extruder is empty – the AMS reads no tag while a spool, the external one included, is loaded –, ' +
        'during a print or a filament change, while another printer command waits, for an empty slot and for one ' +
        'still being read; 409 too when the spool is pulled out during the read.',
      request: { params: SlotParamSchema },
      responses: {
        200: jsonContent(SlotRereadResultSchema, 'Read; the slot afterwards'),
        ...amsSlotErrors,
        409: errorResponses[409],
      },
    }),
    async (c) => c.json(await service().reread(c.req.valid('param')), 200),
  );

  if (!mock) return app;

  /** The slot right after the mock changed it; the slot assignment follows with its next look at the slots. */
  const viewOf = ({ ams_id: amsId, tray_id: trayId }: { ams_id: number; tray_id: number }) => {
    const slot = service()
      .list()
      .slots.find((s) => s.ams_id === amsId && s.tray_id === trayId);
    if (!slot) throw unavailable((m) => m.slots.printerUnknown);
    return slot;
  };

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/slots/mock/{ams_id}/{tray_id}/insert',
      ...allow('admin'),
      tags: ['Slots'],
      summary: 'Simulated AMS: push a spool into a slot',
      description:
        'Only with mock hardware. Pushes a spool into an empty slot of the simulated AMS, which then shows what ' +
        'the real one shows: a read for a few seconds (`state` 5, the values gone), then the slot ready – an ' +
        'original Bambu spool with its spool ID and tag UID, a third-party spool with the slot’s old values. ' +
        'While the simulated printer prints or has filament loaded the AMS reads no tag, and the slot is back at ' +
        'once with the values of before. After a scan at the mock reader (`POST /api/nfc/mock/tag`) this is the ' +
        'insertion the load window waits for (`GET /api/spool-load`). 409 for a slot that holds a spool.',
      request: { params: SlotParamSchema, body: jsonBody(SlotMockInsertSchema) },
      responses: {
        200: jsonContent(SlotSchema, 'The slot right afterwards'),
        400: errorResponses[400],
        404: { description: 'The simulated AMS has no such slot (`not_found`)', content: errorContent },
        409: errorResponses[409],
        503: errorResponses[503],
      },
    }),
    (c) => {
      const slot = c.req.valid('param');
      const body = c.req.valid('json');
      service();
      mock.insert(
        { amsId: slot.ams_id, trayId: slot.tray_id },
        {
          bambu: body.bambu,
          trayUuid: body.tray_uuid,
          tagUid: body.tag_uid,
          material: body.material,
          colorHex:
            body.color_hex === undefined ? undefined : `#${body.color_hex.replace(/^#/, '').toUpperCase()}`,
          filamentId: body.filament_id,
          remainPercent: body.remain_percent,
        },
      );
      return c.json(viewOf(slot), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/slots/mock/{ams_id}/{tray_id}/remove',
      ...allow('admin'),
      tags: ['Slots'],
      summary: 'Simulated AMS: take the spool out of a slot',
      description:
        'Only with mock hardware. The slot of the simulated AMS reports empty from then on, and the bridge forgets ' +
        'its spool with its next look at the slots. An empty slot stays empty. 409 for the slot the simulated ' +
        'printer feeds from.',
      request: { params: SlotParamSchema },
      responses: {
        200: jsonContent(SlotSchema, 'The slot right afterwards'),
        400: errorResponses[400],
        404: { description: 'The simulated AMS has no such slot (`not_found`)', content: errorContent },
        409: errorResponses[409],
        503: errorResponses[503],
      },
    }),
    (c) => {
      const slot = c.req.valid('param');
      service();
      mock.remove({ amsId: slot.ams_id, trayId: slot.tray_id });
      return c.json(viewOf(slot), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/ams/mock/{ams_id}/drying/start',
      ...allow('admin'),
      tags: ['Slots'],
      summary: 'Simulated AMS: start a fake drying run',
      description:
        'Only with mock hardware. The unit of the simulated AMS reports a drying run as the real one does ' +
        '(`drying` on the unit of `GET /api/printer`: the setting, the minutes counting down, its own humidity level ' +
        'low), until it ends or is stopped. No command to a printer. A run in progress is replaced.',
      request: { params: AmsMockParamSchema, body: jsonBody(AmsMockDryingSchema) },
      responses: {
        200: jsonContent(AmsMockDryingResultSchema, 'The unit now dries'),
        400: errorResponses[400],
        404: { description: 'The simulated AMS has no such unit (`not_found`)', content: errorContent },
      },
    }),
    (c) => {
      const { ams_id: amsId } = c.req.valid('param');
      mock.drying.start(amsId, c.req.valid('json'));
      return c.json({ ams_id: amsId, drying: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/ams/mock/{ams_id}/drying/stop',
      ...allow('admin'),
      tags: ['Slots'],
      summary: 'Simulated AMS: stop the fake drying run',
      description: 'Only with mock hardware. A unit that does not dry stays as it is.',
      request: { params: AmsMockParamSchema },
      responses: {
        200: jsonContent(AmsMockDryingResultSchema, 'The unit does not dry'),
        400: errorResponses[400],
      },
    }),
    (c) => {
      const { ams_id: amsId } = c.req.valid('param');
      mock.drying.stop(amsId);
      return c.json({ ams_id: amsId, drying: false }, 200);
    },
  );

  return app;
}
