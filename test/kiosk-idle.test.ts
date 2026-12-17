import { describe, expect, it, vi } from 'vitest';
import {
  createIdleController,
  findTouchEventDevices,
  parseDdcBus,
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
