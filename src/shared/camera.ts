// The camera through the bridge (step 1.12): whether there is one, and the path of the WebSocket that relays
// go2rtc's protocol for it. Pure zod, no Hono; the single source for the types and the OpenAPI document. The
// ticket for the WebSocket has the schema of the live API's (`LiveTicketSchema` in ./live.ts).
import { z } from 'zod';

/** The path of the WebSocket. A ticket is valid for this path only. */
export const CAMERA_LIVE_PATH = '/api/camera/live';

/**
 * The two pictures a viewer may choose by name (owner, 2026-12-18): the camera's own 1080p stream for the desktop
 * layout and OrcaSlicer's Device tab, and a 720p stream that go2rtc re-encodes on the server's graphics for the
 * phone layout. The bridge maps each name to a go2rtc stream of its configuration; a viewer never names a stream.
 */
export const CAMERA_QUALITIES = ['1080p', '720p'] as const;
export type CameraQuality = (typeof CAMERA_QUALITIES)[number];
/** Without `quality` a viewer gets the camera's own stream, as before the choice existed. */
export const DEFAULT_CAMERA_QUALITY: CameraQuality = '1080p';

export const CameraQualitySchema = z.enum(CAMERA_QUALITIES).meta({
  id: 'CameraQuality',
  description:
    "`1080p`: the camera's own stream (H.264, 1920 × 1080, 30 frames a second, about 1.8 to 2.0 Mbit/s), passed " +
    "through. `720p`: 1280 × 720, 30 frames a second, about 1.1 Mbit/s, re-encoded on the server's graphics while " +
    'someone watches it; it takes a moment longer to start',
});

export const CameraStatusSchema = z
  .object({
    available: z.boolean().meta({
      description:
        'Whether the bridge offers a camera: `GET /api/camera/live` relays it. Says what is set up, not ' +
        'whether the picture comes through right now – a camera that cannot be reached closes the WebSocket ' +
        'with 1014.',
    }),
  })
  .meta({ id: 'CameraStatus' });
export type CameraStatus = z.infer<typeof CameraStatusSchema>;

export const CameraMessageSchema = z
  .object({
    type: z.enum(['webrtc/offer', 'webrtc/candidate', 'mse', 'webrtc/answer', 'error']).meta({
      description:
        'From the viewer: `webrtc/offer`, `webrtc/candidate`, `mse`. To the viewer: `webrtc/answer`, ' +
        '`webrtc/candidate`, `mse`, `error`',
    }),
    value: z
      .string()
      .optional()
      .meta({
        description:
          'The SDP of the offer or answer, one ICE candidate (`""` after the last), the codecs the viewer can play ' +
          '(`mse` from the viewer) or the MIME type of the MSE video (`mse` to the viewer), the text of an error',
      }),
  })
  .meta({
    id: 'CameraMessage',
    description:
      "A JSON text of go2rtc's WebSocket protocol, as far as the bridge passes it. Besides these the bridge sends " +
      'binary messages: the MSE video as fMP4 segments, after `mse`',
  });
export type CameraMessage = z.infer<typeof CameraMessageSchema>;
