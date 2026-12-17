// Display idle daemon for the server's touch display (role kiosk of the Ansible playbook, AP-45):
//
//   - Watches the touchscreen's Linux input event devices (`/dev/input/event*`, matched from /proc/bus/input/devices
//     by device name, never by-id) for touch activity.
//   - After KIOSK_IDLE_DIM_SECONDS (default 30 s) without touch, dims the backlight to KIOSK_BRIGHTNESS_DIM (default
//     24, ~30 % of active brightness 80) over DDC/CI (`ddcutil`).
//   - After another KIOSK_IDLE_OFF_SECONDS (default 60 s, 90 s total) without touch, turns the display off using
//     KIOSK_OFF_MODE:
//       * `ddc-dpms` (default): tries DDC/CI DPMS standby (`setvcp D6 4`); if the display firmware rejects VCP 0xD6,
//         automatically falls back to minimum backlight (`setvcp 10 0`, paired with /panel's pure-black wake shield).
//       * `ddc-zero`: sets backlight to 0 (`setvcp 10 0`).
//       * `wlr-randr`: switches the Wayland HDMI output off/on (`wlr-randr --output <name> --off / --on --scale`).
//   - Any touch input wakes the display back to KIOSK_BRIGHTNESS_ACTIVE immediately.
//
// Environment variables (set by bonzai-kiosk-idle.service):
//   KIOSK_IDLE_DIM_SECONDS   seconds until dim (default 30; 0 disables dim stage)
//   KIOSK_IDLE_OFF_SECONDS   additional seconds until off (default 60; 0 disables off stage)
//   KIOSK_BRIGHTNESS_ACTIVE  DDC/CI VCP 0x10 value when awake, 1..100 (default 80)
//   KIOSK_BRIGHTNESS_DIM     DDC/CI VCP 0x10 value when dimmed, 0..100 (default 24)
//   KIOSK_OFF_MODE           ddc-dpms | ddc-zero | wlr-randr (default ddc-dpms)
//   KIOSK_IDLE_INPUT_MATCH   substring of the touchscreen name in /proc/bus/input/devices (default Waveshare)
//   KIOSK_SCALE              Wayland output scale restored in wlr-randr mode (default 1.5)

import { execFile } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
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
const offMode = (process.env.KIOSK_OFF_MODE ?? 'ddc-dpms').trim();
const inputMatch = (process.env.KIOSK_IDLE_INPUT_MATCH ?? 'Waveshare').trim();
const kioskScale = (process.env.KIOSK_SCALE ?? '1.5').trim();

if (!['ddc-dpms', 'ddc-zero', 'wlr-randr'].includes(offMode)) {
  console.error(`kiosk-idle: unknown KIOSK_OFF_MODE "${offMode}" (expected ddc-dpms, ddc-zero or wlr-randr)`);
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
    const { stdout } = await execFileAsync('ddcutil', ['detect', '--terse'], { timeout: 8_000 });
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
    args.push('--noverify', '--sleep-multiplier', '0.4', 'setvcp', code, String(value));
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
  const output = waylandOutput ?? (await detectWaylandOutput());
  if (!output) throw new Error('no Wayland output found for wlr-randr');
  const args = on ? ['--output', output, '--on', '--scale', kioskScale] : ['--output', output, '--off'];
  await execFileAsync('wlr-randr', args, { timeout: 4_000, env: await waylandEnv() });
}

async function applyHardwareState(target, previous) {
  if (target === 'active') {
    let wokeFromDpms = false;
    if (offMode === 'wlr-randr' && previous === 'off') {
      await setWaylandPower(true);
    } else if (dpmsSupported && (previous === 'off' || previous === null)) {
      try {
        await setVcp('D6', 1);
        wokeFromDpms = previous === 'off';
      } catch {
        // Ignore on startup if panel does not implement VCP 0xD6; brightness restore still runs below.
      }
    }
    try {
      await setVcp('10', brightnessActive);
    } catch (error) {
      if (!wokeFromDpms) throw error;
      // Some panels need a brief moment after DPMS wake (D6 1) before accepting VCP 0x10.
      await new Promise((resolve) => setTimeout(resolve, 350));
      await setVcp('10', brightnessActive);
    }
    return;
  }

  if (target === 'dimmed') {
    await setVcp('10', brightnessDim);
    return;
  }

  if (target === 'off') {
    if (offMode === 'wlr-randr') {
      await setWaylandPower(false);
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

const openStreams = new Map();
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
    if (openStreams.has(devicePath)) continue;
    try {
      const stream = createReadStream(devicePath, { highWaterMark: 24 * 16 });
      stream.on('data', onTouchData);
      stream.on('error', (error) => {
        console.error(`kiosk-idle: input stream ${devicePath} closed (${error.code ?? 'error'})`);
        openStreams.delete(devicePath);
        stream.destroy();
      });
      stream.on('close', () => {
        openStreams.delete(devicePath);
      });
      openStreams.set(devicePath, stream);
      console.log(`kiosk-idle: watching touch input ${devicePath}`);
    } catch (error) {
      console.error(`kiosk-idle: cannot open ${devicePath} (${error.code ?? 'error'})`);
    }
  }
}

// --- startup & clean shutdown ---------------------------------------------------------------------------------

await detectBus();
scanInputDevices();
const rescanTimer = setInterval(() => {
  if (openStreams.size === 0) scanInputDevices();
}, RESCAN_MS);
rescanTimer.unref();

console.log(
  `kiosk-idle: started (dim after ${dimSeconds}s to ${brightnessDim}, off after +${offSeconds}s via ${offMode}, active ${brightnessActive})`,
);
await controller.start();

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(rescanTimer);
  for (const stream of openStreams.values()) stream.destroy();
  openStreams.clear();
  try {
    await controller.stop();
  } catch {
    // Best effort on exit.
  }
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
