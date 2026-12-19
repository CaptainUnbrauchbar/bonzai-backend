// The camera relay (step 1.12): every viewer's WebSocket to the bridge is joined to a WebSocket of its own to
// go2rtc, for the configured stream of the quality the viewer chose (`1080p`, the default, or `720p`; the adapter
// maps the fixed name to the stream). No Hono and no `ws` here – the route hands in each viewer as a
// `CameraClient`, the adapter (src/adapters/camera/go2rtc.ts) the connection to go2rtc.
//
// go2rtc's protocol (`www/video-rtc.js` and `internal/api/ws` of go2rtc 1.10): JSON texts `{"type","value"}` both
// ways, and binary messages from go2rtc with the MSE video. The relay passes only what watching the one stream
// needs:
// - from the viewer: `webrtc/offer` (the browser's SDP), `webrtc/candidate` (its ICE candidates, `""` at the end)
//   and `mse` (the codecs it can play), each with a string value, re-serialised as `{type, value}` so that nothing
//   else rides along. go2rtc's other types are answered by the relay with go2rtc's own error message
//   (`{"type":"error","value":"<type>: …"}`) and never reach go2rtc: `webrtc` (the JSON form of the offer, which
//   may name ICE servers that go2rtc would then contact), `mp4`, `hls` (needs go2rtc's HTTP paths, which are not
//   published) and `mjpeg` (transcodes). Binary from the viewer closes the connection (1003), a text that is not
//   such a JSON object too (1007). The viewer never names the stream or a path: the bridge sets `src` itself, from
//   its configuration, by the quality the route checked.
// - from go2rtc: `webrtc/answer`, `webrtc/candidate`, `mse` (the MIME type of the MSE video), `error`, and every
//   binary message (fMP4 segments). Any other type is dropped.
//
// With WebRTC the video itself flows between browser and go2rtc's port 8555, not through the bridge; go2rtc's
// client closes its WebSocket once the video plays, and the WebRTC session goes on without it. With MSE the video
// flows through this relay.
//
// Limits: at most `maxClients` viewers at once (each is a consumer of go2rtc); a viewer with more than
// `maxBufferedBytes` waiting to be sent is cut off rather than slowing anyone down; messages from the viewer wait,
// at most `maxPendingMessages` of them, until go2rtc's WebSocket is open. Every `heartbeatMs` each viewer gets a
// ping and one that has not answered the previous ping is cut off. Either side closing closes the other: go2rtc
// gone or never reached closes the viewer with 1014 and a reason, the viewer gone closes go2rtc's WebSocket.

import type { Upstream, UpstreamConnector } from '../../adapters/camera/go2rtc.ts';
import type { Logger } from '../../lib/log.ts';
import { DEFAULT_CAMERA_QUALITY, type CameraQuality } from '../../shared/camera.ts';

export const CAMERA_DEFAULTS = {
  /** Viewers at once. Each one is a consumer of go2rtc; the panel and a phone or two need a handful. */
  maxClients: 4,
  /**
   * Bytes waiting to be sent to a viewer before it counts as not reading: some 9 s of the camera's MSE video
   * (about 1.8 Mbit/s), a delay no live picture should have.
   */
  maxBufferedBytes: 2 * 1024 * 1024,
  /** Messages from a viewer that may wait for go2rtc's WebSocket to open (an offer, its candidates, `mse`). */
  maxPendingMessages: 32,
  /** Ping; a dead viewer is gone after twice this time at most. */
  heartbeatMs: 30_000,
  /** How long the stop waits for viewers to answer the close before cutting them off. */
  closeGraceMs: 1000,
};

/** Message types a viewer may send; each goes to go2rtc unchanged. */
export const CAMERA_CLIENT_TYPES: readonly string[] = ['webrtc/offer', 'webrtc/candidate', 'mse'];
/** Message types of go2rtc the viewer gets. */
export const CAMERA_UPSTREAM_TYPES: readonly string[] = ['webrtc/answer', 'webrtc/candidate', 'mse', 'error'];

/** Close codes of RFC 6455 and the IANA registry the relay uses. */
export const CAMERA_CLOSE = {
  normal: 1000,
  /** The bridge stops. */
  goingAway: 1001,
  /** A binary message from the viewer. */
  unsupportedData: 1003,
  /** A text from the viewer that is not a message of go2rtc's protocol. */
  invalidPayload: 1007,
  /** Too many messages before go2rtc answered. */
  policyViolation: 1008,
  /** Too many viewers: try again later. */
  tryAgainLater: 1013,
  /** go2rtc is not reachable or closed its side. */
  badGateway: 1014,
} as const;

/** One viewer's WebSocket, as the route hands it in. */
export interface CameraClient {
  sendText(text: string): void;
  sendBinary(data: Buffer): void;
  ping(): void;
  close(code: number, reason: string): void;
  /** Drops the connection without a closing handshake. */
  terminate(): void;
  /** Bytes queued and not yet sent. */
  buffered(): number;
}

/** What the route reports back about a viewer it opened. */
export interface CameraSession {
  /** A message from the viewer. */
  message(data: Buffer, isBinary: boolean): void;
  /** The viewer answered a ping. */
  pong(): void;
  /** The viewer's connection is closed, by either side. */
  closed(): void;
}

export type CameraOpenOptions = {
  /** Which stream the viewer watches, by its fixed name; default `1080p`, the camera's own. */
  quality?: CameraQuality;
};

export interface CameraRelay {
  /**
   * Registers a viewer and connects it to go2rtc for the stream of its quality; `null` when full or stopping (the
   * route closes it then). Every viewer counts against the cap, whichever stream it watches.
   */
  open(client: CameraClient, options?: CameraOpenOptions): CameraSession | null;
  /** Whether a new viewer would be accepted. */
  accepting(): boolean;
  /** Viewers connected now. */
  readonly size: number;
  /** Closes every viewer (1001) and go2rtc's side, and accepts no new one; resolves when all are gone. */
  close(): Promise<void>;
}

export type CameraRelayOptions = Partial<typeof CAMERA_DEFAULTS> & {
  connect: UpstreamConnector;
  log: Logger;
};

type Entry = {
  client: CameraClient;
  upstream: Upstream | null;
  upstreamOpen: boolean;
  /** Messages for go2rtc until its WebSocket is open. */
  pending: string[];
  /** Answered the last ping. */
  alive: boolean;
  onGone?: () => void;
};

type Message = { type: string; value?: unknown };

function parseMessage(text: string): Message | null {
  try {
    const message: unknown = JSON.parse(text);
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return null;
    const { type, value } = message as Record<string, unknown>;
    return typeof type === 'string' ? { type, value } : null;
  } catch {
    return null;
  }
}

export function createCameraRelay(options: CameraRelayOptions): CameraRelay {
  const { connect, log } = options;
  // A limit given as `undefined` keeps its default.
  const given = Object.entries(options).filter(
    ([key, value]) => key in CAMERA_DEFAULTS && value !== undefined,
  );
  const o: typeof CAMERA_DEFAULTS = { ...CAMERA_DEFAULTS, ...Object.fromEntries(given) };
  const entries = new Set<Entry>();
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let stopping = false;

  function stopHeartbeat() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  /** Forgets a viewer and closes its connection to go2rtc. */
  function remove(entry: Entry) {
    if (!entries.delete(entry)) return;
    if (entries.size === 0) stopHeartbeat();
    try {
      entry.upstream?.close();
    } catch {
      // Already gone.
    }
    entry.onGone?.();
  }

  /** Ends a viewer with a close code and a reason it can read. */
  function end(entry: Entry, code: number, reason: string) {
    remove(entry);
    try {
      entry.client.close(code, reason);
    } catch {
      entry.client.terminate();
    }
  }

  function cutOff(entry: Entry, why: string) {
    log.info('Camera viewer cut off', { why, clients: entries.size - 1 });
    remove(entry);
    try {
      entry.client.terminate();
    } catch {
      // Already gone.
    }
  }

  /** Sends to the viewer; one that cannot take it is cut off. */
  function deliver(entry: Entry, data: string | Buffer) {
    if (entry.client.buffered() > o.maxBufferedBytes) return cutOff(entry, 'not reading');
    try {
      if (typeof data === 'string') entry.client.sendText(data);
      else entry.client.sendBinary(data);
    } catch {
      cutOff(entry, 'send failed');
    }
  }

  function toUpstream(entry: Entry, text: string) {
    if (!entry.upstreamOpen || !entry.upstream) {
      entry.pending.push(text);
      if (entry.pending.length > o.maxPendingMessages) {
        end(entry, CAMERA_CLOSE.policyViolation, 'Too many messages before the camera answered');
      }
      return;
    }
    try {
      entry.upstream.sendText(text);
    } catch {
      end(entry, CAMERA_CLOSE.badGateway, 'The camera connection closed');
    }
  }

  function fromClient(entry: Entry, data: Buffer, isBinary: boolean) {
    if (!entries.has(entry)) return;
    if (isBinary) return end(entry, CAMERA_CLOSE.unsupportedData, 'Only JSON text messages are accepted');
    const message = parseMessage(data.toString('utf8'));
    if (!message) return end(entry, CAMERA_CLOSE.invalidPayload, 'Not a message of the camera protocol');
    // In go2rtc's own words, so that its client reacts as to an error of go2rtc. The type is the client's own.
    const refuse = (why: string) =>
      deliver(entry, JSON.stringify({ type: 'error', value: `${message.type.slice(0, 64)}: ${why}` }));
    if (!CAMERA_CLIENT_TYPES.includes(message.type)) return refuse('not available through the bridge');
    const value = message.value ?? '';
    if (typeof value !== 'string') return refuse('the value must be a string');
    toUpstream(entry, JSON.stringify({ type: message.type, value }));
  }

  function fromUpstream(entry: Entry, text: string) {
    if (!entries.has(entry)) return;
    const message = parseMessage(text);
    if (!message || !CAMERA_UPSTREAM_TYPES.includes(message.type)) return;
    deliver(entry, JSON.stringify({ type: message.type, value: message.value }));
  }

  function heartbeat() {
    for (const entry of [...entries]) {
      if (!entry.alive) {
        cutOff(entry, 'no answer to the ping');
        continue;
      }
      entry.alive = false;
      try {
        entry.client.ping();
      } catch {
        cutOff(entry, 'ping failed');
      }
    }
  }

  return {
    open(client, { quality = DEFAULT_CAMERA_QUALITY } = {}) {
      if (stopping || entries.size >= o.maxClients) return null;
      const entry: Entry = { client, upstream: null, upstreamOpen: false, pending: [], alive: true };
      entries.add(entry);
      heartbeatTimer ??= setInterval(heartbeat, o.heartbeatMs);
      log.debug('Camera viewer connected', { clients: entries.size, quality });

      entry.upstream = connect(
        {
          onOpen: () => {
            if (!entries.has(entry) || !entry.upstream) return;
            entry.upstreamOpen = true;
            for (const text of entry.pending.splice(0)) toUpstream(entry, text);
          },
          onText: (text) => fromUpstream(entry, text),
          onBinary: (data) => {
            if (entries.has(entry)) deliver(entry, data);
          },
          onClose: (opened, cause) => {
            // While stopping, the viewer's entry goes when it answers the close of the stop.
            if (!entries.has(entry) || stopping) return;
            if (opened) {
              log.info('The camera closed a connection', { cause: cause ?? null });
              end(entry, CAMERA_CLOSE.badGateway, 'The camera connection closed');
            } else {
              log.warn('The camera is not reachable', { cause: cause ?? null });
              end(entry, CAMERA_CLOSE.badGateway, 'The camera is not reachable');
            }
          },
        },
        quality,
      );

      return {
        message: (data, isBinary) => fromClient(entry, data, isBinary),
        pong: () => {
          entry.alive = true;
        },
        closed: () => {
          if (entries.has(entry)) log.debug('Camera viewer disconnected', { clients: entries.size - 1 });
          remove(entry);
        },
      };
    },
    accepting: () => !stopping && entries.size < o.maxClients,
    get size() {
      return entries.size;
    },
    async close() {
      stopping = true;
      stopHeartbeat();
      const open = [...entries];
      if (open.length === 0) return;
      log.info('Closing camera connections', { clients: open.length });
      await new Promise<void>((resolve) => {
        let left = open.length;
        const timer = setTimeout(() => {
          for (const entry of [...entries]) cutOff(entry, 'no answer to the close');
          resolve();
        }, o.closeGraceMs);
        const gone = () => {
          left -= 1;
          if (left === 0) {
            clearTimeout(timer);
            resolve();
          }
        };
        for (const entry of open) {
          entry.onGone = gone;
          // go2rtc's side at once; the viewer's entry goes when it answers the close.
          try {
            entry.upstream?.close();
          } catch {
            // Already gone.
          }
          try {
            entry.client.close(CAMERA_CLOSE.goingAway, 'The bridge is stopping');
          } catch {
            remove(entry);
          }
        }
      });
    },
  };
}
