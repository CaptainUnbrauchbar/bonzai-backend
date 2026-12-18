// The extended control of the printer (AP-42): temperatures, the part cooling fan, the air duct mode, one free G-code
// line, loading and unloading an AMS slot. Admin only: the panel never gets G-code, and none of these is in its scope
// yet (whether loading and unloading at the printer should be is an open decision). No axis moves and no homing yet
// (to-do `extended-control-moves-after-recording`). The rules and what confirms each command:
// src/services/printer/control-rules.ts and extended-control.ts. Not tried at the printer yet (docs/PRINTER_TESTS.md).

import { createRoute } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { allow } from '../lib/auth.ts';
import { payloadTooLarge } from '../lib/errors.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import { GCODE_ALLOWLIST } from '../services/printer/commands.ts';
import type { ExtendedPrinterControl } from '../services/printer/extended-control.ts';
import {
  AirductControlResultSchema,
  BED_MAX_C,
  CommandSentResultSchema,
  CONTROL_MAX_BODY_BYTES,
  FAN_STEP_PERCENT,
  FanControlResultSchema,
  FilamentChangeResultSchema,
  GCODE_LINE_MAX,
  GcodeLineBodySchema,
  HEAT_HOLD_MS,
  LoadFilamentBodySchema,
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
      'The printer is not connected, sent no report for more than 10 s or none since the connection was made that ' +
      'carried what the rule reads, the connection dropped, the printer refused the command, or the bridge replays a ' +
      'recording (`unavailable`)',
    content: errorContent,
  },
} as const;

const tooLarge = {
  413: {
    description: `The body is larger than ${CONTROL_MAX_BODY_BYTES} bytes (\`payload_too_large\`)`,
    content: errorContent,
  },
} as const;

/** Said of every command that heats or feeds. */
const QUIET_NOTE =
  'Refused (409) while a print is active, the state is unknown, a filament change runs, another printer command ' +
  'waits, or a job of the queue is being started or printed.';

export function printerControlRoutes({ control }: PrinterControlRouteDeps) {
  const app = createRouter();
  const admin = allow('admin');
  // Their JSON is a few dozen bytes: nothing larger is read.
  const limit = bodyLimit({
    maxSize: CONTROL_MAX_BODY_BYTES,
    onError: () => {
      throw payloadTooLarge((m) => m.errors.bodyTooLarge);
    },
  });
  const minutes = HEAT_HOLD_MS / 60_000;

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/temperature',
      ...admin,
      middleware: [admin.middleware, limit] as const,
      tags: ['Printer'],
      summary: 'Set the nozzle or bed target temperature',
      description:
        `Sends \`M104\` (nozzle, 0–${NOZZLE_MAX_C} °C) or \`M140\` (bed, 0–${BED_MAX_C} °C) as a G-code line. ` +
        '**0 switches the heater off and always passes outside a print** (refused only during a print or with the ' +
        'state unknown). A target above 0 only over a build plate confirmed clear (409 otherwise: a part on a heated ' +
        `bed deforms), and as the other commands: ${QUIET_NOTE} Answers once a later status report shows the target ` +
        '– or another one the printer set instead (`reported_target`, then that one holds); after 10 s 504, whose ' +
        'message says that the command went out and which target the printer reports. **The bridge sets the heater ' +
        `back to 0 after ${minutes} minutes** (\`off_at\`), unless a print runs then or the printer reports another ` +
        'target; anything else that keeps it from switching off makes it try again every minute. The limit survives ' +
        'a restart of the bridge (a file in its data folder), and a graceful stop switches the held heaters off. ' +
        'The G-code line cannot heat. Not tried at the printer yet.',
      request: { body: jsonBody(SetTemperatureBodySchema) },
      responses: {
        200: jsonContent(TemperatureControlResultSchema, 'The printer reported the target'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...tooLarge,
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
      ...admin,
      middleware: [admin.middleware, limit] as const,
      tags: ['Printer'],
      summary: 'Set the speed of the part cooling fan',
      description:
        `Sends \`M106 P1\` as a G-code line, in steps of ${FAN_STEP_PERCENT} % as the printer's screen sets the ` +
        'fan. Answers once a later status report shows the fan at exactly that speed – the printer’s target for ' +
        'the fan or its measured speed (15 s, then 504). Also during a print: its G-code sets the fan again with its ' +
        'next fan command. No other fan: the P2S reports no auxiliary fan, and which index drives its chamber fan ' +
        'is not known yet. Refused (409) while the state is unknown. Not tried at the printer yet.',
      request: { body: jsonBody(SetFanBodySchema) },
      responses: {
        200: jsonContent(FanControlResultSchema, 'The printer reported the fan at that speed'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...tooLarge,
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
      ...admin,
      middleware: [admin.middleware, limit] as const,
      tags: ['Printer'],
      summary: 'Switch the air duct mode',
      description:
        'Sends `set_airduct` with mode id 0 (`cooling`) or 1 (`heating`). **The names are ha-bambulab’s and not ' +
        'confirmed on the P2S**: its reports show only mode 1, and the snapshot sends the mode as `unknown` with its ' +
        'code until someone compared them with the screen. Answers once a later status report shows the mode id ' +
        '(10 s, then 504). Refused (409) while the printer reports no air duct or does not list the mode, and as ' +
        `the other commands (a print's G-code chooses the mode itself): ${QUIET_NOTE} Not tried at the printer yet.`,
      request: { body: jsonBody(SetAirductBodySchema) },
      responses: {
        200: jsonContent(AirductControlResultSchema, 'The printer reported the new mode'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...tooLarge,
        ...unavailableResponse,
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.setAirduct(c.req.valid('json').mode), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/gcode',
      ...admin,
      middleware: [admin.middleware, limit] as const,
      tags: ['Printer'],
      summary: 'Send one G-code line (admin only)',
      description:
        `Sends one G-code line: 1 to ${GCODE_LINE_MAX} printable ASCII characters, no line break (400 ` +
        'otherwise), only with `confirm: true` – the person was asked first. **Only commands of an allowlist, which ' +
        'can neither move nor heat nor set a factor the next print inherits, with bounded values:** ' +
        `${Object.keys(GCODE_ALLOWLIST).join(', ')} (\`M106 P1 S0–255\`, \`M107 P1\`, \`M73 P0–100 R0–9999\`, axis ` +
        'letters without a value). It goes out in its checked form: capitals, one blank between the words, the ' +
        'comment after `;` dropped. Everything else is refused with 400 naming the rule: every G-code (moves, ' +
        'homing, probing), every heater code (use `POST /api/printer/temperature`), the speed and flow factors, ' +
        'settings, files, firmware, Bambu macros, a value out of its range, a line that is only a comment. The ' +
        'strict rules hold around it as well: only over a build plate confirmed ' +
        'clear, never during a print. No status report shows what a line did: the bridge ' +
        'publishes it, waits up to 3 s for the printer’s answer and answers **202 with `status: "sent"`** – sent, ' +
        'not done; `printer_reply` says whether the printer answered success, a `FAIL` answer is refused (409 for ' +
        `\`ERROR STATE\`, otherwise 503). ${QUIET_NOTE} Only the admin token may send G-code.`,
      request: { body: jsonBody(GcodeLineBodySchema) },
      responses: {
        202: jsonContent(CommandSentResultSchema, 'Sent, not confirmed'),
        400: errorResponses[400],
        409: errorResponses[409],
        ...tooLarge,
        ...unavailableResponse,
      },
    }),
    async (c) => {
      const { line, confirm } = c.req.valid('json');
      return c.json(await control.sendGcodeLine(line, confirm), 202);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/load',
      ...admin,
      middleware: [admin.middleware, limit] as const,
      tags: ['Printer'],
      summary: 'Load an AMS slot',
      description:
        'Sends `ams_change_filament` for the slot, at the middle of its nozzle range, into an empty extruder. ' +
        'Answers **202 `started`** once a later status report shows the filament change to this slot running (15 ' +
        's, then 504): begun, not done. The change takes about 2–3 minutes; the slot’s `in_use` in ' +
        '`GET /api/printer` shows when it is loaded. Meanwhile other printer commands that heat or feed and the ' +
        'queue wait. Only an AMS slot (400 for the external holder: it is loaded by hand); 404 for a slot the ' +
        'printer does not report. Refused (409) while filament is loaded (unload first) or its state is unknown, ' +
        'while the AMS reads or moves a slot, for an empty slot, one still being read and one without nozzle ' +
        `temperatures. ${QUIET_NOTE} Not tried at the printer yet.`,
      request: { body: jsonBody(LoadFilamentBodySchema) },
      responses: {
        202: jsonContent(FilamentChangeResultSchema, 'The filament change to the slot has begun'),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
        ...tooLarge,
        ...unavailableResponse,
        504: errorResponses[504],
      },
    }),
    async (c) => {
      const { ams_id, tray_id } = c.req.valid('json');
      return c.json(await control.loadFilament({ amsId: ams_id, trayId: tray_id }), 202);
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/unload',
      ...admin,
      middleware: [admin.middleware, limit] as const,
      tags: ['Printer'],
      summary: 'Unload the loaded AMS slot',
      description:
        'Sends `ams_change_filament` with target 255 for the AMS slot that is loaded, at the middle of its ' +
        'nozzle range. Answers **202 `started`** once a later status report shows the change away from that slot ' +
        'running (15 s, then 504): begun, not done. It takes about a minute; `in_use` in `GET /api/printer` shows ' +
        'when the extruder is empty. Refused (409) when nothing is loaded or that is not known, while the AMS ' +
        'reads or moves a slot, and for the external spool (pulled out by hand at the printer). ' +
        `${QUIET_NOTE} Not tried at the printer yet.`,
      responses: {
        202: jsonContent(FilamentChangeResultSchema, 'The filament change from the slot has begun'),
        409: errorResponses[409],
        ...tooLarge,
        ...unavailableResponse,
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.unloadFilament(), 202),
  );

  return app;
}
