// go2rtc's WebSocket API as the camera relay uses it (step 1.12): one connection per viewer to
// `/api/ws?src=<stream>` on go2rtc's loopback address, for the configured stream of the quality the viewer chose
// (`1080p` or `720p`, already checked against the fixed names; the name of the stream comes from the
// configuration, never from the viewer). go2rtc (MIT) is a separate process; this file only speaks its protocol.
// What its messages mean: src/services/camera/relay.ts.
//
// The connection sends no `Origin` header, which go2rtc's origin check lets through, and follows no redirects.

import WebSocket from 'ws';
import type { CameraConfig } from '../../config.ts';
import { messageBytes } from '../../lib/websocket.ts';
import type { CameraQuality } from '../../shared/camera.ts';

export const GO2RTC_DEFAULTS = {
  /**
   * Largest message taken from go2rtc. Its MSE consumer sends the video as fMP4 fragments, one per frame; a
   * keyframe of the printer's camera is some 100 KB, so this leaves room for a much larger picture.
   */
  maxMessageBytes: 4 * 1024 * 1024,
  /** How long the WebSocket handshake with go2rtc may take. */
  connectTimeoutMs: 5_000,
};

/** What the relay hears from go2rtc. */
export interface UpstreamHandlers {
  onOpen(): void;
  onText(text: string): void;
  onBinary(data: Buffer): void;
  /** Called once: the connection closed, failed or never opened (`opened` false). `cause`: an error code, no text. */
  onClose(opened: boolean, cause: string | undefined): void;
}

/** One connection to go2rtc. */
export interface Upstream {
  sendText(text: string): void;
  /** Closes the connection, or abandons it while it is still connecting. Fine to call more than once. */
  close(): void;
  /** Bytes queued and not yet sent. */
  buffered(): number;
}

export type UpstreamConnector = (handlers: UpstreamHandlers, quality: CameraQuality) => Upstream;

/** The address of the WebSocket of a quality's stream. Contains nothing secret, but like every URL it is never logged. */
export function go2rtcStreamUrl(camera: CameraConfig, quality: CameraQuality): string {
  // Own keys only: whatever reaches here, a name from the prototype never becomes a stream.
  if (!Object.hasOwn(camera.streams, quality)) throw new Error('Unknown camera quality');
  const url = new URL('/api/ws', camera.url);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('src', camera.streams[quality]);
  return url.toString();
}

export function createGo2rtcConnector(
  camera: CameraConfig,
  options: Partial<typeof GO2RTC_DEFAULTS> = {},
): UpstreamConnector {
  const { maxMessageBytes, connectTimeoutMs } = { ...GO2RTC_DEFAULTS, ...options };

  return (handlers, quality) => {
    const socket = new WebSocket(go2rtcStreamUrl(camera, quality), {
      maxPayload: maxMessageBytes,
      handshakeTimeout: connectTimeoutMs,
      perMessageDeflate: false,
      followRedirects: false,
    });
    let opened = false;
    let ended = false;
    let cause: string | undefined;

    socket.on('open', () => {
      opened = true;
      handlers.onOpen();
    });
    socket.on('message', (data, isBinary) => {
      const bytes = messageBytes(data);
      if (isBinary) handlers.onBinary(bytes);
      else handlers.onText(bytes.toString('utf8'));
    });
    // The message of an error names the address; the code is enough. A 'close' always follows.
    socket.on('error', (err: NodeJS.ErrnoException) => {
      cause ??= err.code ?? 'error';
    });
    socket.on('close', (code) => {
      if (ended) return;
      ended = true;
      handlers.onClose(opened, cause ?? (opened ? `close ${code}` : undefined));
    });

    return {
      sendText: (text) => socket.send(text),
      close: () => {
        if (socket.readyState === WebSocket.OPEN) socket.close(1000);
        else if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      },
      buffered: () => socket.bufferedAmount,
    };
  };
}
