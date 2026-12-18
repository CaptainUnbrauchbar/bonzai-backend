// The printer as the app and the touch panel see it: one snapshot, read on demand, and the same snapshot live over a
// WebSocket whenever it changes (step 1.10). A browser fetches a ticket for the WebSocket first (B5).

import { upgradeWebSocket } from '@hono/node-server';
import { createRoute, z } from '@hono/zod-openapi';
import type { WebSocket } from 'ws';
import { allow, isWebSocketHandshake } from '../lib/auth.ts';
import { unavailable, upgradeRequired } from '../lib/errors.ts';
import { requestLanguage } from '../lib/language.ts';
import type { Logger } from '../lib/log.ts';
import { createRouter, errorResponses, jsonBody, jsonContent } from '../lib/openapi.ts';
import type { TicketStore } from '../lib/tickets.ts';
import { CLOSE_TOO_BIG, LIVE_MAX_MESSAGE, messageBytes } from '../lib/websocket.ts';
import { isoNow } from '../lib/time.ts';
import type { PrinterControlService } from '../services/printer/control.ts';
import { LIVE_CLOSE, type LiveSession, type PrinterLive } from '../services/printer/live.ts';
import type { PrinterService } from '../services/printer/snapshot.ts';
import {
  LightControlResultSchema,
  PrinterControlResultSchema,
  SetLightBodySchema,
  SetSpeedBodySchema,
  SpeedControlResultSchema,
} from '../shared/control.ts';
import type { Language } from '../shared/i18n/core.ts';
import { LiveTicketSchema, PRINTER_LIVE_PATH, PrinterLiveMessageSchema } from '../shared/live.ts';
import { PrinterSnapshotSchema } from '../shared/printer.ts';
import type { Role } from '../shared/roles.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';
import { QUEUE_ROLES } from './jobs.ts';
import { NFC_ROLES } from './nfc.ts';
import { PLUG_ROLES } from './plug.ts';
import { SLOT_ROLES } from './slots.ts';
import { SPOOL_LOAD_ROLES } from './spool-load.ts';

export type PrinterRouteDeps = {
  printer: PrinterService;
  live: PrinterLive;
  control: PrinterControlService;
  tickets: TicketStore;
  log: Logger;
  /** The stop as the queue runner sends it (a job of the queue then ends CANCELLED); `control.stop` unless given. */
  stop?: () => ReturnType<PrinterControlService['stop']>;
  /** The language of the snapshot's texts for a request without `Accept-Language`. */
  defaultLanguage?: Language;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

// The app, the touch panel, and the page in OrcaSlicer's Device tab (`/device`), which carries the slicer's key.
const READERS = ['admin', 'panel', 'slicer'] as const;
/** Who gets the NFC messages on the live WebSocket: the kinds `GET /api/nfc` is open to. */
const NFC_READERS: readonly Role[] = NFC_ROLES;
/** Who gets the `slots` messages on the live WebSocket: the kinds `GET /api/slots` is open to. */
const SLOT_READERS: readonly Role[] = SLOT_ROLES;
/** Who gets the `spool_load` messages on the live WebSocket: the kinds `GET /api/spool-load` is open to. */
const SPOOL_LOAD_READERS: readonly Role[] = SPOOL_LOAD_ROLES;
/** Who gets the `queue` messages on the live WebSocket: the kinds `GET /api/queue` is open to. */
const QUEUE_READERS: readonly Role[] = QUEUE_ROLES;
/** Who gets the `plug` messages on the live WebSocket: the kinds `GET /api/plug` is open to. */
const PLUG_READERS: readonly Role[] = PLUG_ROLES;

export function printerRoutes({
  printer,
  live,
  control,
  tickets,
  log,
  stop = () => control.stop(),
  defaultLanguage = 'en',
}: PrinterRouteDeps) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/printer',
      ...allow(...READERS),
      tags: ['Printer'],
      summary: 'Printer snapshot',
      description:
        'The state of the printer as the bridge knows it right now: connection, state, current print, ' +
        'temperatures, AMS, external spool, plate, firmware. A value the bridge does not know is `null`. ' +
        '`source` says whether a real printer or a simulation stands behind it; `schema_version` changes with ' +
        'every change an existing reader could misread; new fields may appear without it. The texts of the ' +
        'active HMS entries and of `print_error` are in the language of `Accept-Language` (English or German), ' +
        'otherwise in the default language of the instance; a code without a known text has `null` and is shown ' +
        'as the code. `GET /api/printer/live` sends the same snapshot whenever it changes.',
      responses: { 200: jsonContent(PrinterSnapshotSchema, 'The snapshot') },
    }),
    (c) => c.json(printer.snapshot(requestLanguage(c, defaultLanguage)), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: `${PRINTER_LIVE_PATH}/ticket`,
      ...allow(...READERS),
      tags: ['Printer'],
      summary: 'Ticket for the live WebSocket',
      description:
        'A browser cannot send a header token when it opens a WebSocket, so it fetches a ticket here with its ' +
        'token and opens `GET /api/printer/live?ticket=…` with it. A ticket opens one connection, within 30 s, ' +
        'for the kind of token that fetched it; it is void after a restart of the bridge. Fetch a new one for ' +
        'every connection, also for every reconnect. The ticket keeps the language of this request ' +
        '(`Accept-Language`): the snapshots on the WebSocket carry their texts in it.',
      responses: { 200: jsonContent(LiveTicketSchema, 'The ticket') },
    }),
    (c) => {
      // The ticket keeps the page's language for the texts of the snapshots on the WebSocket.
      const language = requestLanguage(c, defaultLanguage);
      const { ticket, expiresAt } = tickets.issue(c.get('role'), PRINTER_LIVE_PATH, language);
      const seconds = Math.max(1, Math.round((expiresAt - Date.now()) / 1000));
      return c.json({ ticket, expires_at: isoNow(new Date(expiresAt)), expires_in_seconds: seconds }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: PRINTER_LIVE_PATH,
      ...allow(...READERS),
      tags: ['Printer'],
      summary: 'Printer snapshot, live (WebSocket)',
      description:
        'A WebSocket (`wss://…/api/printer/live`). Opened from a browser with `?ticket=…` from ' +
        '`POST /api/printer/live/ticket`; a client that can send headers may use a header token instead ' +
        '(`Authorization: Bearer` or `X-API-Key`). The page must be one of the origins the bridge accepts, as for ' +
        'every request. Every message is a JSON text, one of `PrinterLiveMessage`: first `{"type":"snapshot","snapshot":{…}}` with the ' +
        'current snapshot (the contract of `GET /api/printer`, its texts in the language of the ticket request, ' +
        "with a header token in that of the handshake's `Accept-Language`), then the same whenever the snapshot changed, at " +
        'most one per second; `{"type":"heartbeat","sent_at":…}` after 30 s without another message; for the admin and ' +
        'the panel `{"type":"nfc","event":…,"state":{…}}` with the NFC state right after the first snapshot and ' +
        'then at every NFC event (`GET /api/nfc`); for the admin and the panel `{"type":"slots","event":…,"slots":[…]}` ' +
        'with the spools in the slots right after that and then at every change of an assignment (`GET /api/slots`); ' +
        'for the admin and the panel `{"type":"spool_load","event":…,"state":{…}}` with the load window after an NFC ' +
        'scan right after that and then at every event of it (`GET /api/spool-load`). ' +
        'for the admin and the panel `{"type":"queue","revision":…,"summary":{…}}` with the queue\'s revision right ' +
        'after that and then whenever `GET /api/queue` would answer something else, at most one per second (fetch ' +
        'it when `revision` differs from the one you have); on a bridge with a smart plug, for the admin and the ' +
        'panel `{"type":"plug","plug":{…}}` with the plug right after that and then whenever `GET /api/plug` would ' +
        'answer something else, at most one per second. ' +
        'Ignore a ' +
        '`type` you do not know. The bridge pings every 30 s and drops a client that does not answer; it expects ' +
        'no messages and closes the connection for one over 4 KiB (1009). Close codes: 1001 the bridge stops, ' +
        '1013 too many connections. A refused handshake (401 without or with a void ticket, 403 for the origin ' +
        'or the kind of token, 503 when full) carries no body; a browser sees a close with 1006. Reconnect with ' +
        'a new ticket and a growing delay.',
      request: {
        query: z.object({
          ticket: z.string().optional().meta({ description: 'From `POST /api/printer/live/ticket`, once' }),
        }),
      },
      responses: {
        // OpenAPI has no words for the messages of a WebSocket. They stand here, where a reader looks for them.
        101: {
          description:
            'Switching to the WebSocket. Not a body: the schema is that of every message the WebSocket sends ' +
            'afterwards, each a JSON text',
          content: { 'application/json': { schema: PrinterLiveMessageSchema } },
        },
        426: { description: 'Not a WebSocket handshake (`upgrade_required`)', content: errorContent },
        503: { description: 'Too many live connections (`unavailable`)', content: errorContent },
      },
    }),
    async (c) => {
      if (!isWebSocketHandshake(c)) throw upgradeRequired((m) => m.errors.upgradeRequired);
      if (!live.accepting()) throw unavailable((m) => m.errors.liveUnavailable);
      // The NFC messages go to the kinds the NFC routes are open to, not to the slicer's page.
      const nfc = NFC_READERS.includes(c.get('role'));
      const slots = SLOT_READERS.includes(c.get('role'));
      const spoolLoad = SPOOL_LOAD_READERS.includes(c.get('role'));
      const queue = QUEUE_READERS.includes(c.get('role'));
      const plug = PLUG_READERS.includes(c.get('role'));
      // A browser's handshake carries the browser's languages, not the page's: the ticket's language first.
      const language = c.get('ticketLanguage') ?? requestLanguage(c, defaultLanguage);

      let session: LiveSession | null = null;
      const upgrade = upgradeWebSocket(
        c,
        {
          onOpen: (_event, ws) => {
            // `ws` of the package `ws`: @hono/node-server hands it in as `raw`.
            const socket = ws.raw as WebSocket;
            session = live.open(
              {
                send: (text) => socket.send(text),
                ping: () => socket.ping(),
                close: (code, reason) => socket.close(code, reason),
                terminate: () => socket.terminate(),
                buffered: () => socket.bufferedAmount,
              },
              { nfc, slots, spoolLoad, queue, plug, language },
            );
            // Full since the check above (another handshake was faster), or stopping.
            if (!session) return socket.close(LIVE_CLOSE.tryAgainLater, 'Too many connections');
            socket.on('pong', () => session?.pong());
            // The feed expects no messages; the WebSocket server takes up to 64 KiB for the camera's sake.
            socket.on('message', (data) => {
              if (messageBytes(data).length > LIVE_MAX_MESSAGE)
                socket.close(CLOSE_TOO_BIG, 'Message too big');
            });
          },
          onClose: () => session?.closed(),
        },
        { onError: (err) => log.error('Error in a live connection', { err }) },
      );
      // The answer is the upgrade itself; the "content" of 101 above documents the messages, not a body, so the
      // typed answer the route declares does not fit it.
      return upgrade as Promise<never>;
    },
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/pause',
      ...allow('admin', 'panel'),
      tags: ['Printer'],
      summary: 'Pause the running print',
      description:
        'Sends `pause` to the printer and waits until a status report confirms `paused`. Fails with `timeout` ' +
        '(504) if the printer does not confirm in time.',
      responses: {
        200: jsonContent(PrinterControlResultSchema, 'The printer reported `paused`'),
        409: errorResponses[409],
        503: errorResponses[503],
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.pause(), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/resume',
      ...allow('admin', 'panel'),
      tags: ['Printer'],
      summary: 'Resume the paused print',
      description:
        'Sends `resume` to the printer and waits until a status report confirms `printing` (or `preparing`). ' +
        'On a build-plate warning pause, `resume` re-runs plate detection. ' +
        'Fails with `timeout` (504) if the printer does not confirm in time.',
      responses: {
        200: jsonContent(PrinterControlResultSchema, 'The printer reported the resumed print'),
        409: errorResponses[409],
        503: errorResponses[503],
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.resume(), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/ignore',
      ...allow('admin', 'panel'),
      tags: ['Printer'],
      summary: 'Ignore a printer warning pause and continue printing',
      description:
        'Sends `ignore` to skip a recoverable warning pause such as build-plate mismatch (`0500-8051`) or an ' +
        'unrecognised plate marker (`0500-8062`, e.g. Cool Plate SuperTack) and waits until a status report ' +
        'confirms `printing` (or `preparing`) with `print_error` cleared.',
      responses: {
        200: jsonContent(PrinterControlResultSchema, 'The printer ignored the warning and continued'),
        409: errorResponses[409],
        503: errorResponses[503],
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.ignore(), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/stop',
      ...allow('admin', 'panel'),
      tags: ['Printer'],
      summary: 'Stop the active print',
      description:
        'Sends `stop` to cancel an active print and waits until a status report confirms `failed` or `idle`. ' +
        'A job of the queue that it stops ends as `CANCELLED`. ' +
        'Fails with `timeout` (504) if the printer does not confirm in time.',
      responses: {
        200: jsonContent(PrinterControlResultSchema, 'The printer confirmed the stop'),
        409: errorResponses[409],
        503: errorResponses[503],
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await stop(), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/speed',
      ...allow('admin'),
      tags: ['Printer'],
      summary: 'Set the print speed level',
      description:
        'Changes the speed level of the active print (`silent`, `standard`, `sport` or `ludicrous`) and waits ' +
        'until a status report confirms the new level.',
      request: { body: jsonBody(SetSpeedBodySchema) },
      responses: {
        200: jsonContent(SpeedControlResultSchema, 'The printer reported the new speed level'),
        400: errorResponses[400],
        409: errorResponses[409],
        503: errorResponses[503],
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.setSpeed(c.req.valid('json').level), 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/printer/light',
      ...allow('admin', 'panel'),
      tags: ['Printer'],
      summary: 'Switch the chamber light',
      description:
        'Turns the printer chamber light on or off (`ledctrl`) and waits until a status report confirms the new ' +
        'state.',
      request: { body: jsonBody(SetLightBodySchema) },
      responses: {
        200: jsonContent(LightControlResultSchema, 'The printer reported the new chamber light state'),
        400: errorResponses[400],
        503: errorResponses[503],
        504: errorResponses[504],
      },
    }),
    async (c) => c.json(await control.setLight(c.req.valid('json').on), 200),
  );

  return app;
}
