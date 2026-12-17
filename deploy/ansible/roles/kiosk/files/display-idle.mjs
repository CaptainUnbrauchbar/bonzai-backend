// Display idle daemon for the server's touch display (role kiosk of the Ansible playbook, AP-45):
//
//   - Watches the touchscreen's Linux input event devices (`/dev/input/event*`, matched from /proc/bus/input/devices
//     by device name, never by-id) for touch activity.
//   - After KIOSK_IDLE_DIM_SECONDS (default 30 s) without touch, dims the backlight to KIOSK_BRIGHTNESS_DIM (default
//     24, ~30 % of active brightness 80) over DDC/CI (`ddcutil`).
//   - After another KIOSK_IDLE_OFF_SECONDS (default 60 s, 90 s total) without touch, turns the display off using
//     KIOSK_OFF_MODE:
//       * `wlr-randr` (default): dims backlight to 0 (best-effort), disables the Wayland HDMI output via
//         `wlr-randr --output <name> --off` (DRM DPMS Off) so the panel sees no live HDMI signal, and requests DDC/CI
//         DPMS standby (`setvcp D6 4`, best-effort). Needed on the Waveshare 8DP-CAPLCD, whose scaler wakes back up
//         ~1 s after `D6 4` whenever HDMI stays active.
//       * `ddc-dpms`: lowers backlight to 0 (`setvcp 10 0`) and requests DDC/CI DPMS standby (`setvcp D6 4`); falls
//         back to brightness 0 if the display firmware rejects VCP 0xD6 (paired with /panel's pure-black wake shield).
//       * `ddc-zero`: sets backlight to 0 (`setvcp 10 0`).
//   - Any touch input wakes the display back to KIOSK_BRIGHTNESS_ACTIVE immediately.
//
// Environment variables (set by bonzai-kiosk-idle.service):
//   KIOSK_IDLE_DIM_SECONDS   seconds until dim (default 30; 0 disables dim stage)
//   KIOSK_IDLE_OFF_SECONDS   additional seconds until off (default 60; 0 disables off stage)
//   KIOSK_BRIGHTNESS_ACTIVE  DDC/CI VCP 0x10 value when awake, 1..100 (default 80)
//   KIOSK_BRIGHTNESS_DIM     DDC/CI VCP 0x10 value when dimmed, 0..100 (default 24)
//   KIOSK_OFF_MODE           wlr-randr | ddc-dpms | ddc-zero (default wlr-randr)
//   KIOSK_IDLE_INPUT_MATCH   substring of the touchscreen name in /proc/bus/input/devices (default Waveshare)
//   KIOSK_SCALE              Wayland output scale restored in wlr-randr mode (default 1.5)

import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { createIdleController, findTouchEventDevices, parseDdcBus } from './display-idle-lib.mjs';

const execFileAsync = promisify(execFile);

function intEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    console.error(`kiosk-idle: ${name} must be an integer between ${min} and ${max}`);
    process.exit(1);
  }
  return value;
}

const dimSeconds = intEnv('KIOSK_IDLE_DIM_SECONDS', 30, 0, 86400);
const offSeconds = intEnv('KIOSK_IDLE_OFF_SECONDS', 60, 0, 86400);
const brightnessActive = intEnv('KIOSK_BRIGHTNESS_ACTIVE', 80, 1, 100);
const brightnessDim = intEnv('KIOSK_BRIGHTNESS_DIM', 24, 0, 100);
const offMode = (process.env.KIOSK_OFF_MODE ?? 'wlr-randr').trim();
const inputMatch = (process.env.KIOSK_IDLE_INPUT_MATCH ?? 'Waveshare').trim();
const kioskScale = (process.env.KIOSK_SCALE ?? '1.5').trim();

if (!['ddc-dpms', 'ddc-zero', 'wlr-randr'].includes(offMode)) {
  console.error(`kiosk-idle: unknown KIOSK_OFF_MODE "${offMode}" (expected wlr-randr, ddc-dpms or ddc-zero)`);
  process.exit(1);
}

const DDC_TIMEOUT_MS = 6_000;
const RESCAN_MS = 3_000;
const ACTIVE_THROTTLE_MS = 100;

let cachedBus = null;
let dpmsSupported = offMode === 'ddc-dpms';
let dpmsFallbackLogged = false;
let waylandOutput = null;

async function detectBus() {
  try {
    // `--disable-dynamic-sleep` avoids writing ~/.cache/ddcutil/dsa under systemd's read-only ProtectSystem=strict.
    const { stdout } = await execFileAsync('ddcutil', ['detect', '--terse', '--disable-dynamic-sleep'], {
      timeout: 8_000,
    });
    cachedBus = parseDdcBus(stdout, inputMatch || 'WaveShare');
    if (cachedBus !== null) {
      console.log(`kiosk-idle: detected DDC/CI display on /dev/i2c-${cachedBus}`);
    }
  } catch (error) {
    console.error(`kiosk-idle: ddcutil detect failed (${error.code ?? error.message ?? 'error'})`);
    cachedBus = null;
  }
  return cachedBus;
}

async function setVcp(code, value) {
  const run = async (bus) => {
    const args = [];
    if (bus !== null) args.push('--bus', String(bus));
    // Omit `--noverify`: ddcutil 2.2.0-dev logs "Both --verify and --noverify specified" on it, and already skips
    // readback verification for VCP 0xD6 internally. `--disable-dynamic-sleep` keeps it off ~/.cache/ddcutil/dsa.
    args.push('--disable-dynamic-sleep', '--sleep-multiplier', '0.25', 'setvcp', code, String(value));
    await execFileAsync('ddcutil', args, { timeout: DDC_TIMEOUT_MS });
  };
  try {
    await run(cachedBus);
  } catch (error) {
    // Re-detect the bus once in case the I2C bus number changed after a replug or boot race.
    const previous = cachedBus;
    const next = await detectBus();
    if (next !== null && next !== previous) {
      await run(next);
      return;
    }
    throw error;
  }
}

async function waylandEnv() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return {
    ...process.env,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`,
    WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY ?? 'wayland-0',
  };
}

async function detectWaylandOutput() {
  const { stdout } = await execFileAsync('wlr-randr', [], {
    timeout: 4_000,
    env: await waylandEnv(),
  });
  const match = /^(\S+)/m.exec(stdout);
  waylandOutput = match ? match[1] : null;
  return waylandOutput;
}

async function setWaylandPower(on) {
  const run = async (output) => {
    const args = on ? ['--output', output, '--on', '--scale', kioskScale] : ['--output', output, '--off'];
    await execFileAsync('wlr-randr', args, { timeout: 4_000, env: await waylandEnv() });
  };
  const output = waylandOutput ?? (await detectWaylandOutput());
  if (!output) throw new Error('no Wayland output found for wlr-randr');
  try {
    await run(output);
  } catch (error) {
    // Re-detect the output once in case cage restarted or the connector name changed.
    const next = await detectWaylandOutput();
    if (next && next !== output) {
      await run(next);
      return;
    }
    throw error;
  }
}

async function applyHardwareState(target, previous) {
  if (target === 'active') {
    let wokeFromOff = false;
    let brightnessRestored = false;
    if (offMode === 'wlr-randr' && previous === 'off') {
      // Restore brightness *before* re-enabling HDMI so the panel wakes straight into active brightness instead
      // of flashing dimmed/dark for ~0.5 s while DDC catches up. Active HDMI sync wakes the Waveshare out of
      // VCP 0xD6 = 4 on its own, so no redundant D6 = 1 round-trip is needed here.
      try {
        await setVcp('10', brightnessActive);
        brightnessRestored = true;
      } catch {
        // Fallback below for panels whose I2C bus only responds once HDMI is active again.
      }
      await setWaylandPower(true);
      wokeFromOff = true;
    } else if (offMode === 'wlr-randr' && previous === null) {
      try {
        // Recover if the daemon restarted while the output was disabled; ignore if cage is still starting at boot.
        await setWaylandPower(true);
      } catch {
        // Ignore at boot while cage has not opened its Wayland socket yet.
      }
      try {
        await setVcp('D6', 1);
      } catch {
        // Ignore on startup if panel does not accept VCP 0xD6 right away.
      }
    } else if (dpmsSupported && (previous === 'off' || previous === null)) {
      try {
        await setVcp('D6', 1);
        wokeFromOff = previous === 'off';
      } catch {
        // Ignore on startup if panel does not implement VCP 0xD6; brightness restore still runs below.
      }
    }
    if (!brightnessRestored) {
      try {
        await setVcp('10', brightnessActive);
      } catch (error) {
        if (!wokeFromOff) throw error;
        // Some panels need a brief moment after HDMI/DPMS wake before accepting VCP 0x10.
        await new Promise((resolve) => setTimeout(resolve, 400));
        await setVcp('10', brightnessActive);
      }
    }
    console.log(`kiosk-idle: display active (brightness ${brightnessActive})`);
    return;
  }

  if (target === 'dimmed') {
    await setVcp('10', brightnessDim);
    console.log(`kiosk-idle: display dimmed (brightness ${brightnessDim})`);
    return;
  }

  if (target === 'off') {
    if (offMode === 'wlr-randr') {
      // Lower backlight first (best-effort) so cutting HDMI causes no bright flash, disable the Wayland HDMI output
      // so the scaler sees no live sync signal, then request DDC/CI DPM Off immediately (best-effort).
      try {
        await setVcp('10', 0);
      } catch {
        // Cutting HDMI via wlr-randr is authoritative; ignore transient DDC errors.
      }
      await setWaylandPower(false);
      try {
        await setVcp('D6', 4);
      } catch {
        // Display still enters standby on loss of HDMI signal.
      }
      console.log('kiosk-idle: display off (wlr-randr)');
      return;
    }
    // Lower backlight to 0 first so displays that silently ignore VCP 0xD6 still go dark (paired with /panel's
    // pure-black wake shield), then request DDC/CI DPMS standby when enabled.
    await setVcp('10', 0);
    if (dpmsSupported) {
      try {
        await setVcp('D6', 4);
      } catch (error) {
        dpmsSupported = false;
        if (!dpmsFallbackLogged) {
          dpmsFallbackLogged = true;
          console.error(
            `kiosk-idle: DDC/CI DPMS (VCP 0xD6) failed (${error.code ?? 'error'}); staying on brightness 0`,
          );
        }
      }
    }
    console.log(`kiosk-idle: display off (${offMode})`);
  }
}

const controller = createIdleController({
  dimSeconds,
  offSeconds,
  applyState: applyHardwareState,
  onError: (error, target) => {
    console.error(`kiosk-idle: failed to apply state ${target} (${error.code ?? error.message ?? 'error'})`);
  },
});

// --- touchscreen /dev/input/event* watcher --------------------------------------------------------------------
// Uses `dd` over a pipe instead of `fs.createReadStream`: a blocking libuv threadpool read() on evdev hangs
// `process.exit()` on SIGTERM until systemd's 90 s kill timeout, whereas `dd`'s pipe uses epoll and dies in <20 ms.

const openReaders = new Map();
let lastActivePing = 0;

function onTouchData() {
  const now = Date.now();
  if (controller.state === 'active' && now - lastActivePing < ACTIVE_THROTTLE_MS) return;
  lastActivePing = now;
  controller.activity();
}

function scanInputDevices() {
  let content;
  try {
    content = readFileSync('/proc/bus/input/devices', 'utf8');
  } catch (error) {
    console.error(`kiosk-idle: cannot read /proc/bus/input/devices (${error.code ?? 'error'})`);
    return;
  }
  const paths = findTouchEventDevices(content, inputMatch);
  for (const devicePath of paths) {
    if (openReaders.has(devicePath)) continue;
    try {
      // 384 bytes = 16 x 24-byte amd64 input_event structs; evdev returns immediately on the first complete event.
      const reader = spawn('dd', [`if=${devicePath}`, 'bs=384', 'status=none'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      reader.stdout.on('data', onTouchData);
      reader.on('error', (error) => {
        console.error(`kiosk-idle: input reader ${devicePath} failed (${error.code ?? 'error'})`);
        openReaders.delete(devicePath);
      });
      reader.on('close', (code, signal) => {
        openReaders.delete(devicePath);
        if (!shuttingDown && signal !== 'SIGTERM') {
          console.error(`kiosk-idle: input reader ${devicePath} exited (code=${code ?? 'none'})`);
        }
      });
      openReaders.set(devicePath, reader);
      console.log(`kiosk-idle: watching touch input ${devicePath}`);
    } catch (error) {
      console.error(`kiosk-idle: cannot watch ${devicePath} (${error.code ?? 'error'})`);
    }
  }
}

// --- startup & clean shutdown ---------------------------------------------------------------------------------

let shuttingDown = false;
await detectBus();
scanInputDevices();
const rescanTimer = setInterval(() => {
  if (openReaders.size === 0) scanInputDevices();
}, RESCAN_MS);
rescanTimer.unref();

console.log(
  `kiosk-idle: started (dim after ${dimSeconds}s to ${brightnessDim}, off after +${offSeconds}s via ${offMode}, active ${brightnessActive})`,
);
await controller.start();

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(rescanTimer);
  for (const reader of openReaders.values()) reader.kill('SIGTERM');
  openReaders.clear();
  try {
    await controller.stop();
  } catch {
    // Best effort on exit.
  }
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
