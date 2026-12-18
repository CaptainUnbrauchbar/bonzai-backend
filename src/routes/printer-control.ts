// The extended control of the printer (AP-42): temperatures, fans, the airduct mode, moving the axes and homing, one
// free G-code line, loading and unloading an AMS slot. Admin only: the panel never gets G-code, and none of these is
// in its scope yet (whether loading and unloading at the printer should be is an open decision). The rules and what
// confirms each command: src/services/printer/control-rules.ts and extended-control.ts. Not tried at the printer yet
// (docs/PRINTER_TESTS.md).

import { createRoute } from '@hono/zod-openapi';
import { allow } from '../lib/auth.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import type { ExtendedPrinterControl } from '../services/printer/extended-control.ts';
import {
  AirductControlResultSchema,
  BED_MAX_C,
  CommandSentResultSchema,
  FanControlResultSchema,
  FilamentChangeResultSchema,
  GCODE_LINE_MAX,
  GcodeLineBodySchema,
  LoadFilamentBodySchema,
  MOVE_MAX_MM,
  MoveAxisBodySchema,
  NOZZLE_MAX_C,
  SetAirductBodySchema,
  SetFanBodySchema,
  SetTemperatureBodySchema,
  TemperatureControlResultSchema,
} from '../shared/control.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';

export type PrinterControlRouteDeps = { control: ExtendedPrinterControl };

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

const unavailableResponse = {
  503: {
    description:
      'The printer is not connected or sent no report for more than 10 s, the connection dropped, the printer ' +
      'refused the command, or the bridge replays a recording (`unavailable`)',
    content: errorContent,
  },
} as const;

/** Said of every command that waits for nothing but the printer's answer. */
const SENT_NOTE =
  'No status report shows what it did: the bridge publishes it, waits up to 3 s for the printer’s answer and ' +
  'answers **202 with `status: "sent"`** – sent, not done. `printer_reply` says whether the printer answered ' +
  'success. A `FAIL` answer is refused (409 for `ERROR STATE`, otherwise 503).';

/** Said of every command that moves, heats or feeds. */
const QUIET_NOTE =
  'Refused (409) while a print is active, the state is unknown, a filament change runs, another printer command ' +
  'waits, or a job of the queue is being started or printed.';

export function printerControlRoutes({ control }: PrinterControlRouteDeps) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/temperature',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Set the nozzle or bed target temperature',
      description:
        `Sends \`M104\` (nozzle, 0–${NOZZLE_MAX_C} °C) or \`M140\` (bed, 0–${BED_MAX_C} °C) as a G-code line; 0 ` +
        'switches the heater off. Answers once a later status report shows the new target (10 s, then 504); ' +
        `the current temperature follows in \`GET /api/printer\`. ${QUIET_NOTE} Not tried at the printer yet.`,
      request: { body: jsonBody(SetTemperatureBodySchema) },
      responses: {
        200: jsonContent(TemperatureControlResultSchema, 'The printer reported the new target'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...unavailableResponse,
        504: errorResponses[504],
      },
    }),
    async (c) => {
      const { heater, target } = c.req.valid('json');
      return c.json(await control.setTemperature(heater, target), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/fan',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Set the speed of a fan',
      description:
        'Sends `M106 P1` (`part`, the part cooling fan) or `M106 P2` (`aux`, the auxiliary fan of the airduct) ' +
        'as a G-code line. Answers once a later status report shows the fan within one of the printer’s 16 ' +
        'steps of the speed (15 s, then 504: the report follows the fan as it speeds up or slows down). Also ' +
        'during a print – its G-code sets the fans again with its next fan command. Refused (409) while the state ' +
        'is unknown. Not tried at the printer yet.',
      request: { body: jsonBody(SetFanBodySchema) },
      responses: {
        200: jsonContent(FanControlResultSchema, 'The printer reported the fan at that speed'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...unavailableResponse,
        504: errorResponses[504],
      },
    }),
    async (c) => {
      const { fan, percent } = c.req.valid('json');
      return c.json(await control.setFan(fan, percent), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/airduct',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Switch the airduct mode',
      description:
        'Sends `set_airduct`: `cooling` takes cool air in, `heating` keeps the warm air in the chamber. Answers ' +
        'once a later status report shows the new mode (10 s, then 504). Refused (409) while a print is active ' +
        '(its G-code chooses the mode), the state is unknown, the printer reports no airduct or does not offer ' +
        'the mode. Not tried at the printer yet.',
      request: { body: jsonBody(SetAirductBodySchema) },
      responses: {
        200: jsonContent(AirductControlResultSchema, 'The printer reported the new mode'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...unavailableResponse,
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.setAirduct(c.req.valid('json').mode), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/move',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Move one axis by a small step',
      description:
        `Moves X, Y or Z by a relative step of 0.1 to ${MOVE_MAX_MM} mm within the printer’s soft limits (on the ` +
        `P2S a positive Z step lowers the bed). ${SENT_NOTE} Only over a build plate confirmed clear: refused ` +
        `(409) otherwise. ${QUIET_NOTE} Not tried at the printer yet.`,
      request: { body: jsonBody(MoveAxisBodySchema) },
      responses: {
        202: jsonContent(CommandSentResultSchema, 'Sent, not confirmed'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...unavailableResponse,
      },
    }),
    async (c) => {
      const { axis, distance_mm } = c.req.valid('json');
      return c.json(await control.moveAxis(axis, distance_mm), 202);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/home',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Home all axes',
      description:
        `Sends \`G28\`. ${SENT_NOTE} Only over a build plate confirmed clear: refused (409) otherwise. ` +
        `${QUIET_NOTE} Not tried at the printer yet.`,
      responses: {
        202: jsonContent(CommandSentResultSchema, 'Sent, not confirmed'),
        409: errorResponses[409],
        ...unavailableResponse,
      },
    }),
    async (c) => c.json(await control.home(), 202),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/gcode',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Send one G-code line (admin only)',
      description:
        `Sends one G-code line as it is: 1 to ${GCODE_LINE_MAX} printable ASCII characters, no line break ` +
        '(400 otherwise), with `confirm: true` to say that the person was asked first. The bridge does not read ' +
        `the line, so the strictest rules hold: only over a build plate confirmed clear. ${SENT_NOTE} ` +
        `${QUIET_NOTE} Only the admin token may send G-code.`,
      request: { body: jsonBody(GcodeLineBodySchema) },
      responses: {
        202: jsonContent(CommandSentResultSchema, 'Sent, not confirmed'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...unavailableResponse,
      },
    }),
    async (c) => c.json(await control.sendGcodeLine(c.req.valid('json').line), 202),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/load',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Load an AMS slot',
      description:
        'Sends `ams_change_filament` for the slot, at the middle of its nozzle range, into an empty extruder. ' +
        'Answers once a later status report shows the filament change running (15 s, then 504); the change ' +
        'takes about 2–3 minutes, and the slot’s `in_use` in `GET /api/printer` shows when it is loaded. ' +
        'Meanwhile other printer commands that move, heat or feed and the queue wait. Only an AMS slot (400 for ' +
        'the external holder: it is loaded by hand); 404 for a slot the printer does not report. Refused (409) ' +
        'while filament is loaded (unload first) or its state is unknown, for an empty slot, one still being read ' +
        `and one without nozzle temperatures. ${QUIET_NOTE} Not tried at the printer yet.`,
      request: { body: jsonBody(LoadFilamentBodySchema) },
      responses: {
        200: jsonContent(FilamentChangeResultSchema, 'The printer reported the filament change running'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
        ...unavailableResponse,
        504: errorResponses[504],
      },
    }),
    async (c) => {
      const { ams_id, tray_id } = c.req.valid('json');
      return c.json(await control.loadFilament({ amsId: ams_id, trayId: tray_id }), 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/unload',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Unload the loaded AMS slot',
      description:
        'Sends `ams_change_filament` with target 255 for the AMS slot that is loaded, at the middle of its ' +
        'nozzle range. Answers once a later status report shows the filament change running (15 s, then 504); ' +
        'the change takes about a minute, and `in_use` in `GET /api/printer` shows when the extruder is empty. ' +
        'Refused (409) when nothing is loaded or that is not known, and for the external spool (pulled out by ' +
        `hand at the printer). ${QUIET_NOTE} Not tried at the printer yet.`,
      responses: {
        200: jsonContent(FilamentChangeResultSchema, 'The printer reported the filament change running'),
        409: errorResponses[409],
        ...unavailableResponse,
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.unloadFilament(), 200),
  );

  return app;
}
