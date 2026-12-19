// The printer's camera through the bridge (step 1.12): whether there is one, a ticket, and the WebSocket that
// relays go2rtc's protocol for one of two configured streams, chosen by a fixed name (`?quality=1080p|720p`,
// src/services/camera/relay.ts). go2rtc's API itself is never published.

import { upgradeWebSocket } from '@hono/node-server';
import { createRoute, z } from '@hono/zod-openapi';
import type { WebSocket } from 'ws';
import { allow, isWebSocketHandshake } from '../lib/auth.ts';
import { unavailable, upgradeRequired } from '../lib/errors.ts';
import type { Logger } from '../lib/log.ts';
import { createRouter, jsonContent } from '../lib/openapi.ts';
import type { TicketStore } from '../lib/tickets.ts';
import { isoNow } from '../lib/time.ts';
import { messageBytes } from '../lib/websocket.ts';
import { CAMERA_CLOSE, type CameraRelay, type CameraSession } from '../services/camera/relay.ts';
import {
  CAMERA_LIVE_PATH,
  CameraMessageSchema,
  CameraQualitySchema,
  CameraStatusSchema,
  DEFAULT_CAMERA_QUALITY,
} from '../shared/camera.ts';
import { LiveTicketSchema } from '../shared/live.ts';
import { ErrorResponseSchema } from '../shared/schemas.ts';

export type CameraRouteDeps = {
  /** `null`: the bridge offers no camera. */
  camera: CameraRelay | null;
  tickets: TicketStore;
  log: Logger;
};

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };

// The touch panel shows the camera, and so does the page in OrcaSlicer's Device tab (`/device`), which carries the
// slicer's key.
const WATCHERS = ['admin', 'panel', 'slicer'] as const;

export function cameraRoutes({ camera, tickets, log }: CameraRouteDeps) {
  const app = createRouter();

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/camera',
      ...allow(...WATCHERS),
      tags: ['Camera'],
      summary: 'Whether there is a camera',
      description:
        "Whether the bridge offers the printer's camera over `GET /api/camera/live`. Set up on the server; " +
        'it does not change while the bridge runs.',
      responses: { 200: jsonContent(CameraStatusSchema, 'Whether there is a camera') },
    }),
    (c) => c.json({ available: camera !== null }, 200),
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: `${CAMERA_LIVE_PATH}/ticket`,
      ...allow(...WATCHERS),
      tags: ['Camera'],
      summary: 'Ticket for the camera WebSocket',
      description:
        'As for the live API: a browser fetches a ticket here with its token and opens ' +
        '`GET /api/camera/live?ticket=…` with it. A ticket opens one connection, within 30 s, on this path ' +
        'only, for the kind of token that fetched it; it is void after a restart of the bridge. Fetch a new one ' +
        'for every connection, also for every reconnect.',
      responses: {
        200: jsonContent(LiveTicketSchema, 'The ticket'),
        503: { description: 'The bridge has no camera (`unavailable`)', content: errorContent },
      },
    }),
    (c) => {
      if (!camera) throw unavailable((m) => m.errors.cameraOff);
      const { ticket, expiresAt } = tickets.issue(c.get('role'), CAMERA_LIVE_PATH);
      const seconds = Math.max(1, Math.round((expiresAt - Date.now()) / 1000));
      return c.json({ ticket, expires_at: isoNow(new Date(expiresAt)), expires_in_seconds: seconds }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: CAMERA_LIVE_PATH,
      ...allow(...WATCHERS),
      tags: ['Camera'],
      summary: 'The camera (WebSocket, go2rtc protocol)',
      description:
        "A WebSocket (`wss://…/api/camera/live`) that speaks go2rtc's own protocol for the printer's camera, " +
        "so go2rtc's player `video-rtc.js` can point at it; the bridge relays it to go2rtc for the stream of the " +
        "chosen `quality`: `1080p` (the default) the camera's own, `720p` a smaller picture for phones that the " +
        "server re-encodes on its graphics while someone watches – the bridge maps the name to go2rtc's stream, " +
        'a viewer never names a stream. Opened from a browser with `?ticket=…` from ' +
        '`POST /api/camera/live/ticket`; a client ' +
        'that can send headers may use a header token instead (`Authorization: Bearer` or `X-API-Key`). The ' +
        'page must be one of the origins the ' +
        'bridge accepts. Messages are JSON texts `{"type","value"}` (`CameraMessage`) and, from the bridge, ' +
        'binary MSE video. The viewer sends `webrtc/offer` (its SDP), `webrtc/candidate` and `mse` (the codecs ' +
        'it can play), each with a string value; the bridge answers with `webrtc/answer`, `webrtc/candidate`, ' +
        '`mse` (the MIME type, then binary fMP4 segments) and `error`. Any other type gets ' +
        '`{"type":"error","value":"<type>: not available through the bridge"}` (go2rtc\'s `webrtc` with ICE ' +
        'servers, `mp4`, `hls`, `mjpeg`). With WebRTC the video flows directly from go2rtc (port 8555) and the ' +
        'WebSocket may close once it plays. Limits: 64 KiB per message from the viewer (1009), 4 viewers at ' +
        'once, a viewer more than 2 MiB behind is cut off; the bridge pings every 30 s. Close codes: 1001 the ' +
        'bridge stops, 1003 a binary message from the viewer, 1007 a text that is not such a message, 1008 too ' +
        'many messages before the camera answered, 1013 too many viewers, 1014 the camera is not reachable or ' +
        "closed its side (the reason says which; also when the 720p stream cannot be encoded, after go2rtc's " +
        '`error`). A refused handshake (400 for an unknown `quality`, 401, 403, 503 without a camera or when ' +
        'full) carries no body; a browser sees a close with 1006. Reconnect with a new ticket and a growing ' +
        'delay.',
      request: {
        query: z.object({
          ticket: z.string().optional().meta({ description: 'From `POST /api/camera/live/ticket`, once' }),
          quality: CameraQualitySchema.default(DEFAULT_CAMERA_QUALITY),
        }),
      },
      responses: {
        // OpenAPI has no words for the messages of a WebSocket. They stand here, where a reader looks for them.
        101: {
          description:
            'Switching to the WebSocket. Not a body: the schema is that of the JSON texts both sides send ' +
            'afterwards',
          content: { 'application/json': { schema: CameraMessageSchema } },
        },
        426: { description: 'Not a WebSocket handshake (`upgrade_required`)', content: errorContent },
        503: {
          description: 'The bridge has no camera, or too many viewers (`unavailable`)',
          content: errorContent,
        },
      },
    }),
    async (c) => {
      if (!isWebSocketHandshake(c)) throw upgradeRequired((m) => m.errors.upgradeRequired);
      if (!camera) throw unavailable((m) => m.errors.cameraOff);
      if (!camera.accepting()) throw unavailable((m) => m.errors.cameraUnavailable);
      // One of the fixed names, checked by the schema; the relay's adapter maps it to a configured stream.
      const { quality } = c.req.valid('query');

      let session: CameraSession | null = null;
      const upgrade = upgradeWebSocket(
        c,
        {
          onOpen: (_event, ws) => {
            // `ws` of the package `ws`: @hono/node-server hands it in as `raw`.
            const socket = ws.raw as WebSocket;
            session = camera.open(
              {
                sendText: (text) => socket.send(text),
                sendBinary: (data) => socket.send(data, { binary: true }),
                ping: () => socket.ping(),
                close: (code, reason) => socket.close(code, reason),
                terminate: () => socket.terminate(),
                buffered: () => socket.bufferedAmount,
              },
              { quality },
            );
            // Full since the check above (another handshake was faster), or stopping.
            if (!session) return socket.close(CAMERA_CLOSE.tryAgainLater, 'Too many viewers');
            socket.on('message', (data, isBinary) => session?.message(messageBytes(data), isBinary));
            socket.on('pong', () => session?.pong());
          },
          onClose: () => session?.closed(),
        },
        { onError: (err) => log.error('Error in a camera connection', { err }) },
      );
      // The answer is the upgrade itself; see the live route.
      return upgrade as Promise<never>;
    },
  );

  return app;
}
