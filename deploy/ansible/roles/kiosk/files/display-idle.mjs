// Display idle daemon for the server's touch display (role kiosk of the Ansible playbook, AP-45):
//
//   - Watches the touchscreen's Linux input event devices (`/dev/input/event*`, matched from /proc/bus/input/devices
//     by device name, never by-id) for touch activity.
//   - Watches printer reachability over the loopback kiosk proxy's live WebSocket (`/api/printer/live`, with ticket).
//   - After KIOSK_IDLE_DIM_SECONDS (default 30 s) without touch, dims the backlight to KIOSK_BRIGHTNESS_DIM (default
//     24, ~30 % of active brightness 80) over DDC/CI (`ddcutil`).
//   - After another KIOSK_IDLE_OFF_SECONDS (default 60 s, 90 s total) without touch:
//       * While the printer is reachable (on): enters `standby` — dims the backlight to KIOSK_BRIGHTNESS_STANDBY
//         (default 10, ~10 %) and leaves HDMI active so /panel shows the standby lockscreen image.
//       * While the printer is unreachable (off): turns the display `off` using KIOSK_OFF_MODE (`wlr-randr` by
//         default: brightness 0 -> `wlr-randr --off` -> VCP 0xD6 = 4).
//     If the printer turns off during `standby` or turns on during `off`, the display switches immediately.
//   - After KIOSK_IDLE_STANDBY_MAX_SECONDS (default 3600 s) in `standby`, turns the display `off` the same way even
//     though the printer is reachable (saves the backlight, avoids image retention of the static lockscreen); from
//     there only a touch or a wake event wakes it, printer reachability changes keep it off.
//   - Wake events (each switchable, all on by default): a print that turns `finished`, `failed` or `paused` (from the
//     live WebSocket's snapshots), a tag placed on the NFC reader (its `nfc` messages, `tag_placed`) and a new job in
//     the queue (`GET /api/queue` through the proxy every KIOSK_WAKE_QUEUE_POLL_SECONDS, only while the printer counts
//     as reachable) wake the display to active exactly like a touch, from every state; then the idle timers run as
//     usual. Transitions only (see `createWakeEventDetector`): a state that stays, the first snapshot after the
//     start and a reconnect that brings back the same state wake nothing.
//   - Keeps the Wayland output scale at KIOSK_OUTPUT_SCALE: checks `wlr-randr` every 15 s and on every wake to active and
//     re-applies the scale when an enabled output lost it (cage recreates the output at scale 1 after an HDMI
//     hotplug); never touches an output that is disabled.
//   - Keeps an `off` display off (wlr-randr mode): a restart of cage (a deploy, `systemctl restart bruno-kiosk`) or
//     an HDMI hotplug brings the output back enabled and the display lit while the daemon still counts it as off
//     (found 2026-12-19). So while settled `off` it checks `wlr-randr` every 15 s as well and runs the off sequence
//     once more when the output is enabled again – inside the controller's single flight, so a touch or a wake wins.
//   - Publishes its current state (`active` | `dimmed` | `standby` | `off`) to KIOSK_STATE_FILE (tmpfs) so the
//     kiosk proxy can push SSE updates to /panel (standby lockscreen + low-power mode while sleeping): a step down at
//     once, a wake out of `standby` or `off` only once the display has been switched on (`createIdleController`), so
//     the page never lies open on a display that is still dark.
//   - Any touch input (or a wake event) wakes the display straight back to KIOSK_BRIGHTNESS_ACTIVE.
//
// Environment variables (set by bruno-kiosk-idle.service):
//   KIOSK_IDLE_DIM_SECONDS    seconds until dim (default 30; 0 disables dim stage)
//   KIOSK_IDLE_OFF_SECONDS    additional seconds until standby/off (default 60; 0 disables stage 2)
//   KIOSK_IDLE_STANDBY_MAX_SECONDS  seconds in standby before the display turns off (default 3600; 0 = no limit)
//   KIOSK_BRIGHTNESS_ACTIVE   DDC/CI VCP 0x10 value when awake, 1..100 (default 80)
//   KIOSK_BRIGHTNESS_DIM      DDC/CI VCP 0x10 value when dimmed, 0..100 (default 24)
//   KIOSK_BRIGHTNESS_STANDBY  DDC/CI VCP 0x10 value in printer-on standby, 0..100 (default 10)
//   KIOSK_OFF_MODE            wlr-randr | ddc-dpms | ddc-zero (default wlr-randr)
//   KIOSK_IDLE_INPUT_MATCH    substring of the touchscreen name in /proc/bus/input/devices (default Waveshare)
//   KIOSK_OUTPUT_SCALE        Wayland output scale, restored on wake and after a hotplug (default 1)
//   KIOSK_PROXY_URL           loopback proxy URL for printer reachability (default http://127.0.0.1:8788; off disables)
//   KIOSK_STATE_FILE          tmpfs path for JSON state shared with proxy.mjs (default /run/bruno-kiosk-idle/state.json)
//   KIOSK_WAKE_ON_EVENTS      true | false: the whole wake-on-events feature (default true)
//   KIOSK_WAKE_ON_PRINT_FINISHED, KIOSK_WAKE_ON_PRINT_FAILED, KIOSK_WAKE_ON_PRINT_PAUSED, KIOSK_WAKE_ON_NFC_TAG,
//   KIOSK_WAKE_ON_NEW_JOB     true | false: one kind of wake event each (default true)
//   KIOSK_WAKE_QUEUE_POLL_SECONDS  seconds between two queue checks for a new job (default 15, at least 10)
//   KIOSK_HDMI_SETTLE_MS      after a switch out of `off`, ms until /panel hears of it (HDMI sync; default 1500)

import { execFile, spawn } from 'node:child_process';
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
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
  parseWakeSwitches,
} from './display-idle-lib.mjs';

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
const standbyMaxSeconds = intEnv('KIOSK_IDLE_STANDBY_MAX_SECONDS', 3600, 0, 604800);
const brightnessActive = intEnv('KIOSK_BRIGHTNESS_ACTIVE', 80, 1, 100);
const brightnessDim = intEnv('KIOSK_BRIGHTNESS_DIM', 24, 0, 100);
const brightnessStandby = intEnv('KIOSK_BRIGHTNESS_STANDBY', 10, 0, 100);
const offMode = (process.env.KIOSK_OFF_MODE ?? 'wlr-randr').trim();
const inputMatch = (process.env.KIOSK_IDLE_INPUT_MATCH ?? 'Waveshare').trim();
const kioskScale = (process.env.KIOSK_OUTPUT_SCALE ?? '1').trim();
const rawProxyUrl = (process.env.KIOSK_PROXY_URL ?? 'http://127.0.0.1:8788').trim();
const proxyUrl =
  rawProxyUrl === '' || rawProxyUrl.toLowerCase() === 'off' ? null : rawProxyUrl.replace(/\/+$/, '');
const stateFile = (process.env.KIOSK_STATE_FILE ?? '/run/bruno-kiosk-idle/state.json').trim() || null;
const wakeSwitches = parseWakeSwitches(process.env);
// Not faster than /panel's own queue refresh (10 s).
const queuePollSeconds = intEnv('KIOSK_WAKE_QUEUE_POLL_SECONDS', 15, 10, 3600);
// After the output comes back on, the picture needs the HDMI sync (about 1 s on the Waveshare): until then /panel
// stays dark, so that a touch on the still black screen only wakes it.
const hdmiSettleMs = intEnv('KIOSK_HDMI_SETTLE_MS', 1500, 0, 10000);

if (!['ddc-dpms', 'ddc-zero', 'wlr-randr'].includes(offMode)) {
  console.error(`kiosk-idle: unknown KIOSK_OFF_MODE "${offMode}" (expected wlr-randr, ddc-dpms or ddc-zero)`);
  process.exit(1);
}
for (const name of wakeSwitches.invalid) {
  console.error(`kiosk-idle: ${name} must be true or false`);
}
if (wakeSwitches.invalid.length > 0) process.exit(1);
// Without the proxy the helper sees neither the printer nor the queue: no event can wake the display.
const wakeKinds = proxyUrl ? wakeSwitches.enabled : [];
const wakeEvents = createWakeEventDetector({ enabled: wakeKinds });

const DDC_TIMEOUT_MS = 6_000;
const RESCAN_MS = 3_000;
const ACTIVE_THROTTLE_MS = 100;
const WS_SILENCE_MS = 65_000;
const WS_WATCHDOG_MS = 20_000;
const BRIDGE_OFFLINE_GRACE_MS = 15_000;
const SCALE_CHECK_MS = 15_000;

let cachedBus = null;
let dpmsSupported = offMode === 'ddc-dpms';
let dpmsFallbackLogged = false;
let waylandOutput = null;
let stateWriteErrorLogged = false;
let scaleCheckRunning = false;
let scaleErrorLogged = false;
let offCheckRunning = false;
// The Wayland socket as the display went off: a new one later means cage was restarted meanwhile.
let socketAtOff = null;
// "Output came back while off": once per occurrence, then at most every 10 minutes while it keeps coming back.
const offComeback = createOccurrenceLog({ quietMs: 600_000 });
// The off sequence's DDC steps that failed and were logged: each once, until it succeeds again.
const ddcOffWarned = new Set();

function writeStateFile(state) {
  if (!stateFile) return;
  const tmp = `${stateFile}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ state })}\n`, { mode: 0o644 });
    renameSync(tmp, stateFile);
    stateWriteErrorLogged = false;
  } catch (error) {
    if (!stateWriteErrorLogged) {
      stateWriteErrorLogged = true;
      console.error(`kiosk-idle: cannot write ${stateFile} (${error.code ?? 'error'})`);
    }
  }
}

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

// cage's Wayland socket (`{ ino, ctimeMs }`), or `null` when it is not there (cage down or restarting).
async function waylandSocket() {
  const env = await waylandEnv();
  try {
    const stat = statSync(`${env.XDG_RUNTIME_DIR}/${env.WAYLAND_DISPLAY}`);
    return { ino: stat.ino, ctimeMs: stat.ctimeMs };
  } catch {
    return null;
  }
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

// Re-applies KIOSK_OUTPUT_SCALE when the enabled output lost it (after an HDMI hotplug cage recreates the output at scale
// 1). Never touches a disabled output: in `off` (wlr-randr mode) the daemon disabled it on purpose.
async function ensureOutputScale(reason) {
  if (scaleCheckRunning) return;
  scaleCheckRunning = true;
  try {
    const env = await waylandEnv();
    const { stdout } = await execFileAsync('wlr-randr', [], { timeout: 4_000, env });
    const fix = findScaleCorrection(stdout, kioskScale, waylandOutput);
    scaleErrorLogged = false;
    if (!fix) return;
    await execFileAsync('wlr-randr', ['--output', fix.name, '--scale', kioskScale], { timeout: 4_000, env });
    waylandOutput = fix.name;
    console.log(
      `kiosk-idle: output ${fix.name} had scale ${fix.current}, restored ${kioskScale} (${reason})`,
    );
  } catch (error) {
    // At boot cage may not have its Wayland socket yet; log once until a check succeeds again.
    if (!scaleErrorLogged) {
      scaleErrorLogged = true;
      console.error(`kiosk-idle: output scale check failed (${error.code ?? error.message ?? 'error'})`);
    }
  } finally {
    scaleCheckRunning = false;
  }
}

async function wakeToBrightness(brightness, previous) {
  let wokeFromOff = false;
  let brightnessRestored = false;
  if (offMode === 'wlr-randr' && previous === 'off') {
    // Set target brightness *before* re-enabling HDMI so the panel wakes straight into that level without a ~0.5 s
    // dim/bright flash while DDC catches up. Active HDMI sync wakes the Waveshare out of VCP 0xD6 = 4 on its own.
    try {
      await setVcp('10', brightness);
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
      await setVcp('10', brightness);
    } catch (error) {
      if (!wokeFromOff) throw error;
      // Some panels need a brief moment after HDMI/DPMS wake before accepting VCP 0x10.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await setVcp('10', brightness);
    }
  }
}

// A DDC step of the off sequence, best-effort: cutting HDMI is what darkens the display (the Waveshare sleeps on the
// lost signal and ignores VCP 0xD6 = 4, reading back `On`). A failure is logged once at warn, until the step succeeds.
async function offSequenceDdc(code, value, what) {
  try {
    await setVcp(code, value);
    ddcOffWarned.delete(code);
  } catch (error) {
    if (!ddcOffWarned.has(code)) {
      ddcOffWarned.add(code);
      console.warn(
        `kiosk-idle: ${what} failed in the off sequence (${error.code ?? error.message ?? 'error'}); the display still sleeps on the lost HDMI signal`,
      );
    }
  }
}

// The off sequence of wlr-randr mode: the backlight down first (no bright flash as HDMI goes), the Wayland output off
// (the scaler loses the sync signal and sleeps), then DDC/CI DPM Off.
async function switchOutputOff() {
  await offSequenceDdc('10', 0, 'brightness 0 (VCP 0x10)');
  await setWaylandPower(false);
  socketAtOff = await waylandSocket();
  await offSequenceDdc('D6', 4, 'DPM off (VCP 0xD6 = 4)');
}

// While the display is settled `off` (wlr-randr mode): when the output is enabled again – cage restarted, an HDMI
// hotplug –, the off sequence once more, inside the controller's single flight (a touch or a wake always wins).
async function ensureOutputStaysOff() {
  if (offCheckRunning) return;
  offCheckRunning = true;
  try {
    let stdout;
    try {
      ({ stdout } = await execFileAsync('wlr-randr', [], { timeout: 4_000, env: await waylandEnv() }));
    } catch {
      // cage down or restarting: nothing is lit without it; the next check looks again.
      return;
    }
    const name = findReenabledOutput(stdout, waylandOutput);
    if (name === null) {
      offComeback.cleared();
      return;
    }
    const reason = comebackReason(socketAtOff, await waylandSocket());
    const run = controller.reassertOff(async () => {
      waylandOutput = name;
      await switchOutputOff();
    });
    if (run === null) return; // a wake came first
    const why = reason ? ` (${reason})` : '';
    try {
      await run;
      if (offComeback.occurred())
        console.log(`kiosk-idle: output came back while off – switched off again${why}`);
    } catch (error) {
      if (offComeback.occurred()) {
        console.error(
          `kiosk-idle: output came back while off – switching it off again failed${why} (${error.code ?? error.message ?? 'error'})`,
        );
      }
    }
  } finally {
    offCheckRunning = false;
  }
}

function offReason() {
  return controller.standbyExpired ? `, standby limit of ${standbyMaxSeconds}s reached` : '';
}

async function applyHardwareState(target, previous) {
  if (target === 'active') {
    await wakeToBrightness(brightnessActive, previous);
    console.log(`kiosk-idle: display active (brightness ${brightnessActive})`);
    await ensureOutputScale('wake');
    return;
  }

  if (target === 'dimmed') {
    await setVcp('10', brightnessDim);
    console.log(`kiosk-idle: display dimmed (brightness ${brightnessDim})`);
    return;
  }

  if (target === 'standby') {
    await wakeToBrightness(brightnessStandby, previous);
    console.log(`kiosk-idle: display standby (brightness ${brightnessStandby})`);
    return;
  }

  if (target === 'off') {
    if (offMode === 'wlr-randr') {
      await switchOutputOff();
      console.log(`kiosk-idle: display off (wlr-randr${offReason()})`);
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
    console.log(`kiosk-idle: display off (${offMode}${offReason()})`);
  }
}

const controller = createIdleController({
  dimSeconds,
  offSeconds,
  standbyMaxSeconds,
  offSettleMs: hdmiSettleMs,
  applyState: applyHardwareState,
  onStateChange: (state) => {
    writeStateFile(state);
  },
  onError: (error, target) => {
    console.error(`kiosk-idle: failed to apply state ${target} (${error.code ?? error.message ?? 'error'})`);
  },
});

// --- printer reachability watcher (over loopback kiosk proxy WebSocket) ---------------------------------------
// Keeps the display in 10 % standby lockscreen while the printer is reachable and turns the display off once the
// printer is off/unreachable. Uses the bridge's existing push WebSocket (1 tiny heartbeat / 30 s when idle).

const printerFeed = {
  socket: null,
  attempt: 0,
  lastMessage: 0,
  retryTimer: null,
  graceTimer: null,
  watchdogTimer: null,
  lastLoggedReachable: null,
};

// A wake event (see createWakeEventDetector): the same wake as a touch, so waking from `off` goes the touch's way
// (brightness first, then the output on with its scale, then the scale check).
function wakeOnEvent(kind) {
  const state = controller.state;
  // One wake per kind in 10 minutes: an event inside that time does nothing, and is not logged either.
  if (controller.wake(kind)) console.log(`kiosk-idle: wake on ${kind} (display was ${state})`);
}

function updatePrinterReachable(reachable) {
  const next = Boolean(reachable);
  if (printerFeed.lastLoggedReachable !== next) {
    printerFeed.lastLoggedReachable = next;
    console.log(`kiosk-idle: printer ${next ? 'reachable (standby mode)' : 'unreachable (off mode)'}`);
  }
  controller.setPrinterReachable(next);
}

function clearOfflineGrace() {
  if (printerFeed.graceTimer !== null) {
    clearTimeout(printerFeed.graceTimer);
    printerFeed.graceTimer = null;
  }
}

function armOfflineGrace() {
  if (printerFeed.graceTimer !== null || shuttingDown) return;
  // Brief bridge restarts should not bounce the display off; only fall back to unreachable after 15 s.
  printerFeed.graceTimer = setTimeout(() => {
    printerFeed.graceTimer = null;
    if (!shuttingDown) updatePrinterReachable(false);
  }, BRIDGE_OFFLINE_GRACE_MS);
  printerFeed.graceTimer.unref();
}

function schedulePrinterReconnect() {
  if (!proxyUrl || shuttingDown || printerFeed.retryTimer !== null) return;
  const delay = Math.min(30_000, 2_000 * 2 ** Math.min(printerFeed.attempt, 4));
  printerFeed.attempt += 1;
  printerFeed.retryTimer = setTimeout(() => {
    printerFeed.retryTimer = null;
    void connectPrinterFeed();
  }, delay);
  printerFeed.retryTimer.unref();
}

function printerFeedDown() {
  const socket = printerFeed.socket;
  printerFeed.socket = null;
  if (socket) {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try {
      socket.close();
    } catch {
      // Ignore close errors on an already closed socket.
    }
  }
  if (shuttingDown) return;
  armOfflineGrace();
  schedulePrinterReconnect();
}

async function connectPrinterFeed() {
  if (!proxyUrl || shuttingDown || printerFeed.socket) return;
  let ticket;
  try {
    const res = await fetch(`${proxyUrl}/api/printer/live/ticket`, {
      method: 'POST',
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (typeof body?.ticket !== 'string' || !body.ticket) throw new Error('missing ticket');
    ticket = body.ticket;
  } catch {
    printerFeedDown();
    return;
  }
  if (shuttingDown) return;

  const wsUrl = new URL('/api/printer/live', proxyUrl);
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.search = new URLSearchParams({ ticket }).toString();

  const socket = new WebSocket(wsUrl);
  printerFeed.socket = socket;
  printerFeed.lastMessage = Date.now();
  socket.onmessage = (event) => {
    printerFeed.lastMessage = Date.now();
    printerFeed.attempt = 0;
    clearOfflineGrace();
    if (typeof event.data !== 'string') return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    // Wake events first, then the reachability of a snapshot (see dispatchLiveMessage).
    dispatchLiveMessage(message, wakeEvents, { wake: wakeOnEvent, reachable: updatePrinterReachable });
  };
  socket.onerror = () => {};
  socket.onclose = () => printerFeedDown();
}

function stopPrinterFeed() {
  clearOfflineGrace();
  if (printerFeed.retryTimer !== null) {
    clearTimeout(printerFeed.retryTimer);
    printerFeed.retryTimer = null;
  }
  if (printerFeed.watchdogTimer !== null) {
    clearInterval(printerFeed.watchdogTimer);
    printerFeed.watchdogTimer = null;
  }
  const socket = printerFeed.socket;
  printerFeed.socket = null;
  if (socket) {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try {
      socket.close();
    } catch {
      // Ignore close errors during shutdown.
    }
  }
}

// --- new jobs in the queue (over the loopback kiosk proxy) ----------------------------------------------------
// The live WebSocket says nothing about the queue, so the helper asks `GET /api/queue` every
// KIOSK_WAKE_QUEUE_POLL_SECONDS, only while the printer counts as reachable (none while it is off); a job that
// arrived meanwhile wakes the display at the first check after the printer is back (the detector keeps its baseline).

const queueFeed = { timer: null, inFlight: false, errorLogged: false };

async function checkQueue() {
  if (queueFeed.inFlight || shuttingDown || !controller.printerReachable) return;
  queueFeed.inFlight = true;
  try {
    const res = await fetch(`${proxyUrl}/api/queue`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    queueFeed.errorLogged = false;
    if (shuttingDown) return;
    for (const kind of wakeEvents.queue(body)) wakeOnEvent(kind);
  } catch (error) {
    // Log once until a check succeeds again (the bridge may be restarting).
    if (!queueFeed.errorLogged) {
      queueFeed.errorLogged = true;
      console.error(`kiosk-idle: queue check failed (${error.code ?? error.message ?? 'error'})`);
    }
  } finally {
    queueFeed.inFlight = false;
  }
}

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
// Kept referenced on purpose: it holds the daemon alive until SIGTERM. With every timer unref'd, a dropped WebSocket
// while no touch reader runs (touchscreen unplugged) left Node nothing to wait for: it exited, systemd restarted it,
// and the restart woke the display.
const rescanTimer = setInterval(() => {
  if (openReaders.size === 0) scanInputDevices();
}, RESCAN_MS);
// Only while the display is settled: the scale while the output is on, and that it stays off while `off` (a cage
// restart or a hotplug enables it again); never races a wake or an `off` in flight.
const scaleTimer = setInterval(() => {
  const settled = {
    offMode,
    state: controller.state,
    appliedState: controller.appliedState,
    busy: controller.busy,
  };
  if (controller.state !== 'off') offComeback.cleared();
  if (controller.state !== 'off' && controller.appliedState === controller.state) {
    void ensureOutputScale('check');
  } else if (offRecheckDue(settled)) {
    void ensureOutputStaysOff();
  }
}, SCALE_CHECK_MS);
scaleTimer.unref();

const wakeSummary =
  wakeKinds.length === 0
    ? 'none'
    : `${wakeKinds.join(', ')}${wakeKinds.includes('new_job') ? `, queue every ${queuePollSeconds}s` : ''}`;
console.log(
  `kiosk-idle: started (dim after ${dimSeconds}s to ${brightnessDim}, standby ${brightnessStandby} / off after +${offSeconds}s via ${offMode}, standby limit ${standbyMaxSeconds || 'none'}${standbyMaxSeconds ? 's' : ''}, scale ${kioskScale}, active ${brightnessActive}; wake on touch and events: ${wakeSummary})`,
);
await controller.start();

if (proxyUrl) {
  void connectPrinterFeed();
  printerFeed.watchdogTimer = setInterval(() => {
    if (printerFeed.socket && Date.now() - printerFeed.lastMessage > WS_SILENCE_MS) {
      printerFeedDown();
    }
  }, WS_WATCHDOG_MS);
  printerFeed.watchdogTimer.unref();
  if (wakeKinds.includes('new_job')) {
    queueFeed.timer = setInterval(() => void checkQueue(), queuePollSeconds * 1000);
    queueFeed.timer.unref();
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(rescanTimer);
  clearInterval(scaleTimer);
  if (queueFeed.timer !== null) clearInterval(queueFeed.timer);
  stopPrinterFeed();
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
