// The WebSocket server behind `upgradeWebSocket` of @hono/node-server (B4). `ws` does the protocol; the handshake
// itself goes through the Hono app like any request – request log, origin check, token or ticket, `allow(...)` – and
// only a route that calls `upgradeWebSocket` turns it into a WebSocket.

import { WebSocketServer } from 'ws';

/**
 * Largest message a client may send on any WebSocket of the bridge; `ws` closes the connection for a larger one
 * (1009) before it is read whole. Sized for the camera, whose browser sends a WebRTC offer of a few kilobytes.
 */
export const WEBSOCKET_MAX_PAYLOAD = 64 * 1024;

/** Largest message a client may send on the live feed, which expects none; the route closes for a larger one. */
export const LIVE_MAX_MESSAGE = 4 * 1024;

/** WebSocket close code for a message over the limit (RFC 6455). */
export const CLOSE_TOO_BIG = 1009;

/** The bytes of a message as `ws` hands it over. */
export function messageBytes(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** For `serve({ …, websocket: { server } })`. */
export function createWebSocketServer(): WebSocketServer {
  return new WebSocketServer({
    noServer: true,
    maxPayload: WEBSOCKET_MAX_PAYLOAD,
    // Snapshots are small and video is compressed already; compression would cost memory per connection.
    perMessageDeflate: false,
    // The live feed and the camera relay keep their own lists of connections.
    clientTracking: false,
  });
}
