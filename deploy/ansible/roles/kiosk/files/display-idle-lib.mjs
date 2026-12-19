// Pure logic for the kiosk display idle daemon (deploy/ansible/roles/kiosk/files/display-idle.mjs):
//   - Two-stage printer-aware idle state machine: active -> dimmed (after dimSeconds, default 30 s) -> standby
//     (when the printer is reachable: dim ~10 % with standby image) or off (when the printer is off/unreachable);
//     printer reachability transitions while idle switch directly between standby and off, and any touch input (or
//     a wake event, `wake()`) wakes immediately back to active. After standbyMaxSeconds (default 3600 s; 0 = no
//     limit) in standby the display goes `off` even while the printer is reachable (backlight and image retention);
//     from there only a touch or a wake event wakes it, a printer reachability change never brings the standby image
//     back.
//   - Single-flight desired-state applicator so concurrent DDC/CI calls never overlap on the I2C bus and a touch
//     during a dim transition wins immediately.
//   - What it tells /panel (`onStateChange`, through the state file and the proxy's SSE): a step down at once, so the
//     page covers itself before the display goes dark; a step up (a wake out of `standby` or `off`, and `off` ->
//     `standby`) only once the attempt to switch the display has ended. Until then the page stays behind its standby
//     shield or black, so a touch on a display that is still dark only wakes it and never reaches a control – above
//     all after a wake event, which no touch of the person announced.
//   - Wake events (`createWakeEventDetector`): a print that finishes, fails or pauses, a tag a person placed on the
//     NFC reader and a new job in the queue wake the display like a touch. Transitions only, never levels: the
//     detector compares each message with the last one it knew, so a state that stays wakes nothing, and the first
//     state it learns (helper start) is only a baseline. One wake per kind in 10 minutes (`wake(kind)`), and an event
//     never clears the standby limit: a flaky or flapping source cannot keep the display on. The switches come from
//     the environment (`parseWakeSwitches`).
//   - Parsers for /proc/bus/input/devices (matching the touch panel by name, never by-id), `ddcutil detect --terse`
//     and `wlr-randr` (output enabled state and scale, so the daemon can restore the scale after a display hotplug).
//
// Zero dependencies and no I/O so Vitest can test every transition and parser directly (test/kiosk-idle.test.ts).

/**
 * Parses `/proc/bus/input/devices` into structured device records and returns the `/dev/input/eventN` paths of
 * matching touch devices. Prefers devices whose `Name` contains `nameMatch` (case-insensitive, default `Waveshare`);
 * if none match, falls back to any event device advertising absolute touch axes (`ABS` non-zero) with `eventN`.
 */
export function findTouchEventDevices(procContent, nameMatch = 'Waveshare') {
  const blocks = String(procContent ?? '')
    .split(/\r?\n\r?\n+/)
    .map((block) => block.trim())
    .filter(Boolean);

  const devices = [];
  for (const block of blocks) {
    let name = '';
    let handlers = '';
    let abs = '';
    let key = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('N: Name=')) {
        name = line.slice('N: Name='.length).replace(/^"(.*)"$/, '$1');
      } else if (line.startsWith('H: Handlers=')) {
        handlers = line.slice('H: Handlers='.length);
      } else if (line.startsWith('B: ABS=')) {
        abs = line.slice('B: ABS='.length).trim();
      } else if (line.startsWith('B: KEY=')) {
        key = line.slice('B: KEY='.length).trim();
      }
    }
    const events = [...handlers.matchAll(/\bevent(\d+)\b/g)].map((m) => `/dev/input/event${m[1]}`);
    if (events.length === 0) continue;
    devices.push({ name, handlers, abs, key, events });
  }

  const needle = String(nameMatch ?? '')
    .trim()
    .toLowerCase();
  if (needle) {
    const matched = devices.filter((d) => d.name.toLowerCase().includes(needle)).flatMap((d) => d.events);
    if (matched.length > 0) return [...new Set(matched)];
  }

  // Fallback when the panel reports a different USB product string: any event device with ABS coordinates and
  // non-zero KEY bitmask (typical of hid-multitouch / touchscreen panels, excluding plain keyboards and power keys).
  const isNonZeroHex = (hex) => /[1-9a-f]/i.test(hex);
  const fallback = devices
    .filter((d) => isNonZeroHex(d.abs) && (isNonZeroHex(d.key) || /\bmouse\d+\b/.test(d.handlers)))
    .flatMap((d) => d.events);
  return [...new Set(fallback)];
}

/**
 * Parses `ddcutil detect --terse` output and returns the I2C bus number (e.g. `4` for `/dev/i2c-4`) for the display,
 * preferring one whose Monitor line matches `preferMonitor` (case-insensitive, default `WaveShare`), or `null` if
 * no DDC/CI display is found.
 */
export function parseDdcBus(terseOutput, preferMonitor = 'WaveShare') {
  const blocks = String(terseOutput ?? '')
    .split(/\r?\n\r?\n+/)
    .map((block) => block.trim())
    .filter(Boolean);

  const displays = [];
  for (const block of blocks) {
    if (!/^Display\s+\d+/i.test(block)) continue;
    const busMatch = /I2C bus:\s*\/dev\/i2c-(\d+)/i.exec(block);
    if (!busMatch) continue;
    const monitorMatch = /Monitor:\s*(.+)/i.exec(block);
    displays.push({
      bus: Number(busMatch[1]),
      monitor: monitorMatch ? monitorMatch[1].trim() : '',
    });
  }

  if (displays.length === 0) return null;
  const needle = String(preferMonitor ?? '')
    .trim()
    .toLowerCase();
  if (needle) {
    const preferred = displays.find((d) => d.monitor.toLowerCase().includes(needle));
    if (preferred) return preferred.bus;
  }
  return displays[0].bus;
}

/**
 * Parses the human-readable output of `wlr-randr` (no arguments) into `{ name, enabled, scale }` records, one per
 * output. `scale` is `null` when the output prints no `Scale:` line (wlr-randr omits it for disabled outputs).
 */
export function parseWlrRandrOutputs(stdout) {
  const outputs = [];
  let current = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (line.trim() === '') continue;
    if (!/^\s/.test(line)) {
      current = { name: line.trim().split(/\s+/)[0], enabled: true, scale: null };
      outputs.push(current);
      continue;
    }
    if (!current) continue;
    const enabled = /^\s+Enabled:\s*(\S+)/.exec(line);
    if (enabled) {
      current.enabled = enabled[1].toLowerCase() === 'yes';
      continue;
    }
    const scale = /^\s+Scale:\s*([0-9.]+)/.exec(line);
    if (scale) {
      const value = Number(scale[1]);
      current.scale = Number.isFinite(value) ? value : null;
    }
  }
  return outputs;
}

/**
 * Decides whether the kiosk output lost its scale (cage recreates an output at scale 1 after a hotplug). Picks the
 * output named `preferredOutput` when wlr-randr lists it, else the first enabled output. Returns
 * `{ name, current }` when that output is enabled and its scale differs from `wantedScale`, else `null` (a disabled
 * output is never touched: the idle daemon disables it on purpose in `off`).
 */
export function findScaleCorrection(stdout, wantedScale, preferredOutput = null) {
  const wanted = Number(wantedScale);
  if (!Number.isFinite(wanted) || wanted <= 0) return null;
  const outputs = parseWlrRandrOutputs(stdout);
  const target =
    (preferredOutput ? outputs.find((o) => o.name === preferredOutput) : undefined) ??
    outputs.find((o) => o.enabled);
  if (!target || !target.enabled || target.scale === null) return null;
  if (Math.abs(target.scale - wanted) < 0.001) return null;
  return { name: target.name, current: target.scale };
}

/**
 * The kiosk output enabled again while the daemon holds the display `off` (wlr-randr mode): a restart of cage
 * (`systemctl restart bruno-kiosk`, a deploy) or an HDMI hotplug recreates the output enabled, and the display lights
 * up although the daemon still counts it as off. Looks at the output named `preferredOutput` when `wlr-randr` lists
 * it, else the first enabled output; returns its name when it is enabled, else `null`.
 */
export function findReenabledOutput(stdout, preferredOutput = null) {
  const outputs = parseWlrRandrOutputs(stdout);
  const target =
    (preferredOutput ? outputs.find((o) => o.name === preferredOutput) : undefined) ??
    outputs.find((o) => o.enabled);
  return target?.enabled ? target.name : null;
}

/**
 * Whether the daemon looks after a display it holds `off`: only in `wlr-randr` mode (the other modes keep the output
 * on), only while the controller has settled in `off` – desired and applied – and no transition is in flight, so a
 * touch or a wake event always wins.
 */
export function offRecheckDue({ offMode, state, appliedState, busy }) {
  return offMode === 'wlr-randr' && state === 'off' && appliedState === 'off' && !busy;
}

/**
 * Why the output came back while off, from the Wayland socket (`{ ino, ctimeMs }`) when the display went off and now:
 * a new socket means cage was restarted (a deploy, `systemctl restart bruno-kiosk`); the same socket, that the output
 * was enabled again under the running cage (an HDMI hotplug, or another client); `null` when either is unknown.
 */
export function comebackReason(socketAtOff, socketNow) {
  if (!socketAtOff || !socketNow) return null;
  return socketAtOff.ino !== socketNow.ino || socketAtOff.ctimeMs !== socketNow.ctimeMs
    ? 'cage restarted'
    : 'output enabled again under the running cage, e.g. an HDMI hotplug';
}

/**
 * A condition that may recur, logged once per occurrence: `occurred()` says whether to log it now – at its first
 * check, then while it keeps recurring at most every `quietMs` (10 min) –, `cleared()` ends the occurrence (the
 * next one logs at once again).
 */
export function createOccurrenceLog({ quietMs = 600_000, nowMs = Date.now } = {}) {
  let lastLogged = null;
  return {
    occurred() {
      const at = nowMs();
      if (lastLogged !== null && at - lastLogged < quietMs) return false;
      lastLogged = at;
      return true;
    },
    cleared() {
      lastLogged = null;
    },
  };
}

/**
 * How much of /panel a power state shows: nothing (`off`, black), the standby shield (`standby`), the page
 * (`dimmed`, `active`). The controller tells the page of a state that shows more only once the display shows it.
 */
const SIGHT = Object.freeze({ off: 0, standby: 1, dimmed: 2, active: 2 });

/**
 * Two-stage printer-aware display idle controller (`active` -> `dimmed` -> `standby` | `off`) with single-flight
 * serialized hardware transitions so overlapping I2C/DDC commands never race and a touch during any transition
 * always wins.
 */
export function createIdleController({
  dimSeconds = 30,
  offSeconds = 60,
  standbyMaxSeconds = 0,
  initialPrinterReachable = false,
  applyState,
  onStateChange = () => {},
  onError = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  // After a switch out of `off` the picture comes later than the call returns (`wlr-randr --on` returns before the
  // HDMI sync): the page hears of it only this much later. 0 (the default here) tells it at once; the daemon passes
  // KIOSK_HDMI_SETTLE_MS.
  offSettleMs = 0,
  // One event wake per kind in this time: an event of a kind that woke the display less long ago neither wakes it
  // nor restarts its dim timer, so a flaky or flapping source cannot keep the display on.
  eventWindowMs = 600_000,
  nowMs = Date.now,
}) {
  let desired = 'active';
  let applied = null;
  let printerReachable = Boolean(initialPrinterReachable);
  let running = false;
  let stopped = false;
  // Set when applyState failed: the pump stops instead of tight-looping on a broken bus, `applied` keeps the last
  // state that really reached the display, and the next touch or stage change tries again.
  let stalled = false;
  let timer = null;
  // Set when `off` was reached because standby lasted standbyMaxSeconds: printer changes and event wakes then keep
  // the display off (after an event wake it dims and goes `off` again, no standby image); only a touch clears it.
  let standbyExpired = false;
  // When the standby limit runs out: set at the first entry into standby after a touch (or after the printer came
  // back), kept across event wakes – so events that wake the display again and again never extend the standby image.
  let standbyDeadline = null;
  // When an event of each kind last woke the display (`eventWindowMs`).
  const lastEventWake = new Map();
  let drainPromise = Promise.resolve();
  // The state last told to the page (`onStateChange`); `null` before the start.
  let announced = null;

  const announce = (state) => {
    if (announced === state) return;
    announced = state;
    onStateChange(state);
  };
  // Tells the page of a new desired state: one that shows less (`SIGHT`) at once, so the page covers itself before
  // the display goes dark; one that shows more only once the display has been switched to it (`pump`).
  const tell = (next) => {
    if (announced === null || SIGHT[next] <= SIGHT[announced]) announce(next);
  };

  // Past the standby limit (also when it ran out while an event had the display awake) the deep idle state is `off`.
  const deepIdleState = () => {
    if (!printerReachable || standbyExpired) return 'off';
    if (standbyMaxSeconds > 0 && standbyDeadline !== null && nowMs() >= standbyDeadline) {
      standbyExpired = true;
      return 'off';
    }
    return 'standby';
  };

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const scheduleNext = () => {
    clearPendingTimer();
    if (stopped) return;
    if (desired === 'active' && dimSeconds > 0) {
      timer = setTimer(() => {
        timer = null;
        transitionTo('dimmed');
      }, dimSeconds * 1000);
    } else if (desired === 'dimmed' && offSeconds > 0) {
      timer = setTimer(() => {
        timer = null;
        transitionTo(deepIdleState());
      }, offSeconds * 1000);
    } else if (desired === 'active' && dimSeconds <= 0 && offSeconds > 0) {
      timer = setTimer(() => {
        timer = null;
        transitionTo(deepIdleState());
      }, offSeconds * 1000);
    } else if (desired === 'standby' && standbyMaxSeconds > 0) {
      standbyDeadline ??= nowMs() + standbyMaxSeconds * 1000;
      timer = setTimer(
        () => {
          timer = null;
          standbyExpired = true;
          transitionTo('off');
        },
        Math.max(0, standbyDeadline - nowMs()),
      );
    }
  };

  const pump = () => {
    if (running) return drainPromise;
    running = true;
    drainPromise = (async () => {
      try {
        while (applied !== desired && !stalled) {
          const target = desired;
          const prev = applied;
          try {
            await applyState(target, prev);
            applied = target;
          } catch (error) {
            onError(error, target);
            stalled = true;
          }
          // Out of `off` the picture comes after the call returns (HDMI sync): wait before the page hears of it.
          if (prev === 'off' && target !== 'off' && offSettleMs > 0 && !stopped) {
            await new Promise((resolve) => setTimer(resolve, offSettleMs));
          }
          // A state that shows more is told once the attempt to switch the display to it has ended, also when it
          // failed: a broken bus must not keep the page black on a display that may be lit (the next touch tries
          // again). A state no longer desired is not told.
          if (desired === target) announce(target);
        }
      } finally {
        running = false;
      }
    })();
    return drainPromise;
  };

  const transitionTo = (next) => {
    if (stopped) return;
    desired = next;
    stalled = false;
    tell(desired);
    scheduleNext();
    void pump();
  };

  // A touch or a wake event: back to active and the idle timers from the start. Only a touch clears the standby limit.
  const wakeToActive = (byTouch) => {
    if (stopped) return;
    if (byTouch) {
      standbyExpired = false;
      standbyDeadline = null;
    }
    const changed = desired !== 'active';
    const retry = applied !== desired;
    if (changed || retry) {
      // Wake, or retry a wake (or dim) that failed: a touch on a dark screen must always reach the display.
      desired = 'active';
      stalled = false;
      // From `dimmed` the page is in sight already: told at once. Out of `standby` or `off` the display may still be
      // dark: told once it has been switched on (`pump`), so the page stays covered meanwhile.
      tell('active');
      scheduleNext();
      void pump();
    } else {
      scheduleNext();
    }
  };

  return {
    get state() {
      return desired;
    },
    get appliedState() {
      return applied;
    },
    get printerReachable() {
      return printerReachable;
    },
    /** True while `off` was reached through the standby time limit (a wake event wakes from it; only a touch clears it). */
    get standbyExpired() {
      return standbyExpired;
    },
    /** Start the controller and ensure the display comes up active. */
    start() {
      stopped = false;
      desired = 'active';
      applied = null;
      stalled = false;
      standbyExpired = false;
      standbyDeadline = null;
      lastEventWake.clear();
      announced = null;
      announce(desired);
      scheduleNext();
      return pump();
    },
    /** Called on every touch event: wakes immediately if dimmed/standby/off and restarts the idle timer. */
    activity() {
      wakeToActive(true);
    },
    /**
     * Called for a wake event of `kind` (a print finished, failed or paused, a placed NFC tag, a new job; see
     * `createWakeEventDetector`): wakes like a touch, from every state including `off` after the standby limit, and
     * restarts the idle timers – but once per kind in `eventWindowMs` (10 min): an event of a kind that woke the
     * display less long ago does nothing at all. It never clears the standby limit: a display that went `off` by it
     * dims and goes `off` again, and the limit counts on from the first standby after the last touch. Returns
     * whether it woke the display (or restarted its timers).
     */
    wake(kind = 'event') {
      if (stopped) return false;
      const at = nowMs();
      const last = lastEventWake.get(kind);
      if (last !== undefined && at - last < eventWindowMs) return false;
      lastEventWake.set(kind, at);
      wakeToActive(false);
      return true;
    },
    /**
     * Updates whether the printer is currently reachable. When already past stage 2 (`standby` or `off`), switches
     * immediately between the dimmed standby lockscreen and display-off; after the standby time limit the display
     * stays off until a touch or a wake event.
     */
    setPrinterReachable(reachable) {
      const next = Boolean(reachable);
      if (next === printerReachable) return;
      printerReachable = next;
      if (stopped) return;
      // Off with the printer: the next standby starts its limit anew (as on every entry after the printer came back).
      if (!printerReachable && !standbyExpired) standbyDeadline = null;
      if (desired === 'standby' && !printerReachable) {
        transitionTo('off');
      } else if (desired === 'off' && printerReachable && deepIdleState() === 'standby') {
        transitionTo('standby');
      }
    },
    /** True while a hardware transition (or `reassertOff`'s task) is in flight. */
    get busy() {
      return running;
    },
    /**
     * Runs `task` (the off sequence once more) as a hardware transition of its own, while the display is settled
     * `off` and nothing else is in flight; returns its promise, or `null` when it does not run (not settled off, or
     * a transition under way – a touch or a wake always wins). A touch or a wake during the task waits for it and is
     * applied right after it.
     */
    reassertOff(task) {
      if (stopped || running || desired !== 'off' || applied !== 'off') return null;
      running = true;
      const run = (async () => {
        try {
          await task();
        } finally {
          running = false;
        }
      })();
      // A touch, a wake or the stop that came in meanwhile found the single flight taken: applied right after, and
      // `flush` waits for that too.
      drainPromise = run.catch(() => {}).then(() => (applied !== desired && !stalled ? pump() : undefined));
      return run;
    },
    /** Wait for any in-flight hardware transition to finish (useful for tests and clean shutdown). */
    flush() {
      return drainPromise;
    },
    /** Stop timers and restore active brightness before exit. */
    async stop() {
      stopped = true;
      clearPendingTimer();
      standbyExpired = false;
      standbyDeadline = null;
      desired = 'active';
      stalled = false;
      // At the exit the page hears at once, as before: the helper restores the display and quits.
      announce(desired);
      await pump();
    },
  };
}

/** The events that wake the display besides a touch, each with its switch in the environment. */
export const WAKE_EVENT_SWITCHES = Object.freeze({
  print_finished: 'KIOSK_WAKE_ON_PRINT_FINISHED',
  print_failed: 'KIOSK_WAKE_ON_PRINT_FAILED',
  print_paused: 'KIOSK_WAKE_ON_PRINT_PAUSED',
  nfc_tag: 'KIOSK_WAKE_ON_NFC_TAG',
  new_job: 'KIOSK_WAKE_ON_NEW_JOB',
});

/** Every wake event kind, in a fixed order (the keys of `WAKE_EVENT_SWITCHES`). */
export const WAKE_EVENT_KINDS = Object.freeze(Object.keys(WAKE_EVENT_SWITCHES));

/** The switch of the whole feature: off, no event wakes the display and the queue is never asked. */
export const WAKE_ON_EVENTS_SWITCH = 'KIOSK_WAKE_ON_EVENTS';

/**
 * Reads a boolean switch: `true`/`yes`/`on`/`1` or `false`/`no`/`off`/`0`, any case (Ansible renders a boolean as
 * `True`/`False`); missing or blank gives `fallback`, anything else `null` (invalid).
 */
export function parseSwitch(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(value)) return true;
  if (['false', 'no', 'off', '0'].includes(value)) return false;
  return null;
}

/**
 * The wake events switched on by the environment: every kind is on by default, `KIOSK_WAKE_ON_EVENTS=false` turns all
 * off. Returns `{ enabled, invalid }`: the kinds that wake (in the order of `WAKE_EVENT_KINDS`) and the names of
 * variables whose value is no boolean (the daemon refuses to start then, as it does for a bad number).
 */
export function parseWakeSwitches(env = {}) {
  const invalid = [];
  const read = (name) => {
    const value = parseSwitch(env[name], true);
    if (value === null) invalid.push(name);
    return value === true;
  };
  const all = read(WAKE_ON_EVENTS_SWITCH);
  const enabled = WAKE_EVENT_KINDS.filter((kind) => read(WAKE_EVENT_SWITCHES[kind]) && all);
  return { enabled, invalid };
}

// A printer state reached by a transition that needs a person at the machine.
const PRINT_STATE_EVENTS = new Map([
  ['finished', 'print_finished'],
  ['failed', 'print_failed'],
  ['paused', 'print_paused'],
]);

/**
 * Turns what the helper sees into wake events, transitions only:
 *   - `liveMessage(message)` takes a parsed message of the live WebSocket (`/api/printer/live`). A `snapshot` whose
 *     printer state changed into `finished`, `failed` or `paused` gives `print_finished`, `print_failed` or
 *     `print_paused`. It compares with the last *known* state: a snapshot while the printer is unreachable (state
 *     `unknown`) teaches nothing, so a blip of the printer or a reconnect of the socket that brings back the same
 *     state wakes nothing, while a print that ended during the gap (printing before, finished after) wakes once. The
 *     first known state after the helper starts is only a baseline. An `nfc` message with the event `tag_placed`
 *     gives `nfc_tag` only for a tag a person placed – `already_on_reader` and `back_on_reader` both `false`: a tag
 *     that lay on the reader when it came up, or one the reader lost for a moment and found again, wakes nothing (the
 *     message right after a connection carries the event `null` and gives nothing).
 *   - `queue(body)` takes an answer of `GET /api/queue`: a job id above the highest one of the previous answer gives
 *     `new_job` (job ids only grow, so a deleted job, a restart or a failed request never looks like a new job; the
 *     first answer is only a baseline).
 * Both return the kinds among `enabled` (default all), possibly none; the baselines are kept for disabled kinds too.
 */
export function createWakeEventDetector({ enabled = WAKE_EVENT_KINDS } = {}) {
  const on = new Set(enabled);
  let printerState = null;
  let highestJobId = null;
  const pick = (kind) => (kind !== undefined && on.has(kind) ? [kind] : []);

  return {
    /** The last known printer state (`null` until the first snapshot of a reachable printer). */
    get printerState() {
      return printerState;
    },
    /** The highest job id of the last readable queue answer (`null` before the first). */
    get highestJobId() {
      return highestJobId;
    },
    liveMessage(message) {
      if (message?.type === 'nfc') {
        // Only a tag a person placed: not one that lay on the reader when it came up, nor one the reader found again.
        const event = message.event;
        return event?.kind === 'tag_placed' &&
          event.already_on_reader === false &&
          event.back_on_reader === false
          ? pick('nfc_tag')
          : [];
      }
      if (message?.type !== 'snapshot') return [];
      const snapshot = message.snapshot;
      const state = typeof snapshot?.state === 'string' ? snapshot.state : 'unknown';
      if (snapshot?.connection?.reachable !== true || state === 'unknown') return [];
      const previous = printerState;
      printerState = state;
      if (previous === null || previous === state) return [];
      return pick(PRINT_STATE_EVENTS.get(state));
    },
    queue(body) {
      const jobs = body?.jobs;
      if (!Array.isArray(jobs)) return [];
      let highest = 0;
      for (const job of jobs) {
        const id = job?.id;
        if (Number.isSafeInteger(id) && id > highest) highest = id;
      }
      const previous = highestJobId;
      highestJobId = highest;
      if (previous === null || highest <= previous) return [];
      return pick('new_job');
    },
  };
}

/**
 * Hands one parsed live message to the helper: first `wake(kind)` for each wake event it carries, then, for a
 * snapshot, `reachable(boolean)`. In that order a snapshot that carries a print event and also proves the printer
 * reachable again takes the display from `off` straight to `active`, without a detour through `standby`.
 */
export function dispatchLiveMessage(message, detector, { wake, reachable }) {
  for (const kind of detector.liveMessage(message)) wake(kind);
  if (message?.type === 'snapshot') reachable(message.snapshot?.connection?.reachable === true);
}
