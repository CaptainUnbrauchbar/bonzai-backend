// The printer's smart plug (AP-44): what the MQTT bridge that owns it reports, switching it within the safety rule
// (./safety.ts), and the automatic off. No Hono. docs/ARCHITECTURE.md, "Smart plug".
//
// The messages: `<prefix>/state` (`{"state":"ON"|"OFF","power_w","voltage_v","current_a","freq_hz"}`, every 10 s and
// right after each switch), `<prefix>/energy` (`{"today_kwh"}`, every 60 s), `<prefix>/availability` and the bridge's
// status topic (`online`/`offline`). A message that does not read is ignored (logged once per topic for a run of
// them); a value the plug does not send stays `null`. The state values count as stale after `PLUG_STATE_STALE_MS`,
// the energy after `PLUG_ENERGY_STALE_MS`, on the monotonic clock: shown, never trusted for an `off`. A retained
// state or energy (the broker's copy, sent right after a subscription) may be old: shown, and stale until a live one
// arrives (within 10 s or a minute). The fresh power reports of the last `PLUG_POWER_WINDOW_MS` are kept in memory for
// the safety rule (a start of the bridge begins with none).
//
// A switch publishes `ON` or `OFF` and waits up to `PLUG_SWITCH_WAIT_MS` for a state report after it that shows the
// state asked for; until one comes (at most `PENDING_MS`) the status names it as `pending`.
//
// The automatic off (`PLUG_AUTO_OFF_MINUTES`): looked at every `AUTO_OFF_CHECK_MS` and at every message; when all its
// conditions (`autoOffHolds`) have held for that many minutes without a break, the plug goes off through the same
// switch and the safety rule, logged with the reason. A person's `on` starts the time again.

import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { PlugTopics, PlugTransport, PlugTransportEvent } from '../../adapters/plug/transport.ts';
import {
  PLUG_ENERGY_STALE_MS,
  PLUG_POWER_WINDOW_MS,
  PLUG_STATE_STALE_MS,
  PLUG_SWITCH_WAIT_MS,
  type PlugOffHold,
  type PlugOffWarning,
  type PlugOffBlock,
  type PlugState,
  type PlugStatus,
  type PlugSwitchResult,
  type PlugUnavailableReason,
} from '../../shared/plug.ts';
import type { PrinterReading } from '../../shared/printer.ts';
import type { QueueService } from '../queue/service.ts';
import { plugAutoOffWarned, plugOffBlocked, plugOffNeedsEmergency, plugUnavailable } from './errors.ts';
import {
  autoOffHolds,
  offBlock,
  offHold,
  offWarnings,
  printerForSafety,
  type OffSafetyInput,
} from './safety.ts';
import type { PlugEnergyReading, PlugService, PlugSwitchBy } from './types.ts';

/** A published switch whose state has not followed is forgotten after this long. */
export const PENDING_MS = 30_000;
/** How often the automatic off looks, besides at every message. */
export const AUTO_OFF_CHECK_MS = 15_000;

/** A number the plug sent, or `null` for anything else. */
const numberOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/** `online`/`offline`, also as a JSON string or in any case; `null` for anything else. */
function onlineOf(payload: string): boolean | null {
  let text = payload.trim();
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
  const word = text.toLowerCase();
  return word === 'online' ? true : word === 'offline' ? false : null;
}

function objectOf(payload: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(payload);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function stateOf(value: unknown): PlugState | null {
  if (typeof value !== 'string') return null;
  const word = value.trim().toUpperCase();
  return word === 'ON' ? 'on' : word === 'OFF' ? 'off' : null;
}

export type PlugServiceDeps = {
  /** Builds the transport with the service's event handler. */
  transport: (onEvent: (event: PlugTransportEvent) => void) => PlugTransport;
  topics: PlugTopics;
  simulated: boolean;
  queue: Pick<QueueService, 'activeJob' | 'jobs'>;
  /** The printer as it reads now. */
  reading: () => PrinterReading;
  /** `null`: no automatic off. */
  autoOffMinutes: number | null;
  log: Logger;
  /** Wall clock, for the times shown. */
  now?: () => number;
  /** Monotonic clock in milliseconds, for ages and waits. Default `performance.now()`. */
  monotonicMs?: () => number;
};

/** A value as the bridge got it; `retained`: the broker's kept copy, stale until a live one comes. */
type Stamped<T> = { value: T; at: string; mono: number; retained: boolean };

export function createPlugService({
  transport: makeTransport,
  topics,
  simulated,
  queue,
  reading,
  autoOffMinutes,
  log,
  now = Date.now,
  monotonicMs = () => performance.now(),
}: PlugServiceDeps): PlugService & { start(): void } {
  let brokerConnected = false;
  let bridgeOnline: boolean | null = null;
  let available: boolean | null = null;
  let state: Stamped<{
    state: PlugState | null;
    power_w: number | null;
    voltage_v: number | null;
    current_a: number | null;
    freq_hz: number | null;
  }> | null = null;
  let energy: Stamped<number> | null = null;
  let pending: { state: PlugState; mono: number } | null = null;
  /** The live power reports of the last `PLUG_POWER_WINDOW_MS`, oldest first, on the monotonic clock. */
  let powers: { mono: number; w: number }[] = [];
  /** Waiting switches: resolved by the first state report after their publish that shows their state. */
  const waiters = new Set<{ state: PlugState; after: number; finish: (followed: boolean) => void }>();
  const listeners = new Set<() => void>();
  /** Topics whose last message did not read: the next failure of a run is not logged again. */
  const unreadable = new Set<string>();
  /** Since when every condition of the automatic off holds, on the monotonic clock; `null` while one does not. */
  let autoSince: number | null = null;
  let autoTimer: NodeJS.Timeout | null = null;
  let autoSwitching = false;
  let started = false;

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (err) {
        log.error('A listener of the plug failed', { err });
      }
    }
  };

  const fresh = <T>(stamped: Stamped<T> | null, staleMs: number): stamped is Stamped<T> =>
    stamped !== null && !stamped.retained && monotonicMs() - stamped.mono <= staleMs;

  /** The power reports still in the window, after dropping the older ones. */
  function powerWindow(): { maxPowerW: number | null; reports: number } {
    const from = monotonicMs() - PLUG_POWER_WINDOW_MS;
    powers = powers.filter((entry) => entry.mono >= from);
    return {
      maxPowerW: powers.length === 0 ? null : Math.max(...powers.map((entry) => entry.w)),
      reports: powers.length,
    };
  }

  function unreadableMessage(topic: string, what: string): void {
    if (!unreadable.has(topic)) log.warn('A message of the plug could not be read; ignored', { what });
    unreadable.add(topic);
  }

  function onMessage(topic: string, payload: string, retained: boolean): void {
    const at = isoNow(new Date(now()));
    const mono = monotonicMs();
    if (topic === topics.state) {
      const body = objectOf(payload);
      const plugState = stateOf(body?.state);
      if (!body || plugState === null) return unreadableMessage(topic, 'state');
      unreadable.delete(topic);
      state = {
        value: {
          state: plugState,
          power_w: numberOf(body.power_w),
          voltage_v: numberOf(body.voltage_v),
          current_a: numberOf(body.current_a),
          freq_hz: numberOf(body.freq_hz),
        },
        at,
        mono,
        retained,
      };
      // The broker's kept copy says nothing about now: neither a power report nor a switch that followed.
      if (!retained) {
        if (state.value.power_w !== null) powers.push({ mono, w: state.value.power_w });
        if (pending && pending.state === plugState) pending = null;
        for (const waiter of [...waiters]) {
          if (waiter.state === plugState && mono >= waiter.after) waiter.finish(true);
        }
      }
    } else if (topic === topics.energy) {
      const kwh = numberOf(objectOf(payload)?.today_kwh);
      if (kwh === null) return unreadableMessage(topic, 'energy');
      unreadable.delete(topic);
      energy = { value: kwh, at, mono, retained };
    } else if (topic === topics.availability || topic === topics.bridgeStatus) {
      const online = onlineOf(payload);
      if (online === null) return unreadableMessage(topic, 'availability');
      unreadable.delete(topic);
      if (topic === topics.availability) available = online;
      else bridgeOnline = online;
    } else {
      return;
    }
    lookAutoOff();
    notify();
  }

  function onEvent(event: PlugTransportEvent): void {
    if (event.type === 'message') return onMessage(event.topic, event.payload, event.retained === true);
    brokerConnected = event.type === 'connected';
    lookAutoOff();
    notify();
  }

  const transport = makeTransport(onEvent);

  function unavailableReason(): PlugUnavailableReason | null {
    if (!brokerConnected) return 'broker_unreachable';
    if (bridgeOnline === false || available === false) return 'unavailable';
    return null;
  }

  function safetyInput(): OffSafetyInput {
    const active = queue.activeJob();
    return {
      activeJob: active?.status ?? null,
      printer: printerForSafety(reading(), now()),
      plug: {
        state: fresh(state, PLUG_STATE_STALE_MS) ? state.value.state : null,
        ...powerWindow(),
      },
    };
  }

  /** What an off would mean now: whether it is refused, how it is held, and every hint. */
  function offNow(): { block: PlugOffBlock | null; hold: PlugOffHold; warnings: PlugOffWarning[] } {
    const input = safetyInput();
    const block = offBlock(input);
    // During a firmware update only the emergency stop switches off (held 10 s, `"emergency": true`).
    return { block, hold: block !== null ? 'emergency' : offHold(input), warnings: offWarnings(input) };
  }

  function pendingNow(): PlugState | null {
    if (pending && monotonicMs() - pending.mono > PENDING_MS) pending = null;
    return pending?.state ?? null;
  }

  // --- The automatic off -------------------------------------------------------------------------------------------

  function releasedWaiting(): boolean {
    return queue.jobs({ ended: 0 }).some((job) => job.status === 'QUEUED' && !job.onHold);
  }

  /** Notes whether the conditions hold, and switches off once they have held long enough. */
  function lookAutoOff(): void {
    if (autoOffMinutes === null || !started) return;
    let holds = false;
    try {
      holds =
        unavailableReason() === null &&
        fresh(state, PLUG_STATE_STALE_MS) &&
        autoOffHolds({ ...safetyInput(), releasedWaiting: releasedWaiting() });
    } catch (err) {
      log.error('The automatic off of the plug could not look', { err });
    }
    const mono = monotonicMs();
    if (!holds) {
      autoSince = null;
      return;
    }
    autoSince ??= mono;
    if (autoSwitching || mono - autoSince < autoOffMinutes * 60_000) return;
    autoSwitching = true;
    log.info('The plug is switched off automatically', {
      reason: 'the printer rested cold without work',
      minutes: autoOffMinutes,
    });
    switchTo('off', 'auto')
      .catch((err: unknown) => log.warn('The automatic off of the plug failed', { err }))
      .finally(() => {
        autoSwitching = false;
        autoSince = null;
      });
  }

  // --- Switching -------------------------------------------------------------------------------------------------

  function status(): PlugStatus {
    const unavailable = unavailableReason();
    const off = offNow();
    const stateFresh = fresh(state, PLUG_STATE_STALE_MS);
    const dueAt =
      autoOffMinutes !== null && autoSince !== null
        ? isoNow(new Date(now() + Math.max(0, autoSince + autoOffMinutes * 60_000 - monotonicMs())))
        : null;
    return {
      configured: true,
      simulated,
      broker_connected: brokerConnected,
      bridge_online: bridgeOnline,
      available,
      state: state?.value.state ?? null,
      power_w: state?.value.power_w ?? null,
      voltage_v: state?.value.voltage_v ?? null,
      current_a: state?.value.current_a ?? null,
      freq_hz: state?.value.freq_hz ?? null,
      state_at: state?.at ?? null,
      state_stale: !stateFresh,
      today_kwh: energy?.value ?? null,
      energy_at: energy?.at ?? null,
      energy_stale: !fresh(energy, PLUG_ENERGY_STALE_MS),
      switch: {
        can_on: unavailable === null,
        can_off: unavailable === null && state?.value.state !== 'off',
        unavailable,
        off_blocked: off.block,
        off_hold: off.hold,
        off_warnings: off.warnings,
        pending: pendingNow(),
      },
      auto_off: { enabled: autoOffMinutes !== null, minutes: autoOffMinutes, due_at: dueAt },
    };
  }

  async function switchTo(
    target: PlugState,
    by: PlugSwitchBy,
    options: { emergency?: boolean } = {},
  ): Promise<PlugSwitchResult> {
    const unavailable = unavailableReason();
    if (unavailable) throw plugUnavailable(unavailable);
    let emergency = false;
    if (target === 'off') {
      const { block, hold, warnings } = offNow();
      if (block !== null && (by !== 'person' || options.emergency !== true)) {
        // A firmware update must not lose its power: refused for every off but a person's emergency stop, which
        // stays possible whatever the bridge believes about the printer (a fire is worse than a bricked printer).
        log.warn('An off of the plug was refused', { reason: block, by });
        throw plugOffBlocked(block);
      }
      if (block !== null) log.warn('The plug is switched off during a firmware update', { by });
      if (by === 'auto' && warnings.length > 0) {
        // The automatic off stays strict: it found something to warn about after all.
        log.info('The automatic off of the plug was held back', { reason: warnings[0] });
        throw plugAutoOffWarned(warnings);
      }
      if (by === 'after_print' && hold === 'emergency') {
        // Power off after the print is a normal off: never the emergency stop.
        throw plugOffNeedsEmergency(warnings);
      }
      if (by === 'person' && hold === 'emergency') {
        if (options.emergency !== true) {
          log.info('An off of the plug needs the emergency stop', { warnings });
          throw plugOffNeedsEmergency(warnings);
        }
        emergency = true;
        log.warn('The plug is switched off as an emergency stop', { warnings });
      }
    }
    const after = monotonicMs();
    let giveUp: () => void = () => undefined;
    const followed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), PLUG_SWITCH_WAIT_MS);
      const waiter = { state: target, after, finish };
      function finish(value: boolean) {
        clearTimeout(timer);
        waiters.delete(waiter);
        resolve(value);
      }
      giveUp = () => finish(false);
      waiters.add(waiter);
    });
    try {
      await transport.publishSet(target === 'on' ? 'ON' : 'OFF');
    } catch {
      giveUp();
      throw plugUnavailable('broker_unreachable');
    }
    pending = { state: target, mono: after };
    if (by === 'person' && target === 'on') autoSince = null;
    log.info('The plug was switched', { state: target, by, ...(emergency ? { emergency } : {}) });
    notify();
    const ok = await followed;
    return { requested: target, followed: ok && state?.value.state === target, plug: status() };
  }

  return {
    start() {
      if (started) return;
      started = true;
      transport.start();
      if (autoOffMinutes !== null) {
        autoTimer = setInterval(() => {
          lookAutoOff();
          notify();
        }, AUTO_OFF_CHECK_MS);
        autoTimer.unref();
      }
    },
    status,
    switchTo,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    energy(): PlugEnergyReading | null {
      return fresh(energy, PLUG_ENERGY_STALE_MS) ? { today_kwh: energy.value, at: energy.at } : null;
    },
    power() {
      if (!fresh(state, PLUG_STATE_STALE_MS) || state.value.power_w === null) return null;
      return { power_w: state.value.power_w, at: state.at };
    },
    async close() {
      started = false;
      if (autoTimer) clearInterval(autoTimer);
      autoTimer = null;
      for (const waiter of [...waiters]) waiter.finish(false);
      listeners.clear();
      await transport.stop();
    },
  };
}
