import { describe, expect, it, vi } from 'vitest';
import {
  createIdleController,
  createWakeEventDetector,
  dispatchLiveMessage,
  findScaleCorrection,
  findTouchEventDevices,
  parseDdcBus,
  parseSwitch,
  parseWakeSwitches,
  parseWlrRandrOutputs,
  WAKE_EVENT_KINDS,
} from '../deploy/ansible/roles/kiosk/files/display-idle-lib.mjs';

const SAMPLE_PROC_INPUT = `
I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
P: Phys=LNXPWRBN/button/input0
H: Handlers=kbd event0
B: EV=3
B: KEY=10000000000000 0

I: Bus=0003 Vendor=0712 Product=000a Version=0111
N: Name="WaveShare WS170120"
P: Phys=usb-0000:00:14.0-2/input0
H: Handlers=mouse0 event4
B: EV=1b
B: KEY=400 0 0 0 0 0
B: ABS=260800000000003

I: Bus=0003 Vendor=046d Product=c31c Version=0110
N: Name="Logitech USB Keyboard"
P: Phys=usb-0000:00:14.0-3/input0
H: Handlers=sysrq kbd leds event2
B: EV=120013
B: KEY=1000000000007 ff9f207ac14057ff febeffdfffefffff fffffffffffffffe
`;

const SAMPLE_DDC_DETECT = `
Display 1
   I2C bus:             /dev/i2c-4
   DRM connector:       card1-HDMI-A-1
   Monitor:             HLT:WaveShare:

Display 2
   I2C bus:             /dev/i2c-6
   DRM connector:       card1-DP-1
   Monitor:             DEL:DELL U2723QE:
`;

const wlrOutput = (name: string, enabled: boolean, scale: string | null) =>
  [
    `${name} "Waveshare 8DP-CAPLCD (${name})"`,
    '  Make: Waveshare',
    '  Model: 8DP-CAPLCD',
    '  Physical size: 0x0 mm',
    `  Enabled: ${enabled ? 'yes' : 'no'}`,
    '  Modes:',
    '    1280x800 px, 60.000000 Hz (preferred, current)',
    ...(scale === null ? [] : ['  Position: 0,0', '  Transform: normal', `  Scale: ${scale}`]),
    '  Adaptive Sync: disabled',
    '',
  ].join('\n');

describe('kiosk display-idle parsers', () => {
  it('finds the Waveshare touchscreen by name from /proc/bus/input/devices, ignoring keyboards and power keys', () => {
    expect(findTouchEventDevices(SAMPLE_PROC_INPUT, 'Waveshare')).toEqual(['/dev/input/event4']);
    expect(findTouchEventDevices(SAMPLE_PROC_INPUT, 'WAVESHARE')).toEqual(['/dev/input/event4']);
  });

  it('falls back to a generic ABS+KEY touchscreen when the configured name does not match', () => {
    expect(findTouchEventDevices(SAMPLE_PROC_INPUT, 'NonExistentBrand')).toEqual(['/dev/input/event4']);
    expect(
      findTouchEventDevices(
        `N: Name="Keyboard Only"\nH: Handlers=kbd event1\nB: EV=120013\nB: KEY=ffff\n`,
        'Waveshare',
      ),
    ).toEqual([]);
  });

  it('parses the I2C bus number from ddcutil detect --terse and prefers the WaveShare monitor', () => {
    expect(parseDdcBus(SAMPLE_DDC_DETECT, 'WaveShare')).toBe(4);
    expect(parseDdcBus(SAMPLE_DDC_DETECT, 'DELL')).toBe(6);
    expect(parseDdcBus(SAMPLE_DDC_DETECT, 'Unknown')).toBe(4);
    expect(parseDdcBus('No displays found\n')).toBeNull();
  });

  it('parses the enabled state and scale of every output from wlr-randr', () => {
    expect(parseWlrRandrOutputs(wlrOutput('HDMI-A-2', true, '1.500000'))).toEqual([
      { name: 'HDMI-A-2', enabled: true, scale: 1.5 },
    ]);
    expect(parseWlrRandrOutputs(wlrOutput('HDMI-A-2', false, null))).toEqual([
      { name: 'HDMI-A-2', enabled: false, scale: null },
    ]);
    expect(
      parseWlrRandrOutputs(wlrOutput('eDP-1', false, '1.000000') + wlrOutput('HDMI-A-1', true, '1.000000')),
    ).toEqual([
      { name: 'eDP-1', enabled: false, scale: 1 },
      { name: 'HDMI-A-1', enabled: true, scale: 1 },
    ]);
    expect(parseWlrRandrOutputs('')).toEqual([]);
  });

  it('asks for a scale correction only when the enabled kiosk output lost its scale', () => {
    // After a hotplug cage recreates the output at scale 1.
    expect(findScaleCorrection(wlrOutput('HDMI-A-2', true, '1.000000'), '1.5', 'HDMI-A-2')).toEqual({
      name: 'HDMI-A-2',
      current: 1,
    });
    expect(findScaleCorrection(wlrOutput('HDMI-A-2', true, '1.500000'), '1.5', 'HDMI-A-2')).toBeNull();
    expect(findScaleCorrection(wlrOutput('HDMI-A-2', true, '1.000000'), '1.5')).toEqual({
      name: 'HDMI-A-2',
      current: 1,
    });
    // A disabled output (the daemon's own `off`) is never touched.
    expect(findScaleCorrection(wlrOutput('HDMI-A-2', false, null), '1.5', 'HDMI-A-2')).toBeNull();
    expect(findScaleCorrection(wlrOutput('HDMI-A-2', false, '1.000000'), '1.5', 'HDMI-A-2')).toBeNull();
    expect(findScaleCorrection(wlrOutput('HDMI-A-2', false, '1.000000'), '1.5')).toBeNull();
    // An invalid wanted scale or no output at all: nothing to do.
    expect(findScaleCorrection(wlrOutput('HDMI-A-2', true, '1.000000'), 'abc', 'HDMI-A-2')).toBeNull();
    expect(findScaleCorrection('', '1.5', 'HDMI-A-2')).toBeNull();
  });

  it('picks the named output among two, else the first enabled one (the connector name may change on replug)', () => {
    const two = wlrOutput('eDP-1', false, '1.000000') + wlrOutput('HDMI-A-1', true, '1.000000');
    expect(findScaleCorrection(two, '1.5', 'HDMI-A-1')).toEqual({ name: 'HDMI-A-1', current: 1 });
    expect(findScaleCorrection(two, '1.5', 'eDP-1')).toBeNull();
    // HDMI-A-2 came back as HDMI-A-1: the first enabled output is the kiosk output.
    expect(findScaleCorrection(two, '1.5', 'HDMI-A-2')).toEqual({ name: 'HDMI-A-1', current: 1 });
    expect(findScaleCorrection(two, 1.5, null)).toEqual({ name: 'HDMI-A-1', current: 1 });
    const bothScaled = wlrOutput('HDMI-A-1', true, '1.500000') + wlrOutput('DP-1', true, '1.000000');
    expect(findScaleCorrection(bothScaled, '1.5', 'HDMI-A-1')).toBeNull();
    expect(findScaleCorrection(bothScaled, '1.5', 'DP-1')).toEqual({ name: 'DP-1', current: 1 });
  });
});

describe('kiosk display-idle two-stage controller (30 s dim, +60 s off, touch wake)', () => {
  it('dims after 30 s, turns off after another 60 s, and wakes immediately on touch from either state', async () => {
    vi.useFakeTimers();
    try {
      const applied: Array<{ target: string; prev: string | null }> = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        applyState: async (target: string, prev: string | null) => {
          applied.push({ target, prev });
        },
      });

      await controller.start();
      expect(applied).toEqual([{ target: 'active', prev: null }]);

      // Touch at 20 s resets the 30 s dim timer.
      vi.advanceTimersByTime(20_000);
      controller.activity();
      vi.advanceTimersByTime(20_000);
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(applied).toHaveLength(1);

      // 10 s later (30 s since last touch) -> dims.
      vi.advanceTimersByTime(10_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');
      expect(applied.at(-1)).toEqual({ target: 'dimmed', prev: 'active' });

      // Touch while dimmed wakes immediately back to active.
      controller.activity();
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'dimmed' });

      // Full idle cycle: 30 s -> dimmed, +60 s (90 s total) -> off.
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');

      vi.advanceTimersByTime(59_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');

      vi.advanceTimersByTime(1_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(applied.at(-1)).toEqual({ target: 'off', prev: 'dimmed' });

      // Touch while off wakes immediately back to active.
      controller.activity();
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('serializes hardware transitions so touch during an in-flight dim immediately restores active afterwards', async () => {
    vi.useFakeTimers();
    try {
      let releaseDim: (() => void) | null = null;
      const calls: string[] = [];
      let concurrent = 0;
      let maxConcurrent = 0;

      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        applyState: async (target: string) => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          calls.push(target);
          if (target === 'dimmed') {
            await new Promise<void>((resolve) => {
              releaseDim = resolve;
            });
          }
          concurrent -= 1;
        },
      });

      await controller.start();
      vi.advanceTimersByTime(30_000);
      expect(calls).toEqual(['active', 'dimmed']);

      // User touches while ddcutil dim is still running!
      controller.activity();
      expect(controller.state).toBe('active');
      expect(calls).toEqual(['active', 'dimmed']);

      releaseDim!();
      await controller.flush();
      expect(calls).toEqual(['active', 'dimmed', 'active']);
      expect(maxConcurrent).toBe(1);

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a failed wake on the next touch, from the state that really reached the display', async () => {
    vi.useFakeTimers();
    try {
      const calls: Array<{ target: string; prev: string | null }> = [];
      let failWake = false;
      const errors: string[] = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        applyState: async (target: string, prev: string | null) => {
          calls.push({ target, prev });
          if (target === 'active' && failWake) throw new Error('ddc timeout');
        },
        onError: (_error: unknown, target: string) => errors.push(target),
      });

      await controller.start();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');

      // The first wake fails (bus busy): no tight loop, the display is still known to be off.
      failWake = true;
      controller.activity();
      await controller.flush();
      expect(errors).toEqual(['active']);
      expect(controller.appliedState).toBe('off');
      const attempts = calls.length;

      // The next touch tries again, waking from `off` (so the off mode's own wake path runs).
      failWake = false;
      controller.activity();
      await controller.flush();
      expect(calls.length).toBe(attempts + 1);
      expect(calls.at(-1)).toEqual({ target: 'active', prev: 'off' });
      expect(controller.appliedState).toBe('active');

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('enters standby instead of off while the printer is reachable, and switches immediately on printer power changes', async () => {
    vi.useFakeTimers();
    try {
      const applied: Array<{ target: string; prev: string | null }> = [];
      const notified: string[] = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        initialPrinterReachable: true,
        applyState: async (target: string, prev: string | null) => {
          applied.push({ target, prev });
        },
        onStateChange: (state: string) => notified.push(state),
      });

      await controller.start();
      expect(controller.printerReachable).toBe(true);
      expect(notified).toEqual(['active']);

      // 30 s -> dimmed, +60 s -> standby (not off) while printer is on.
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');

      vi.advanceTimersByTime(60_000);
      await controller.flush();
      expect(controller.state).toBe('standby');
      expect(applied.at(-1)).toEqual({ target: 'standby', prev: 'dimmed' });

      // Printer turns off while in standby -> display switches immediately to off.
      controller.setPrinterReachable(false);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(applied.at(-1)).toEqual({ target: 'off', prev: 'standby' });

      // Printer turns back on while off -> display switches immediately to standby.
      controller.setPrinterReachable(true);
      await controller.flush();
      expect(controller.state).toBe('standby');
      expect(applied.at(-1)).toEqual({ target: 'standby', prev: 'off' });

      // Touch while in standby wakes straight back to active.
      controller.activity();
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'standby' });

      // Turning printer off while active does not turn off the display early, only affects stage 2.
      controller.setPrinterReachable(false);
      expect(controller.state).toBe('active');
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');

      expect(notified).toEqual(['active', 'dimmed', 'standby', 'off', 'standby', 'active', 'dimmed', 'off']);

      await controller.stop();
      expect(notified.at(-1)).toBe('active');
    } finally {
      vi.useRealTimers();
    }
  });

  it('turns the standby image off after the standby limit; only a touch wakes, printer changes keep it off', async () => {
    vi.useFakeTimers();
    try {
      const applied: Array<{ target: string; prev: string | null }> = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        standbyMaxSeconds: 3600,
        initialPrinterReachable: true,
        applyState: async (target: string, prev: string | null) => {
          applied.push({ target, prev });
        },
      });

      await controller.start();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');

      vi.advanceTimersByTime(3_599_000);
      await controller.flush();
      expect(controller.state).toBe('standby');
      expect(controller.standbyExpired).toBe(false);

      vi.advanceTimersByTime(1_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(controller.standbyExpired).toBe(true);
      expect(applied.at(-1)).toEqual({ target: 'off', prev: 'standby' });

      // The printer flaps: the standby image does not come back, and nothing else is applied.
      const count = applied.length;
      controller.setPrinterReachable(false);
      controller.setPrinterReachable(true);
      controller.setPrinterReachable(false);
      controller.setPrinterReachable(true);
      vi.advanceTimersByTime(24 * 3_600_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(applied).toHaveLength(count);

      // A touch wakes to active as always and clears the limit.
      controller.activity();
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(controller.standbyExpired).toBe(false);
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });

      // The next idle cycle reaches standby again, and printer changes switch as usual before the limit.
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');
      controller.setPrinterReachable(false);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(controller.standbyExpired).toBe(false);
      controller.setPrinterReachable(true);
      await controller.flush();
      expect(controller.state).toBe('standby');

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restarts the standby limit on every entry into standby and clears it on a wake', async () => {
    vi.useFakeTimers();
    try {
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        standbyMaxSeconds: 3600,
        initialPrinterReachable: true,
        applyState: async () => {},
      });

      await controller.start();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');

      // Touch after 50 min of standby, idle again: the limit counts from the new standby, not the old one.
      vi.advanceTimersByTime(3_000_000);
      controller.activity();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');
      vi.advanceTimersByTime(3_000_000);
      await controller.flush();
      expect(controller.state).toBe('standby');

      // Printer off and on again re-enters standby: the limit starts over.
      controller.setPrinterReachable(false);
      controller.setPrinterReachable(true);
      await controller.flush();
      expect(controller.state).toBe('standby');
      vi.advanceTimersByTime(3_000_000);
      await controller.flush();
      expect(controller.state).toBe('standby');
      vi.advanceTimersByTime(600_000);
      await controller.flush();
      expect(controller.state).toBe('off');

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the standby image without a limit when standbyMaxSeconds is 0 (and by default)', async () => {
    vi.useFakeTimers();
    try {
      for (const options of [{ standbyMaxSeconds: 0 }, {}]) {
        const controller = createIdleController({
          dimSeconds: 30,
          offSeconds: 60,
          initialPrinterReachable: true,
          applyState: async () => {},
          ...options,
        });
        await controller.start();
        vi.advanceTimersByTime(90_000 + 7 * 24 * 3_600_000);
        await controller.flush();
        expect(controller.state).toBe('standby');
        await controller.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores active brightness on stop() if stopped while dimmed or off', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        applyState: async (target: string) => {
          calls.push(target);
        },
      });

      await controller.start();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');

      await controller.stop();
      expect(calls).toEqual(['active', 'dimmed', 'off', 'active']);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Messages of the live WebSocket as the helper receives them (only the fields it reads).
const snapshot = (state: string, reachable = true) => ({
  type: 'snapshot',
  snapshot: { state, connection: { reachable } },
});
const nfc = (kind: string | null) => ({
  type: 'nfc',
  event: kind === null ? null : { kind, at: '2026-12-18T10:00:00Z' },
  state: {},
});
const slots = { type: 'slots', event: null, slots: [] };
const heartbeat = { type: 'heartbeat', sent_at: '2026-12-18T10:00:00Z' };
const queueOf = (...ids: number[]) => ({
  plate: {},
  decision: {},
  jobs: ids.map((id) => ({ id, status: 'QUEUED' })),
});
type Detector = ReturnType<typeof createWakeEventDetector>;
const feed = (detector: Detector, messages: unknown[]) => messages.map((m) => detector.liveMessage(m));

describe('kiosk wake events: the detector (transitions, never levels)', () => {
  it('wakes on a print that turns finished, failed or paused, once per transition', () => {
    const detector = createWakeEventDetector();
    expect(
      feed(detector, [
        snapshot('idle'),
        snapshot('preparing'),
        snapshot('printing'),
        snapshot('paused'),
        snapshot('paused'),
        snapshot('printing'),
        snapshot('paused'),
        snapshot('printing'),
        snapshot('finished'),
        snapshot('finished'),
        snapshot('idle'),
        snapshot('preparing'),
        snapshot('printing'),
        snapshot('failed'),
        snapshot('failed'),
      ]),
    ).toEqual([
      [],
      [],
      [],
      ['print_paused'],
      [], // still paused
      [],
      ['print_paused'], // paused again: a new transition
      [],
      ['print_finished'],
      [], // still finished
      [],
      [],
      [],
      ['print_failed'],
      [],
    ]);
  });

  it('takes the first known state after the start as a baseline only, in every waking state', () => {
    for (const state of ['finished', 'failed', 'paused']) {
      const detector = createWakeEventDetector();
      expect(detector.printerState).toBeNull();
      expect(detector.liveMessage(snapshot(state))).toEqual([]);
      expect(detector.printerState).toBe(state);
      expect(detector.liveMessage(snapshot(state))).toEqual([]);
    }
    // Started while the printer is unreachable: the baseline is the first state of a reachable printer.
    const detector = createWakeEventDetector();
    expect(feed(detector, [snapshot('unknown', false), snapshot('finished')])).toEqual([[], []]);
    expect(detector.printerState).toBe('finished');
  });

  it('learns nothing while the printer is unreachable: the same state after a blip wakes nothing, a print that ended during it wakes once', () => {
    const detector = createWakeEventDetector();
    expect(
      feed(detector, [
        snapshot('finished'),
        snapshot('unknown', false),
        snapshot('finished'),
        snapshot('printing'),
        snapshot('unknown', false),
        snapshot('unknown', false),
        snapshot('printing'),
        snapshot('unknown', false),
        snapshot('finished'),
        snapshot('finished'),
      ]),
    ).toEqual([[], [], [], [], [], [], [], [], ['print_finished'], []]);
    // A state the bridge does not recognise (`unknown` while reachable) and a known state marked unreachable teach
    // nothing either.
    expect(
      feed(detector, [
        snapshot('printing'),
        snapshot('unknown'),
        snapshot('printing'),
        snapshot('paused', false),
        snapshot('printing'),
      ]),
    ).toEqual([[], [], [], [], []]);
    expect(detector.printerState).toBe('printing');
  });

  it('wakes nothing on a reconnect of the live socket that brings back the same state', () => {
    const detector = createWakeEventDetector();
    // What a connection opens with: the snapshot, the NFC state (event null) and the slots (event null).
    const opening = (state: string) => [snapshot(state), nfc(null), slots];
    expect(
      feed(detector, [
        ...opening('paused'),
        heartbeat,
        ...opening('paused'),
        heartbeat,
        ...opening('paused'),
      ]).flat(),
    ).toEqual([]);
    // A pause that turned into a finish while the socket was down wakes once, the next reconnect nothing.
    expect(feed(detector, opening('finished')).flat()).toEqual(['print_finished']);
    expect(feed(detector, opening('finished')).flat()).toEqual([]);
  });

  it('wakes on a tag placed on the NFC reader, never on the other NFC messages', () => {
    const detector = createWakeEventDetector();
    expect(
      feed(detector, [
        nfc(null),
        nfc('reader_connected'),
        nfc('tag_placed'),
        nfc('write_started'),
        nfc('write_finished'),
        nfc('tag_removed'),
        nfc('reader_disconnected'),
        nfc('tag_placed'),
        nfc('tag_placed'),
      ]),
    ).toEqual([[], [], ['nfc_tag'], [], [], [], [], ['nfc_tag'], ['nfc_tag']]);
    for (const message of [
      null,
      undefined,
      'snapshot',
      {},
      { type: 'nfc' },
      { type: 'nfc', event: 'tag_placed' },
      { type: 'snapshot' },
      { type: 'snapshot', snapshot: { state: 'finished' } },
      { type: 'queue', event: { kind: 'job_added' } },
    ]) {
      expect(detector.liveMessage(message)).toEqual([]);
    }
  });

  it('wakes on a new job in the queue: job ids only grow, the first answer is a baseline', () => {
    const detector = createWakeEventDetector();
    expect(detector.highestJobId).toBeNull();
    expect(detector.queue(queueOf(3, 2, 1))).toEqual([]);
    expect(detector.highestJobId).toBe(3);
    expect(detector.queue(queueOf(3, 2, 1))).toEqual([]);
    expect(detector.queue(queueOf(4, 3, 2, 1))).toEqual(['new_job']);
    expect(detector.queue(queueOf(4, 3, 2, 1))).toEqual([]);
    // A deleted job, an empty queue, a failed or unreadable answer: no new job, and no false one afterwards.
    expect(detector.queue(queueOf(3, 2, 1))).toEqual([]);
    expect(detector.queue(queueOf())).toEqual([]);
    for (const body of [null, undefined, {}, { jobs: 'x' }, { error: { code: 'unavailable' } }]) {
      expect(detector.queue(body)).toEqual([]);
    }
    expect(detector.highestJobId).toBe(0);
    expect(detector.queue(queueOf(5))).toEqual(['new_job']);
    // Two jobs between two checks wake once; ids that are no integers are ignored.
    expect(
      detector.queue({ jobs: [{ id: 7 }, { id: 6 }, { id: 5 }, { id: '99' }, { id: 1.5 }, null] }),
    ).toEqual(['new_job']);
    expect(detector.highestJobId).toBe(7);
    // A first answer with an empty queue is a baseline too.
    const empty = createWakeEventDetector();
    expect(empty.queue(queueOf())).toEqual([]);
    expect(empty.queue(queueOf(1))).toEqual(['new_job']);
  });

  it('wakes only on the kinds switched on, and keeps the baselines of the others', () => {
    const some = createWakeEventDetector({ enabled: ['print_paused', 'new_job'] });
    expect(
      feed(some, [
        snapshot('printing'),
        snapshot('finished'),
        snapshot('printing'),
        snapshot('failed'),
        snapshot('paused'),
        nfc('tag_placed'),
      ]),
    ).toEqual([[], [], [], [], ['print_paused'], []]);
    expect(some.queue(queueOf(1))).toEqual([]);
    expect(some.queue(queueOf(2, 1))).toEqual(['new_job']);

    const none = createWakeEventDetector({ enabled: [] });
    expect(feed(none, [snapshot('printing'), snapshot('paused'), nfc('tag_placed')]).flat()).toEqual([]);
    expect(none.queue(queueOf(1))).toEqual([]);
    expect(none.queue(queueOf(2, 1))).toEqual([]);
    expect(none.printerState).toBe('paused');
    expect(none.highestJobId).toBe(2);
  });

  it('reads the switches from the environment: all on by default, one for the whole feature, one per kind', () => {
    expect(WAKE_EVENT_KINDS).toEqual([
      'print_finished',
      'print_failed',
      'print_paused',
      'nfc_tag',
      'new_job',
    ]);
    const all = { enabled: [...WAKE_EVENT_KINDS], invalid: [] };
    expect(parseWakeSwitches({})).toEqual(all);
    expect(parseWakeSwitches()).toEqual(all);
    expect(parseWakeSwitches({ KIOSK_WAKE_ON_EVENTS: 'False' })).toEqual({ enabled: [], invalid: [] });
    expect(
      parseWakeSwitches({
        KIOSK_WAKE_ON_EVENTS: 'true',
        KIOSK_WAKE_ON_NEW_JOB: 'false',
        KIOSK_WAKE_ON_PRINT_PAUSED: '0',
      }),
    ).toEqual({ enabled: ['print_finished', 'print_failed', 'nfc_tag'], invalid: [] });
    // Ansible renders True/False; a blank value means the default.
    expect(
      parseWakeSwitches({ KIOSK_WAKE_ON_NFC_TAG: 'False', KIOSK_WAKE_ON_PRINT_FAILED: ' ' }).enabled,
    ).toEqual(['print_finished', 'print_failed', 'print_paused', 'new_job']);
    // A value that is no boolean is reported (the daemon then refuses to start), also while the feature is off.
    expect(parseWakeSwitches({ KIOSK_WAKE_ON_EVENTS: 'off', KIOSK_WAKE_ON_PRINT_FINISHED: 'maybe' })).toEqual(
      {
        enabled: [],
        invalid: ['KIOSK_WAKE_ON_PRINT_FINISHED'],
      },
    );
    expect(parseWakeSwitches({ KIOSK_WAKE_ON_EVENTS: 'enabled' })).toEqual({
      enabled: [],
      invalid: ['KIOSK_WAKE_ON_EVENTS'],
    });
    expect([
      parseSwitch('YES', false),
      parseSwitch('on', false),
      parseSwitch('1', false),
      parseSwitch('No', true),
      parseSwitch('OFF', true),
      parseSwitch('0', true),
      parseSwitch(undefined, true),
      parseSwitch('', false),
      parseSwitch('2', true),
    ]).toEqual([true, true, true, false, false, false, true, false, null]);
  });
});

describe('kiosk wake events: the controller wakes like a touch', () => {
  it('wakes from every power state, and the idle timers then run as usual', async () => {
    vi.useFakeTimers();
    try {
      const applied: Array<{ target: string; prev: string | null }> = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        standbyMaxSeconds: 3600,
        initialPrinterReachable: true,
        applyState: async (target: string, prev: string | null) => {
          applied.push({ target, prev });
        },
      });
      await controller.start();

      // Active: an event restarts the dim timer, as a touch does, and applies nothing.
      vi.advanceTimersByTime(20_000);
      controller.wake();
      vi.advanceTimersByTime(20_000);
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(applied).toHaveLength(1);
      vi.advanceTimersByTime(10_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');

      // Dimmed.
      controller.wake();
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'dimmed' });

      // Standby, then the usual timers again: dim after 30 s, standby after another 60 s.
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');
      controller.wake();
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'standby' });
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');
      vi.advanceTimersByTime(60_000);
      await controller.flush();
      expect(controller.state).toBe('standby');

      // Off after the standby limit: the event wakes it and clears the limit.
      vi.advanceTimersByTime(3_600_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(controller.standbyExpired).toBe(true);
      controller.wake();
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      expect(controller.standbyExpired).toBe(false);

      // Off while the printer is unreachable: awake, then dimmed and off again (no standby image without printer).
      controller.setPrinterReachable(false);
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      controller.wake();
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');
      vi.advanceTimersByTime(60_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(applied.at(-1)).toEqual({ target: 'off', prev: 'dimmed' });

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes once for a burst of events, also while a transition is in flight', async () => {
    vi.useFakeTimers();
    try {
      let releaseOff: (() => void) | null = null;
      const calls: string[] = [];
      const notified: string[] = [];
      let concurrent = 0;
      let maxConcurrent = 0;
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        applyState: async (target: string) => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          calls.push(target);
          if (target === 'off') {
            await new Promise<void>((resolve) => {
              releaseOff = resolve;
            });
          }
          concurrent -= 1;
        },
        onStateChange: (state: string) => notified.push(state),
      });
      await controller.start();
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      vi.advanceTimersByTime(60_000);
      expect(calls).toEqual(['active', 'dimmed', 'off']);

      // Five events while the display is still switching off: one wake after the off has finished.
      for (let i = 0; i < 5; i += 1) controller.wake();
      expect(controller.state).toBe('active');
      releaseOff!();
      await controller.flush();
      expect(calls).toEqual(['active', 'dimmed', 'off', 'active']);
      expect(maxConcurrent).toBe(1);
      expect(notified).toEqual(['active', 'dimmed', 'off', 'active']);

      // A burst while settled: one transition, and the dim timer counts from the last event.
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');
      controller.wake();
      vi.advanceTimersByTime(10_000);
      controller.wake();
      controller.wake();
      await controller.flush();
      expect(calls).toEqual(['active', 'dimmed', 'off', 'active', 'dimmed', 'active']);
      vi.advanceTimersByTime(29_000);
      await controller.flush();
      expect(controller.state).toBe('active');
      vi.advanceTimersByTime(1_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a failed event wake on the next event, from the state that really reached the display', async () => {
    vi.useFakeTimers();
    try {
      const calls: Array<{ target: string; prev: string | null }> = [];
      let failWake = false;
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        applyState: async (target: string, prev: string | null) => {
          calls.push({ target, prev });
          if (target === 'active' && failWake) throw new Error('wlr-randr failed');
        },
      });
      await controller.start();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');

      failWake = true;
      controller.wake();
      await controller.flush();
      expect(controller.appliedState).toBe('off');
      failWake = false;
      controller.wake();
      await controller.flush();
      expect(calls.at(-1)).toEqual({ target: 'active', prev: 'off' });
      expect(controller.appliedState).toBe('active');

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('kiosk wake events: detector and controller together', () => {
  const wire = (controller: ReturnType<typeof createIdleController>, detector: Detector) => ({
    deliver: (message: unknown) =>
      dispatchLiveMessage(message, detector, {
        wake: () => controller.wake(),
        reachable: (reachable: boolean) => controller.setPrinterReachable(reachable),
      }),
    checkQueue: (body: unknown) => detector.queue(body).forEach(() => controller.wake()),
  });

  it('a long print ends after the standby limit: the display wakes once, a state that stays never keeps it on', async () => {
    vi.useFakeTimers();
    try {
      const applied: Array<{ target: string; prev: string | null }> = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        standbyMaxSeconds: 3600,
        applyState: async (target: string, prev: string | null) => {
          applied.push({ target, prev });
        },
      });
      const { deliver, checkQueue } = wire(controller, createWakeEventDetector());
      await controller.start();

      // The helper connects while a print runs: a baseline, no wake.
      for (const message of [snapshot('printing'), nfc(null), slots]) deliver(message);
      checkQueue(queueOf(4, 3));
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');
      vi.advanceTimersByTime(3_600_000);
      await controller.flush();
      expect(controller.state).toBe('off');

      // Two hours of the same state, heartbeats, a reconnect and the same queue: nothing.
      const count = applied.length;
      for (let minute = 0; minute < 120; minute += 1) {
        vi.advanceTimersByTime(60_000);
        deliver(snapshot('printing'));
        deliver(heartbeat);
        checkQueue(queueOf(4, 3));
      }
      for (const message of [snapshot('printing'), nfc(null), slots]) deliver(message);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(applied).toHaveLength(count);

      // The print finishes: awake from `off`, then dimmed and back to the standby image as usual.
      deliver(snapshot('finished'));
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');

      // Still finished, also across a reconnect: it stays in standby.
      for (const message of [snapshot('finished'), snapshot('finished'), nfc(null), slots]) deliver(message);
      await controller.flush();
      expect(controller.state).toBe('standby');

      // A job sent from the slicer: awake once, the next check of the same queue changes nothing.
      checkQueue(queueOf(5, 4, 3));
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'standby' });
      vi.advanceTimersByTime(90_000);
      checkQueue(queueOf(5, 4, 3));
      await controller.flush();
      expect(controller.state).toBe('standby');

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes the display from off straight to active when the snapshot that brings the printer back carries a pause', async () => {
    vi.useFakeTimers();
    try {
      const applied: Array<{ target: string; prev: string | null }> = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        applyState: async (target: string, prev: string | null) => {
          applied.push({ target, prev });
        },
      });
      const { deliver } = wire(controller, createWakeEventDetector());
      await controller.start();
      deliver(snapshot('printing'));
      deliver(snapshot('unknown', false));
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      const count = applied.length;

      deliver(snapshot('paused'));
      await controller.flush();
      expect(applied.slice(count)).toEqual([{ target: 'active', prev: 'off' }]);
      expect(controller.printerReachable).toBe(true);
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');

      // Without a print event the printer's return switches off -> standby as before.
      deliver(snapshot('unknown', false));
      await controller.flush();
      expect(controller.state).toBe('off');
      deliver(snapshot('paused'));
      await controller.flush();
      expect(controller.state).toBe('standby');

      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes on an NFC tag while the printer is unreachable, then follows the rule for that state (off, no standby)', async () => {
    vi.useFakeTimers();
    try {
      const applied: Array<{ target: string; prev: string | null }> = [];
      const make = () =>
        createIdleController({
          dimSeconds: 30,
          offSeconds: 60,
          applyState: async (target: string, prev: string | null) => {
            applied.push({ target, prev });
          },
        });
      const controller = make();
      const { deliver } = wire(controller, createWakeEventDetector());
      await controller.start();
      deliver(snapshot('unknown', false));
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');

      deliver(nfc('tag_placed'));
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');
      vi.advanceTimersByTime(60_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      await controller.stop();

      // With the NFC switch off a tag wakes nothing.
      const quiet = make();
      const muted = wire(quiet, createWakeEventDetector({ enabled: ['print_finished'] }));
      await quiet.start();
      vi.advanceTimersByTime(90_000);
      await quiet.flush();
      muted.deliver(nfc('tag_placed'));
      await quiet.flush();
      expect(quiet.state).toBe('off');
      await quiet.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
