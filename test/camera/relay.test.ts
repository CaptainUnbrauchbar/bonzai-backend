// The camera relay without a network: a viewer and go2rtc both stand in as plain objects, so that buffers,
// pings and the order of events are under the test's control. End to end: test/camera-socket.test.ts.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { go2rtcStreamUrl, type UpstreamHandlers } from '../../src/adapters/camera/go2rtc.ts';
import { silentLogger } from '../../src/lib/log.ts';
import {
  CAMERA_CLOSE,
  createCameraRelay,
  type CameraClient,
  type CameraRelayOptions,
} from '../../src/services/camera/relay.ts';
import type { CameraQuality } from '../../src/shared/camera.ts';

afterEach(() => {
  vi.useRealTimers();
});

function fakeViewer() {
  const sent: (string | Buffer)[] = [];
  const state = {
    buffered: 0,
    closed: null as { code: number; reason: string } | null,
    terminated: false,
    pings: 0,
  };
  const client: CameraClient = {
    sendText: (text) => sent.push(text),
    sendBinary: (data) => sent.push(data),
    ping: () => {
      state.pings += 1;
    },
    close: (code, reason) => {
      state.closed = { code, reason };
    },
    terminate: () => {
      state.terminated = true;
    },
    buffered: () => state.buffered,
  };
  return { client, sent, state };
}

function fakeGo2rtc() {
  const connections: {
    handlers: UpstreamHandlers;
    quality: CameraQuality;
    sent: string[];
    closed: boolean;
  }[] = [];
  const connect = (handlers: UpstreamHandlers, quality: CameraQuality) => {
    const connection = { handlers, quality, sent: [] as string[], closed: false };
    connections.push(connection);
    return {
      sendText: (text: string) => connection.sent.push(text),
      close: () => {
        connection.closed = true;
      },
      buffered: () => 0,
    };
  };
  return { connect, connections };
}

function setup(options: Partial<CameraRelayOptions> = {}) {
  const go2rtc = fakeGo2rtc();
  const relay = createCameraRelay({ connect: go2rtc.connect, log: silentLogger, ...options });
  const viewer = fakeViewer();
  const session = relay.open(viewer.client);
  if (!session) throw new Error('not opened');
  const upstream = go2rtc.connections[0];
  if (!upstream) throw new Error('no connection to go2rtc');
  const say = (message: unknown) => session.message(Buffer.from(JSON.stringify(message)), false);
  return { relay, viewer, session, upstream, go2rtc, say };
}

describe('the camera relay', () => {
  it("connects each viewer to go2rtc for its quality, the camera's own 1080p by default", () => {
    const { relay, go2rtc } = setup();

    relay.open(fakeViewer().client, { quality: '720p' });
    relay.open(fakeViewer().client, { quality: '1080p' });

    expect(go2rtc.connections.map((connection) => connection.quality)).toEqual(['1080p', '720p', '1080p']);
    expect(relay.size).toBe(3);
  });

  it('holds messages until go2rtc is open, then sends them in order', () => {
    const { upstream, say } = setup();

    say({ type: 'mse', value: 'avc1.640029' });
    say({ type: 'webrtc/offer', value: 'v=0' });
    expect(upstream.sent).toEqual([]);

    upstream.handlers.onOpen();
    say({ type: 'webrtc/candidate', value: '' });

    expect(upstream.sent).toEqual([
      '{"type":"mse","value":"avc1.640029"}',
      '{"type":"webrtc/offer","value":"v=0"}',
      '{"type":"webrtc/candidate","value":""}',
    ]);
  });

  it('closes a viewer that sends too much before go2rtc answered (1008)', () => {
    const { relay, viewer, upstream, say } = setup({ maxPendingMessages: 2 });

    for (let i = 0; i < 3; i += 1) say({ type: 'webrtc/candidate', value: `c${i}` });

    expect(viewer.state.closed?.code).toBe(CAMERA_CLOSE.policyViolation);
    expect(upstream.closed).toBe(true);
    expect(relay.size).toBe(0);
  });

  it('passes only the types of go2rtc a viewer needs, re-serialised', () => {
    const { viewer, upstream } = setup();
    upstream.handlers.onOpen();

    upstream.handlers.onText('{"type":"webrtc/answer","value":"v=0","extra":1}');
    upstream.handlers.onText('{"type":"webrtc","value":{"type":"answer","sdp":"v=0"}}');
    upstream.handlers.onText('{"type":"hls","value":"#EXTM3U"}');
    upstream.handlers.onText('not json');
    upstream.handlers.onText('{"type":"error","value":"mse: streams: not found"}');
    upstream.handlers.onBinary(Buffer.from([1, 2, 3]));

    expect(viewer.sent).toEqual([
      '{"type":"webrtc/answer","value":"v=0"}',
      '{"type":"error","value":"mse: streams: not found"}',
      Buffer.from([1, 2, 3]),
    ]);
  });

  it('cuts off a viewer that does not read, and closes its go2rtc side', () => {
    const { relay, viewer, upstream } = setup({ maxBufferedBytes: 1000 });
    upstream.handlers.onOpen();

    upstream.handlers.onBinary(Buffer.alloc(800));
    viewer.state.buffered = 1001;
    upstream.handlers.onBinary(Buffer.alloc(800));

    expect(viewer.sent).toHaveLength(1);
    expect(viewer.state.terminated).toBe(true);
    expect(upstream.closed).toBe(true);
    expect(relay.size).toBe(0);
  });

  it('pings every viewer and cuts off one that did not answer the previous ping', () => {
    vi.useFakeTimers();
    const { relay, viewer, session, upstream } = setup({ heartbeatMs: 1000 });

    vi.advanceTimersByTime(1000);
    expect(viewer.state.pings).toBe(1);
    session.pong();
    vi.advanceTimersByTime(1000);
    expect(viewer.state.pings).toBe(2);
    expect(viewer.state.terminated).toBe(false);

    vi.advanceTimersByTime(1000);
    expect(viewer.state.terminated).toBe(true);
    expect(upstream.closed).toBe(true);
    expect(relay.size).toBe(0);
  });

  it('closes the viewer with 1014 and a reason when go2rtc cannot be reached or goes', () => {
    const never = setup();
    never.upstream.handlers.onClose(false, 'ECONNREFUSED');
    expect(never.viewer.state.closed).toEqual({ code: 1014, reason: 'The camera is not reachable' });
    expect(never.relay.size).toBe(0);

    const later = setup();
    later.upstream.handlers.onOpen();
    later.upstream.handlers.onClose(true, 'close 1006');
    expect(later.viewer.state.closed).toEqual({ code: 1014, reason: 'The camera connection closed' });
  });

  it('closes go2rtc when the viewer goes, and sends nothing to a viewer that is gone', () => {
    const { relay, viewer, session, upstream } = setup();
    upstream.handlers.onOpen();

    session.closed();
    upstream.handlers.onBinary(Buffer.from([1]));

    expect(upstream.closed).toBe(true);
    expect(viewer.sent).toEqual([]);
    expect(relay.size).toBe(0);
  });

  it('takes no viewer beyond the cap', () => {
    const { relay, go2rtc } = setup({ maxClients: 1 });

    expect(relay.accepting()).toBe(false);
    expect(relay.open(fakeViewer().client)).toBeNull();
    expect(go2rtc.connections).toHaveLength(1);
  });

  it('at the stop closes every viewer with 1001 and go2rtc at once, and cuts off who does not answer', async () => {
    vi.useFakeTimers();
    const { relay, viewer, upstream } = setup({ closeGraceMs: 500 });
    upstream.handlers.onOpen();

    const stopped = relay.close();
    expect(viewer.state.closed?.code).toBe(CAMERA_CLOSE.goingAway);
    expect(upstream.closed).toBe(true);
    // go2rtc's close arriving now does not overwrite the close of the stop.
    upstream.handlers.onClose(true, 'close 1000');
    expect(viewer.state.closed?.code).toBe(CAMERA_CLOSE.goingAway);

    await vi.advanceTimersByTimeAsync(500);
    await stopped;
    expect(viewer.state.terminated).toBe(true);
    expect(relay.size).toBe(0);
    expect(relay.accepting()).toBe(false);
  });
});

describe("go2rtc's stream address", () => {
  const camera = { url: 'http://127.0.0.1:1984', streams: { '1080p': 'printer', '720p': 'printer_720p' } };

  it('names the configured stream of the quality, never anything else', () => {
    expect(go2rtcStreamUrl(camera, '1080p')).toBe('ws://127.0.0.1:1984/api/ws?src=printer');
    expect(go2rtcStreamUrl(camera, '720p')).toBe('ws://127.0.0.1:1984/api/ws?src=printer_720p');
    expect(go2rtcStreamUrl({ ...camera, url: 'https://camera.example' }, '720p')).toBe(
      'wss://camera.example/api/ws?src=printer_720p',
    );
  });

  it('refuses a name that is not a quality of its own, also one from the prototype', () => {
    for (const quality of ['480p', 'toString', '__proto__', 'constructor']) {
      expect(() => go2rtcStreamUrl(camera, quality as CameraQuality)).toThrow('Unknown camera quality');
    }
  });
});
