// The camera through the bridge (step 1.12): whether there is one, and the path of the WebSocket that relays
// go2rtc's protocol for it. Pure zod, no Hono; the single source for the types and the OpenAPI document. The
// ticket for the WebSocket has the schema of the live API's (`LiveTicketSchema` in ./live.ts).
import { z } from 'zod';

/** The path of the WebSocket. A ticket is valid for this path only. */
export const CAMERA_LIVE_PATH = '/api/camera/live';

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
