// A simulated smart plug for `MOCK_HARDWARE=true` (AP-44): it behaves as the MQTT bridge that owns the real plug does
// through the broker, so that the plug service, the touch panel and the app run without either. It "connects" at
// once, says that it and the plug are online, reports the state every 10 s and right after each switch, and the
// energy every 60 s. A switch takes a second. The power follows the simulated printer: about 13 W idle, about 150 W
// while it prints, about 100 W while it only heats, 0 W when the plug is off. The energy counter integrates that
// power and starts again at local midnight, as the real plug's does.
//
// The simulated printer follows it (src/adapters/printer/power-mock.ts, wired in src/index.ts): off, it is gone as at
// a power cut; on, it boots for about 20 s and reports again, idle and cold.

import type { Timers } from '../printer/connection.ts';
import { nodeTimers } from '../printer/connection.ts';
import type { PlugTopics, PlugTransport, PlugTransportEvent } from './transport.ts';

export const SIMULATED_PLUG = {
  /** How long a switch takes. */
  switchMs: 1000,
  stateEveryMs: 10_000,
  energyEveryMs: 60_000,
  idleW: 13.2,
  heatingW: 100,
  printingW: 150,
  voltageV: 230,
  freqHz: 50,
};

export type SimulatedPrinterLoad = 'idle' | 'heating' | 'printing';

export type SimulatedPlugOptions = {
  topics: PlugTopics;
  onEvent: (event: PlugTransportEvent) => void;
  /** What the simulated printer does now, for the power it draws. */
  load: () => SimulatedPrinterLoad;
  /** Whether the plug starts on. Default `true`. */
  on?: boolean;
  now?: () => number;
  timers?: Timers;
};

export function createSimulatedPlugTransport({
  topics,
  onEvent,
  load,
  on: startOn = true,
  now = Date.now,
  timers = nodeTimers,
}: SimulatedPlugOptions): PlugTransport & { readonly on: boolean } {
  let on = startOn;
  let running = false;
  let todayKwh = 0;
  let day = new Date(now()).toDateString();
  let lastAt = now();
  let stateTimer: unknown = null;
  let energyTimer: unknown = null;
  const switching = new Set<unknown>();

  const powerW = (): number => {
    if (!on) return 0;
    const what = load();
    return what === 'printing'
      ? SIMULATED_PLUG.printingW
      : what === 'heating'
        ? SIMULATED_PLUG.heatingW
        : SIMULATED_PLUG.idleW;
  };

  /** Adds the energy since the last call; a new local day starts the counter again. */
  function account(): void {
    const at = now();
    const today = new Date(at).toDateString();
    if (today !== day) {
      day = today;
      todayKwh = 0;
    } else {
      todayKwh += (powerW() * (at - lastAt)) / 3_600_000 / 1000;
    }
    lastAt = at;
  }

  const send = (topic: string, payload: string) => {
    if (running) onEvent({ type: 'message', topic, payload });
  };

  function sendState(): void {
    account();
    const power = powerW();
    send(
      topics.state,
      JSON.stringify({
        state: on ? 'ON' : 'OFF',
        power_w: Math.round(power * 100) / 100,
        voltage_v: SIMULATED_PLUG.voltageV,
        current_a: Math.round((power / SIMULATED_PLUG.voltageV) * 1000) / 1000,
        freq_hz: SIMULATED_PLUG.freqHz,
      }),
    );
  }

  function sendEnergy(): void {
    account();
    send(topics.energy, JSON.stringify({ today_kwh: Math.round(todayKwh * 1000) / 1000 }));
  }

  function stateLoop(): void {
    sendState();
    stateTimer = timers.setTimeout(stateLoop, SIMULATED_PLUG.stateEveryMs);
  }

  function energyLoop(): void {
    sendEnergy();
    energyTimer = timers.setTimeout(energyLoop, SIMULATED_PLUG.energyEveryMs);
  }

  return {
    get on() {
      return on;
    },
    start() {
      if (running) return;
      running = true;
      lastAt = now();
      onEvent({ type: 'connected' });
      send(topics.bridgeStatus, 'online');
      send(topics.availability, 'online');
      stateLoop();
      energyLoop();
    },
    stop() {
      running = false;
      if (stateTimer !== null) timers.clearTimeout(stateTimer);
      if (energyTimer !== null) timers.clearTimeout(energyTimer);
      for (const handle of switching) timers.clearTimeout(handle);
      switching.clear();
      stateTimer = null;
      energyTimer = null;
      return Promise.resolve();
    },
    publishSet(value) {
      if (!running) {
        return Promise.reject(
          Object.assign(new Error('The simulated plug is stopped'), { code: 'NOT_CONNECTED' }),
        );
      }
      const handle = timers.setTimeout(() => {
        switching.delete(handle);
        account();
        on = value === 'ON';
        sendState();
      }, SIMULATED_PLUG.switchMs);
      switching.add(handle);
      return Promise.resolve();
    },
  };
}
