import { describe, expect, it, vi } from 'vitest';
import {
  comebackReason,
  createIdleController,
  createOccurrenceLog,
  createWakeEventDetector,
  dispatchLiveMessage,
  findReenabledOutput,
  findScaleCorrection,
  findTouchEventDevices,
  offRecheckDue,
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
/** An `nfc` message; a `tag_placed` one carries the bridge's flags (placed by a person unless given). */
const nfc = (kind: string | null, flags: { already_on_reader?: boolean; back_on_reader?: boolean } = {}) => ({
  type: 'nfc',
  event:
    kind === null
      ? null
      : kind === 'tag_placed'
        ? { kind, at: '2026-12-18T10:00:00Z', already_on_reader: false, back_on_reader: false, ...flags }
        : { kind, at: '2026-12-18T10:00:00Z' },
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
    // Only a tag a person placed: not one that lay on the reader when it came up, nor one the reader found again
    // (a flaky tag at the edge of the field), nor a message of a bridge that does not set the flags.
    expect(
      feed(detector, [
        nfc('tag_placed', { already_on_reader: true }),
        nfc('tag_placed', { back_on_reader: true }),
        { type: 'nfc', event: { kind: 'tag_placed', at: '2026-12-18T10:00:00Z' }, state: {} },
      ]),
    ).toEqual([[], [], []]);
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

      // Active: an event restarts the dim timer, as a touch does, and applies nothing. (Each wake here is of another
      // kind: one kind wakes once in 10 minutes.)
      vi.advanceTimersByTime(20_000);
      controller.wake('print_finished');
      vi.advanceTimersByTime(20_000);
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(applied).toHaveLength(1);
      vi.advanceTimersByTime(10_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');

      // Dimmed.
      controller.wake('print_paused');
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'dimmed' });

      // Standby, then the usual timers again: dim after 30 s, standby after another 60 s.
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');
      controller.wake('new_job');
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'standby' });
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');
      vi.advanceTimersByTime(60_000);
      await controller.flush();
      expect(controller.state).toBe('standby');

      // Off after the standby limit (it counts from the first standby since the last touch, not from the event's):
      // the event wakes it but does not clear the limit – dimmed, then `off` again, not the standby image.
      vi.advanceTimersByTime(3_600_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(controller.standbyExpired).toBe(true);
      controller.wake('nfc_tag');
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      expect(controller.standbyExpired).toBe(true);
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(applied.slice(-2)).toEqual([
        { target: 'dimmed', prev: 'active' },
        { target: 'off', prev: 'dimmed' },
      ]);
      // A touch clears it: the next idle time shows the standby image again.
      controller.activity();
      expect(controller.standbyExpired).toBe(false);
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('standby');

      // Off while the printer is unreachable: awake, then dimmed and off again (no standby image without printer).
      controller.setPrinterReachable(false);
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      controller.wake('print_failed');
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
      for (let i = 0; i < 5; i += 1) controller.wake('print_paused');
      expect(controller.state).toBe('active');
      releaseOff!();
      await controller.flush();
      expect(calls).toEqual(['active', 'dimmed', 'off', 'active']);
      expect(maxConcurrent).toBe(1);
      expect(notified).toEqual(['active', 'dimmed', 'off', 'active']);

      // The same kind again within 10 minutes does nothing: no wake, and no restart of the dim timer.
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      expect(controller.state).toBe('dimmed');
      expect(controller.wake('print_paused')).toBe(false);
      await controller.flush();
      expect(calls).toEqual(['active', 'dimmed', 'off', 'active', 'dimmed']);

      // Another kind wakes; its own repeats inside its 10 minutes do not extend the time: the dim timer counts from
      // its first event.
      expect(controller.wake('new_job')).toBe(true);
      vi.advanceTimersByTime(10_000);
      expect(controller.wake('new_job')).toBe(false);
      await controller.flush();
      expect(calls).toEqual(['active', 'dimmed', 'off', 'active', 'dimmed', 'active']);
      vi.advanceTimersByTime(19_999);
      await controller.flush();
      expect(controller.state).toBe('active');
      vi.advanceTimersByTime(1);
      await controller.flush();
      expect(controller.state).toBe('dimmed');

      // Ten minutes after its wake the kind wakes again.
      vi.advanceTimersByTime(600_000 - 30_000 - 1);
      expect(controller.wake('new_job')).toBe(false);
      vi.advanceTimersByTime(1);
      expect(controller.wake('new_job')).toBe(true);
      releaseOff!();
      await controller.flush();
      expect(controller.state).toBe('active');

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
      controller.wake('print_finished');
      await controller.flush();
      expect(controller.appliedState).toBe('off');
      // The next event of another kind tries again (one of the same kind within 10 minutes would do nothing).
      failWake = false;
      expect(controller.wake('print_finished')).toBe(false);
      controller.wake('nfc_tag');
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
        wake: (kind: string) => controller.wake(kind),
        reachable: (reachable: boolean) => controller.setPrinterReachable(reachable),
      }),
    checkQueue: (body: unknown) => detector.queue(body).forEach((kind) => controller.wake(kind)),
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

      // The print finishes: awake from `off`, then dimmed and `off` again – past the standby limit an event brings
      // no standby image back.
      deliver(snapshot('finished'));
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');

      // Still finished, also across a reconnect: it stays off.
      for (const message of [snapshot('finished'), snapshot('finished'), nfc(null), slots]) deliver(message);
      await controller.flush();
      expect(controller.state).toBe('off');

      // A job sent from the slicer: awake once, the next check of the same queue changes nothing.
      checkQueue(queueOf(5, 4, 3));
      await controller.flush();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      vi.advanceTimersByTime(90_000);
      checkQueue(queueOf(5, 4, 3));
      await controller.flush();
      expect(controller.state).toBe('off');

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

describe('kiosk wake events: what the page hears, and when', () => {
  /** A controller whose hardware calls wait while `hold` is set, until `release()`. */
  function gated(options: { printerReachable?: boolean; failActive?: () => boolean } = {}) {
    const applied: Array<{ target: string; prev: string | null }> = [];
    const notified: string[] = [];
    const waiting: Array<() => void> = [];
    const gate = { hold: false };
    const controller = createIdleController({
      dimSeconds: 30,
      offSeconds: 60,
      initialPrinterReachable: options.printerReachable ?? false,
      applyState: async (target: string, prev: string | null) => {
        applied.push({ target, prev });
        if (gate.hold) await new Promise<void>((resolve) => waiting.push(resolve));
        if (target === 'active' && options.failActive?.()) throw new Error('ddc timeout');
      },
      onStateChange: (state: string) => notified.push(state),
    });
    const release = async () => {
      gate.hold = false;
      while (waiting.length > 0) waiting.shift()!();
      await controller.flush();
    };
    return { controller, applied, notified, gate, release };
  }

  it('hears of a step down at once and of a wake out of off or standby only once the display is on', async () => {
    vi.useFakeTimers();
    try {
      const { controller, applied, notified, gate, release } = gated();
      await controller.start();
      expect(notified).toEqual(['active']);

      // Dimming and switching off: the page covers itself before the display changes.
      gate.hold = true;
      vi.advanceTimersByTime(30_000);
      expect(notified.at(-1)).toBe('dimmed');
      await release();
      gate.hold = true;
      vi.advanceTimersByTime(60_000);
      expect(notified.at(-1)).toBe('off');
      await release();

      // An event wakes the display out of `off`: while it is being switched on the page stays black, and a touch
      // on the dark screen meanwhile does not tell it either.
      gate.hold = true;
      controller.wake('print_finished');
      expect(controller.state).toBe('active');
      expect(notified.at(-1)).toBe('off');
      controller.activity();
      await Promise.resolve();
      expect(notified.at(-1)).toBe('off');
      await release();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      expect(notified.at(-1)).toBe('active');

      // Out of `dimmed` the page is in sight already: it hears of the wake at once.
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      gate.hold = true;
      controller.wake('print_paused');
      expect(notified.at(-1)).toBe('active');
      await release();

      // Out of `standby` the page stays behind its shield until the display is bright.
      controller.setPrinterReachable(true);
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(notified.at(-1)).toBe('standby');
      gate.hold = true;
      controller.wake('new_job');
      expect(notified.at(-1)).toBe('standby');
      await release();
      expect(notified.at(-1)).toBe('active');

      // Off -> standby (the printer is back) is a step up as well; a step down while it is in flight keeps the page
      // black and never shows the shield in between.
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      controller.setPrinterReachable(false);
      await controller.flush();
      expect(notified.at(-1)).toBe('off');
      const heard = notified.length;
      gate.hold = true;
      controller.setPrinterReachable(true);
      expect(notified).toHaveLength(heard);
      controller.setPrinterReachable(false);
      await release();
      await release();
      expect(notified).toHaveLength(heard);
      expect(controller.appliedState).toBe('off');
      gate.hold = true;
      controller.setPrinterReachable(true);
      await release();
      expect(notified.at(-1)).toBe('standby');

      expect(notified).toEqual([
        'active',
        'dimmed',
        'off',
        'active',
        'dimmed',
        'active',
        'dimmed',
        'standby',
        'active',
        'dimmed',
        'standby',
        'off',
        'standby',
      ]);
      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('out of off, tells the page only after the HDMI settle time: the picture comes after the switch call returns', async () => {
    vi.useFakeTimers();
    try {
      const notified: string[] = [];
      const applied: Array<{ target: string; prev: string | null }> = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        offSettleMs: 1_500,
        applyState: async (target: string, prev: string | null) => {
          applied.push({ target, prev });
        },
        onStateChange: (state: string) => notified.push(state),
      });
      await controller.start();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(notified.at(-1)).toBe('off');

      // An event: the output is switched on at once, the page hears of it 1.5 s later; a touch meanwhile (on the
      // still black screen) neither tells it earlier nor switches again.
      controller.wake('print_finished');
      await Promise.resolve();
      await Promise.resolve();
      expect(applied.at(-1)).toEqual({ target: 'active', prev: 'off' });
      vi.advanceTimersByTime(1_000);
      controller.activity();
      await Promise.resolve();
      expect(notified.at(-1)).toBe('off');
      vi.advanceTimersByTime(499);
      await Promise.resolve();
      expect(notified.at(-1)).toBe('off');
      vi.advanceTimersByTime(1);
      await controller.flush();
      expect(notified.at(-1)).toBe('active');
      expect(applied.filter((step) => step.target === 'active')).toHaveLength(2);

      // A touch wake out of off waits the same; from dimmed nothing waits.
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      controller.activity();
      await Promise.resolve();
      expect(notified.at(-1)).toBe('off');
      vi.advanceTimersByTime(1_500);
      await controller.flush();
      expect(notified.at(-1)).toBe('active');
      vi.advanceTimersByTime(30_000);
      await controller.flush();
      controller.activity();
      expect(notified.at(-1)).toBe('active');
      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells the page of a wake that failed after the attempt: a broken bus never keeps it black', async () => {
    vi.useFakeTimers();
    try {
      let fail = false;
      const { controller, notified } = gated({ failActive: () => fail });
      await controller.start();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(notified.at(-1)).toBe('off');

      fail = true;
      controller.wake();
      await controller.flush();
      expect(controller.appliedState).toBe('off');
      expect(notified.at(-1)).toBe('active');

      // The next touch tries again, and the page hears nothing new.
      fail = false;
      const heard = notified.length;
      controller.activity();
      await controller.flush();
      expect(controller.appliedState).toBe('active');
      expect(notified).toHaveLength(heard);
      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('kiosk wake events: which event wakes from which state', () => {
  const START_STATES = ['active', 'dimmed', 'standby', 'off'] as const;
  type StartState = (typeof START_STATES)[number];

  /** A controller settled in `state` with the printer printing and job 3 in the queue as the baselines. */
  async function settledIn(state: StartState) {
    const applied: Array<{ target: string; prev: string | null }> = [];
    const controller = createIdleController({
      dimSeconds: 30,
      offSeconds: 60,
      standbyMaxSeconds: 60,
      applyState: async (target: string, prev: string | null) => {
        applied.push({ target, prev });
      },
    });
    const detector = createWakeEventDetector();
    const deliver = (message: unknown) =>
      dispatchLiveMessage(message, detector, {
        wake: () => controller.wake(),
        reachable: (reachable: boolean) => controller.setPrinterReachable(reachable),
      });
    const checkQueue = (body: unknown) => detector.queue(body).forEach(() => controller.wake());
    await controller.start();
    deliver(snapshot('printing'));
    checkQueue(queueOf(3));
    // `off` here is the one after the standby limit, with the printer reachable: the hardest one to wake from.
    const after = { active: 0, dimmed: 30_000, standby: 90_000, off: 150_000 }[state];
    vi.advanceTimersByTime(after);
    await controller.flush();
    expect(controller.state).toBe(state);
    return { controller, applied, deliver, checkQueue };
  }

  const EVENTS: Record<string, (t: Awaited<ReturnType<typeof settledIn>>) => void> = {
    'a print that finishes': (t) => t.deliver(snapshot('finished')),
    'a print that fails': (t) => t.deliver(snapshot('failed')),
    'a print that pauses': (t) => t.deliver(snapshot('paused')),
    'a tag placed on the reader': (t) => t.deliver(nfc('tag_placed')),
    'a new job': (t) => t.checkQueue(queueOf(4, 3)),
  };
  const NOT_EVENTS: Record<string, (t: Awaited<ReturnType<typeof settledIn>>) => void> = {
    'the same printer state again': (t) => t.deliver(snapshot('printing')),
    'a print that turns idle or prepares': (t) => {
      t.deliver(snapshot('idle'));
      t.deliver(snapshot('preparing'));
    },
    'a snapshot whose state is unknown': (t) => t.deliver(snapshot('unknown')),
    'a heartbeat and a slots message': (t) => {
      t.deliver(heartbeat);
      t.deliver(slots);
    },
    'other NFC messages': (t) => {
      t.deliver(nfc(null));
      t.deliver(nfc('tag_removed'));
      t.deliver(nfc('reader_connected'));
      t.deliver(nfc('write_finished'));
    },
    'the same queue, or one without its newest job': (t) => {
      t.checkQueue(queueOf(3));
      t.checkQueue(queueOf(2));
      t.checkQueue({ error: 'unavailable' });
    },
  };

  it('every event wakes the display from every state, and the dim timer then counts from the event', async () => {
    vi.useFakeTimers();
    try {
      for (const state of START_STATES) {
        for (const [name, send] of Object.entries(EVENTS)) {
          const t = await settledIn(state);
          const count = t.applied.length;
          send(t);
          await t.controller.flush();
          expect(t.controller.state, `${name} from ${state}`).toBe('active');
          expect(t.applied.slice(count), `${name} from ${state}`).toEqual(
            state === 'active' ? [] : [{ target: 'active', prev: state }],
          );
          vi.advanceTimersByTime(29_999);
          await t.controller.flush();
          expect(t.controller.state, `${name} from ${state}`).toBe('active');
          vi.advanceTimersByTime(1);
          await t.controller.flush();
          expect(t.controller.state, `${name} from ${state}`).toBe('dimmed');
          await t.controller.stop();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('nothing else wakes it, in any state, and the timers run on as if nothing came', async () => {
    vi.useFakeTimers();
    try {
      for (const state of START_STATES) {
        for (const [name, send] of Object.entries(NOT_EVENTS)) {
          const t = await settledIn(state);
          const count = t.applied.length;
          vi.advanceTimersByTime(10_000);
          send(t);
          await t.controller.flush();
          expect(t.controller.state, `${name} in ${state}`).toBe(state);
          expect(t.applied.slice(count), `${name} in ${state}`).toEqual([]);
          if (state === 'active') {
            // The dim timer still counts from the start, not from the message.
            vi.advanceTimersByTime(20_000);
            await t.controller.flush();
            expect(t.controller.state, `${name} in ${state}`).toBe('dimmed');
          }
          await t.controller.stop();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('kiosk wake events: a display that sleeps at night although its sources keep changing', () => {
  const NIGHT_S = 10 * 3600;

  /**
   * Ten hours of `at(second)`: its live messages each second, the helper's queue check every 15 s (`queue`: the
   * highest job id). `at(-1)` is the baseline the helper learns first. `asleep`: the night begins with the display
   * `off` by the standby limit (idle since a touch 90 s + 1 h before); otherwise it begins at a touch, and the limit
   * runs out an hour after the first standby. Returns how often an event woke the display, the seconds it was awake
   * (active or dimmed), whether it showed the standby image after the limit, and the state at the end.
   */
  async function night(at: (second: number) => { live?: unknown[]; queue?: number }, asleep = true) {
    const controller = createIdleController({
      dimSeconds: 30,
      offSeconds: 60,
      standbyMaxSeconds: 3600,
      initialPrinterReachable: true,
      applyState: async () => {},
    });
    let wakes = 0;
    const wake = (kind: string) => {
      if (controller.wake(kind)) wakes += 1;
    };
    const detector = createWakeEventDetector();
    const look = (second: number) => {
      const { live = [], queue } = at(second);
      for (const message of live) {
        dispatchLiveMessage(message, detector, {
          wake,
          reachable: (reachable: boolean) => controller.setPrinterReachable(reachable),
        });
      }
      if (queue !== undefined && (second < 0 || second % 15 === 0)) {
        detector.queue(queueOf(...Array.from({ length: queue }, (_, i) => queue - i))).forEach(wake);
      }
    };
    await controller.start();
    look(-1);
    if (asleep) {
      vi.advanceTimersByTime(90_000 + 3_600_000);
      await controller.flush();
      expect(controller.state).toBe('off');
    }
    const limitPassedAt = asleep ? -1 : 90 + 3600 + 1;
    let awake = 0;
    let standbyAfterLimit = false;
    for (let second = 0; second < NIGHT_S; second += 1) {
      look(second);
      await controller.flush();
      if (controller.state === 'active' || controller.state === 'dimmed') awake += 1;
      if (second > limitPassedAt && controller.state === 'standby') standbyAfterLimit = true;
      vi.advanceTimersByTime(1_000);
    }
    await controller.flush();
    const end = controller.state;
    await controller.stop();
    return { wakes, awake, standbyAfterLimit, end };
  }

  const at10min = Math.ceil(NIGHT_S / 600);

  it('a pause reported every second for ten hours: one wake', async () => {
    vi.useFakeTimers();
    try {
      const result = await night((second) => ({ live: [snapshot(second < 0 ? 'printing' : 'paused')] }));
      expect(result).toEqual({ wakes: 1, awake: 90, standbyAfterLimit: false, end: 'off' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('printing and paused in turn every 5 s, finished and idle every 10 s, a queue id rising every 15 s: once per kind in 10 minutes', async () => {
    vi.useFakeTimers();
    try {
      const flapping = [
        (second: number) => ({ live: [snapshot(Math.floor(second / 5) % 2 === 0 ? 'printing' : 'paused')] }),
        (second: number) => ({ live: [snapshot(Math.floor(second / 10) % 2 === 0 ? 'idle' : 'finished')] }),
        (second: number) => ({ queue: 3 + Math.floor(second / 15) }),
      ];
      for (const at of flapping) {
        const result = await night(at);
        expect(result.wakes).toBeLessThanOrEqual(at10min);
        expect(result.wakes).toBeGreaterThanOrEqual(at10min - 1);
        // Each wake keeps the display awake for 90 s at most (30 s bright, 60 s dimmed): about 15 % of the night.
        expect(result.awake).toBeLessThanOrEqual(result.wakes * 91);
        // After the standby limit it is off between the wakes, never the standby image again.
        expect(result.standbyAfterLimit).toBe(false);
        expect(result.end).toBe('off');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('a new job every 20 minutes all night: one wake each, and off in between once the standby limit has passed', async () => {
    vi.useFakeTimers();
    try {
      // From a touch: the standby image after 90 s, and the jobs at 20, 40 and 60 minutes do not extend its hour.
      const result = await night((second) => ({ queue: 3 + Math.floor(Math.max(0, second) / 1200) }), false);
      expect(result.wakes).toBe(Math.ceil(NIGHT_S / 1200) - 1);
      expect(result.awake).toBeLessThanOrEqual(90 + result.wakes * 91);
      expect(result.standbyAfterLimit).toBe(false);
      expect(result.end).toBe('off');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('kiosk display-idle: an off display stays off (cage restart, HDMI hotplug)', () => {
  const wlr = (name: string, enabled: boolean, scale: string | null) =>
    `${name} "Waveshare 8DP-CAPLCD"\n  Enabled: ${enabled ? 'yes' : 'no'}\n${scale ? `  Scale: ${scale}\n` : ''}`;

  it('finds the kiosk output enabled again, and nothing while it stays off', () => {
    expect(findReenabledOutput(wlr('HDMI-A-1', true, '1.000000'), 'HDMI-A-1')).toBe('HDMI-A-1');
    expect(findReenabledOutput(wlr('HDMI-A-1', false, null), 'HDMI-A-1')).toBeNull();
    // A connector renamed by the restart: the first enabled output.
    expect(findReenabledOutput(wlr('HDMI-A-2', true, '1.000000'), 'HDMI-A-1')).toBe('HDMI-A-2');
    expect(findReenabledOutput(wlr('HDMI-A-1', true, '1.000000'), null)).toBe('HDMI-A-1');
    expect(findReenabledOutput('', 'HDMI-A-1')).toBeNull();
    expect(findReenabledOutput(null, null)).toBeNull();
  });

  it('looks only while settled off in wlr-randr mode, never during a transition', () => {
    const settled = { offMode: 'wlr-randr', state: 'off', appliedState: 'off', busy: false } as const;
    expect(offRecheckDue(settled)).toBe(true);
    expect(offRecheckDue({ ...settled, busy: true })).toBe(false);
    // A touch or a wake under way: desired active while off is still applied.
    expect(offRecheckDue({ ...settled, state: 'active' })).toBe(false);
    // The off itself in flight.
    expect(offRecheckDue({ ...settled, appliedState: 'dimmed' })).toBe(false);
    expect(offRecheckDue({ ...settled, offMode: 'ddc-dpms' })).toBe(false);
    expect(offRecheckDue({ ...settled, offMode: 'ddc-zero' })).toBe(false);
  });

  it('names the reason from the Wayland socket: a new one is a cage restart', () => {
    const atOff = { ino: 4711, ctimeMs: 1000 };
    expect(comebackReason(atOff, { ino: 4712, ctimeMs: 2000 })).toBe('cage restarted');
    expect(comebackReason(atOff, { ino: 4711, ctimeMs: 1000 })).toMatch(/hotplug/);
    expect(comebackReason(null, atOff)).toBeNull();
    expect(comebackReason(atOff, null)).toBeNull();
  });

  it('logs a comeback once per occurrence, and at most every 10 minutes while it keeps coming back', () => {
    let now = 0;
    const log = createOccurrenceLog({ quietMs: 600_000, nowMs: () => now });
    expect(log.occurred()).toBe(true);
    // Still enabled 15 s later (switching off failed): quiet.
    now = 15_000;
    expect(log.occurred()).toBe(false);
    now = 599_000;
    expect(log.occurred()).toBe(false);
    now = 600_000;
    expect(log.occurred()).toBe(true);
    // Off again: the next comeback logs at once.
    log.cleared();
    now = 615_000;
    expect(log.occurred()).toBe(true);
  });

  it('runs the off sequence again only while settled off, and a touch during it wakes right after', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const controller = createIdleController({
        dimSeconds: 30,
        offSeconds: 60,
        applyState: async (target: string, prev: string | null) => {
          calls.push(`${prev}->${target}`);
        },
      });
      await controller.start();
      const task = vi.fn(async () => {});
      // Active: nothing to keep off.
      expect(controller.reassertOff(task)).toBeNull();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      expect(controller.state).toBe('off');
      expect(controller.busy).toBe(false);

      // Settled off: the task runs as a transition of its own.
      let release: (() => void) | null = null;
      const slow = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const run = controller.reassertOff(slow);
      expect(run).not.toBeNull();
      expect(controller.busy).toBe(true);
      // A second one while it runs does not start.
      expect(controller.reassertOff(task)).toBeNull();
      // A touch during it: waits for it, then wakes.
      controller.activity();
      expect(calls.at(-1)).toBe('dimmed->off');
      release!();
      await run;
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(controller.appliedState).toBe('active');
      expect(calls.at(-1)).toBe('off->active');
      expect(controller.busy).toBe(false);
      // Not settled off any more.
      expect(controller.reassertOff(task)).toBeNull();
      expect(task).not.toHaveBeenCalled();
      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps working after a task that failed, and a wake during a transition prevents the task', async () => {
    vi.useFakeTimers();
    try {
      const controller = createIdleController({ dimSeconds: 30, offSeconds: 60, applyState: async () => {} });
      await controller.start();
      vi.advanceTimersByTime(90_000);
      await controller.flush();
      const failing = controller.reassertOff(async () => {
        throw new Error('wlr-randr failed');
      });
      await expect(failing).rejects.toThrow('wlr-randr failed');
      await controller.flush();
      expect(controller.busy).toBe(false);
      expect(controller.state).toBe('off');
      // A wake event: desired active, the task never runs on top of it.
      controller.wake('nfc_tag');
      const task = vi.fn(async () => {});
      expect(controller.reassertOff(task)).toBeNull();
      await controller.flush();
      expect(controller.state).toBe('active');
      expect(task).not.toHaveBeenCalled();
      await controller.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
