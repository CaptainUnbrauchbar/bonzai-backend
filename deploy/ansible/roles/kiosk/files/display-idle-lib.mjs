// Pure logic for the kiosk display idle daemon (deploy/ansible/roles/kiosk/files/display-idle.mjs):
//   - Two-stage printer-aware idle state machine: active -> dimmed (after dimSeconds, default 30 s) -> standby
//     (when the printer is reachable: dim ~10 % with standby image) or off (when the printer is off/unreachable);
//     printer reachability transitions while idle switch directly between standby and off, and any touch input
//     wakes immediately back to active.
//   - Single-flight desired-state applicator so concurrent DDC/CI calls never overlap on the I2C bus and a touch
//     during a dim transition wins immediately.
//   - Parsers for /proc/bus/input/devices (matching the touch panel by name, never by-id) and `ddcutil detect --terse`.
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
 * Two-stage printer-aware display idle controller (`active` -> `dimmed` -> `standby` | `off`) with single-flight
 * serialized hardware transitions so overlapping I2C/DDC commands never race and a touch during any transition
 * always wins.
 */
export function createIdleController({
  dimSeconds = 30,
  offSeconds = 60,
  initialPrinterReachable = false,
  applyState,
  onStateChange = () => {},
  onError = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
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
  let drainPromise = Promise.resolve();

  const deepIdleState = () => (printerReachable ? 'standby' : 'off');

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
        }
      } finally {
        running = false;
      }
    })();
    return drainPromise;
  };

  const transitionTo = (next) => {
    if (stopped) return;
    const changed = desired !== next;
    desired = next;
    stalled = false;
    if (changed) onStateChange(desired);
    scheduleNext();
    void pump();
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
    /** Start the controller and ensure the display comes up active. */
    start() {
      stopped = false;
      desired = 'active';
      applied = null;
      stalled = false;
      onStateChange(desired);
      scheduleNext();
      return pump();
    },
    /** Called on every touch event: wakes immediately if dimmed/standby/off and restarts the idle timer. */
    activity() {
      if (stopped) return;
      const changed = desired !== 'active';
      const retry = applied !== desired;
      if (changed || retry) {
        // Wake, or retry a wake (or dim) that failed: a touch on a dark screen must always reach the display.
        desired = 'active';
        stalled = false;
        if (changed) onStateChange(desired);
        scheduleNext();
        void pump();
      } else {
        scheduleNext();
      }
    },
    /**
     * Updates whether the printer is currently reachable. When already past stage 2 (`standby` or `off`), switches
     * immediately between the dimmed standby lockscreen and display-off.
     */
    setPrinterReachable(reachable) {
      const next = Boolean(reachable);
      if (next === printerReachable) return;
      printerReachable = next;
      if (stopped) return;
      if (desired === 'standby' && !printerReachable) {
        transitionTo('off');
      } else if (desired === 'off' && printerReachable) {
        transitionTo('standby');
      }
    },
    /** Wait for any in-flight hardware transition to finish (useful for tests and clean shutdown). */
    flush() {
      return drainPromise;
    },
    /** Stop timers and restore active brightness before exit. */
    async stop() {
      stopped = true;
      clearPendingTimer();
      const changed = desired !== 'active';
      desired = 'active';
      stalled = false;
      if (changed) onStateChange(desired);
      await pump();
    },
  };
}
