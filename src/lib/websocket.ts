// The WebSocket server behind `upgradeWebSocket` of @hono/node-server (B4). `ws` does the protocol; the handshake
// itself goes through the Hono app like any request – request log, origin check, token or ticket, `allow(...)` – and
// only a route that calls `upgradeWebSocket` turns it into a WebSocket.

import { WebSocketServer } from 'ws';

/** Largest message a client may send; the live feed expects none, so a larger one closes the connection (1009). */
export const WEBSOCKET_MAX_PAYLOAD = 4 * 1024;

/** For `serve({ …, websocket: { server } })`. */
export function createWebSocketServer(): WebSocketServer {
  return new WebSocketServer({
    noServer: true,
    maxPayload: WEBSOCKET_MAX_PAYLOAD,
    // Snapshots are small; compression would cost memory per connection for little.
    perMessageDeflate: false,
    // The live feed keeps its own list of connections.
    clientTracking: false,
  });
}
