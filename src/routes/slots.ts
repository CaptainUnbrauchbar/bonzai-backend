// The spools in the AMS slots and the external holder (AP-33): which spool sits where, putting a spool into a slot
// (the bridge writes the slot and selects its K profile) and forgetting one. For the touch panel and the app
// (admin); not for the slicer. The live WebSocket sends the list again whenever an assignment changes (`slots`).

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { unavailable } from '../lib/errors.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import type { SlotService } from '../services/slots/service.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';
import {
  SlotAssignBodySchema,
  SlotAssignResultSchema,
  SlotListSchema,
  SlotParamSchema,
  SlotSchema,
} from '../shared/slots.ts';

/** The kinds of token that see and change the slots; the live feed sends them the `slots` messages too. */
export const SLOT_ROLES = ['admin', 'panel'] as const;

export type SlotRouteDeps = {
  /** `null`: no slot assignment (tests of other areas). */
  slots: SlotService | null;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

export function slotRoutes({ slots }: SlotRouteDeps) {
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

  return app;
}
