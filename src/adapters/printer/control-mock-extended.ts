// The extended control (AP-42) of the simulated printer (`MOCK_HARDWARE=true`, `MOCK_PRINTER=simulation`): the same
// rules as the real control service (src/services/printer/control-rules.ts), answers in the shape and the timing the
// recordings show, and their effect on the simulated reading, so that the app and the panel are not built against a
// kinder printer. Every answer takes the time the printer takes (`MOCK_CONTROL_LATENCY`: the next report, about a
// second; the answer to a G-code line; the first report of a filament change), and the control is busy meanwhile.
// Every `MOCK_LATE_EVERY`-th confirmed command (temperature, fan, air duct) is confirmed too late: the mock waits the
// real control's limit and answers its 504, which says that the command went out – and the effect shows all the
// same, as when a report comes late. A lost connection while waiting is 503, as for the real control.
//   - temperatures: the target at once (the real printer: the next report), the current value following it over
//     time (the nozzle most of the way in about 15 s, the bed in about 45 s), cooling towards the room when switched
//     off; a target the mock set falls back to 0 after `HEAT_HOLD_MS`, as the real control sets it back
//   - the part cooling fan: the printer's target at once (the real printer's `tar_state`), the speed in the snapshot
//     following it at about 12 % a second, in the screen's steps of 10 (`print-ams`: from full speed to off in about
//     8 s)
//   - the air duct: mode id 1 at the start, as in every recording; the snapshot names it `unknown` with its code
//   - a G-code line: answered `sent` with the printer's `success`, as the printer answered the bridge's plate scan;
//     nothing changes
//   - load and unload: the change walks through the AMS states of the recording `filament-change` – `ams_status` 261,
//     262, 263 and then 768 for a load (the slot in use from the first third on), 258, 259, 260 and then 0 for an
//     unload (the slot free for the last third) – shortened to `MOCK_FILAMENT_TIMELINE`. The printer sets the nozzle
//     itself meanwhile, as in the recording: 255 °C, the change temperature in the last third, 0 at the end – a
//     target set before is gone. Meanwhile the mock is busy and refuses what the real control refuses
// When the simulation's own print begins, it takes over the heaters, the fan and the feed, as a print's G-code does.
// The simulated trays carry no nozzle temperatures unless a slot was written; for the rules the mock gives a filled
// slot the range of its material, as the real AMS reports one for every loaded slot.

import { gatewayTimeout, unavailable, validationError } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import {
  AIRDUCT_MODE_ID,
  buildAirductCommand,
  buildFanCommand,
  buildGcodeLineCommand,
  buildTemperatureCommand,
  type SlotAddress,
} from '../../services/printer/commands.ts';
import {
  requireAirductAllowed,
  requireFanAllowed,
  requireGcodeAllowed,
  requireLoadAllowed,
  requireTemperatureAllowed,
  requireUnloadAllowed,
  type ControlContext,
} from '../../services/printer/control-rules.ts';
import type { PlateView } from '../../services/printer/control.ts';
import {
  DEFAULT_EXTENDED_TIMEOUTS,
  type ExtendedPrinterControl,
} from '../../services/printer/extended-control.ts';
import { namedAirductMode, type Feed, type SlotDetail } from '../../services/printer/model.ts';
import {
  HEAT_HOLD_MS,
  type CommandSentResult,
  type FilamentChangeResult,
  type Heater,
} from '../../shared/control.ts';
import type { PrinterReading, PrinterStateName, Temperature } from '../../shared/printer.ts';

/** How long the mock's filament change takes (the real ones: about 155 s to load, 65 s to unload). */
export const MOCK_FILAMENT_TIMELINE = { loadMs: 9_000, unloadMs: 6_000 } as const;

/** `ams_status` during the thirds of a change and after it (recording `filament-change`). */
export const MOCK_AMS_STATUS = {
  load: [261, 262, 263],
  loaded: 768,
  unload: [258, 259, 260],
  unloaded: 0,
} as const;

/** How long the printer takes to show what a command did (the recordings: a report about every second). */
export const MOCK_CONTROL_LATENCY = { reportMs: 1_000, replyMs: 100, changeStartMs: 2_000 } as const;
/** Every so many confirmed commands, one is confirmed only after the real control's limit (504). */
export const MOCK_LATE_EVERY = 6;

/** The nozzle target the P2S set itself while it changed filament (recording `filament-change`). */
export const MOCK_CHANGE_NOZZLE_C = 255;
/** The air duct mode id of every recording. */
export const MOCK_AIRDUCT_MODE = 1;
/** How fast the part cooling fan's reported speed follows its target, in percent a second. */
const FAN_RAMP_PERCENT_PER_S = 12.5;

const AMBIENT = 22;
/** How fast a heater approaches its target: most of the way (63 %) in this time. */
const HEAT_TAU_MS: Record<Heater, number> = { nozzle: 15_000, bed: 45_000 };
/** The nozzle range the mock gives a filled slot without one, by material; others get the last. */
const MOCK_NOZZLE_RANGE: Readonly<Record<string, readonly [number, number]>> = {
  PLA: [190, 230],
  PETG: [230, 260],
  ABS: [240, 270],
  ASA: [240, 270],
  TPU: [200, 240],
};
const OTHER_NOZZLE_RANGE = [200, 240] as const;

const ACTIVE: ReadonlySet<PrinterStateName> = new Set(['preparing', 'printing', 'paused']);

type HeaterOverride = { target: number; from: number; atMs: number; offAtMs: number | null };
type FilamentChange = {
  action: 'load' | 'unload';
  address: SlotAddress;
  startMs: number;
  durationMs: number;
  /** The change temperature of the slot (the middle of its range). */
  temperature: number;
};
type FanOverride = { target: number; from: number; atMs: number };

export type SimulatedExtendedOptions = {
  /** The mock's reading now, this module's effect included. */
  reading: () => PrinterReading;
  /** The mock's slot details of a reading. */
  slots: (reading: PrinterReading) => SlotDetail[];
  plate: () => PlateView;
  queueActive: () => boolean;
  /** Whether the rest of the mock is busy (a feed check or a re-read). */
  otherBusy: () => boolean;
  log: Logger;
  now: () => string;
  nowMs: () => number;
  /** Waits; the tests pass their own. */
  sleep: (ms: number) => Promise<void>;
  timeline?: { loadMs: number; unloadMs: number };
  /** Every how many confirmed commands one comes too late; 0 never. */
  lateEvery?: number;
};

const round1 = (value: number) => Math.round(value * 10) / 10;
const iso = (ms: number) => new Date(ms).toISOString();

export function createSimulatedExtendedControl({
  reading,
  slots,
  plate,
  queueActive,
  otherBusy,
  log,
  now,
  nowMs,
  sleep,
  timeline = MOCK_FILAMENT_TIMELINE,
  lateEvery = MOCK_LATE_EVERY,
}: SimulatedExtendedOptions) {
  let heaters: Partial<Record<Heater, HeaterOverride>> = {};
  let fan: FanOverride | null = null;
  let airduct = MOCK_AIRDUCT_MODE;
  /** What a finished change left in the extruder; `null`: as the simulation says. */
  let feedOverride: SlotAddress | 'none' | null = null;
  let change: FilamentChange | null = null;
  /** Commands the mock is still answering. */
  let pending = 0;
  /** Confirmed commands so far, for the late one. */
  let confirmedCount = 0;

  /** Whether this confirmed command's report comes too late. */
  function comesLate(): boolean {
    confirmedCount += 1;
    return lateEvery > 0 && confirmedCount % lateEvery === 0;
  }

  /** Waits as the printer takes, busy meanwhile; then the effect, unless the printer went away. */
  async function after<T>(ms: number, effect: () => T): Promise<T> {
    pending += 1;
    try {
      await sleep(ms);
      if (!reading().connection.reachable) throw unavailable((m) => m.control.connectionLost);
      return effect();
    } finally {
      pending -= 1;
    }
  }

  /** A heater set to `target` from where it is now; `offAtMs` when the bridge's limit sets it back. */
  function setHeater(heater: Heater, target: number, from: number, offAtMs: number | null): void {
    heaters = { ...heaters, [heater]: { target, from, atMs: nowMs(), offAtMs } };
  }

  function heaterNow(heater: Heater, h: HeaterOverride): Temperature {
    const goal = h.target === 0 ? AMBIENT : h.target;
    const elapsed = Math.max(0, nowMs() - h.atMs);
    return {
      current: round1(goal + (h.from - goal) * Math.exp(-elapsed / HEAT_TAU_MS[heater])),
      target: h.target,
    };
  }

  /** Ends a change whose time is up, and a heater target whose limit has passed. */
  function settle(): void {
    if (change !== null && nowMs() - change.startMs >= change.durationMs) {
      // The printer sets the nozzle to 0 at the end of a change, from the temperature it had.
      const nozzle = heaters.nozzle ? heaterNow('nozzle', heaters.nozzle).current : null;
      setHeater('nozzle', 0, nozzle ?? change.temperature, null);
      feedOverride = change.action === 'load' ? { ...change.address } : 'none';
      log.info('Simulated filament change finished', { action: change.action });
      change = null;
    }
    for (const heater of ['nozzle', 'bed'] as const) {
      const h = heaters[heater];
      if (h?.offAtMs !== null && h?.offAtMs !== undefined && nowMs() >= h.offAtMs) {
        const from = heaterNow(heater, h).current ?? AMBIENT;
        heaters = { ...heaters, [heater]: { target: 0, from, atMs: h.offAtMs, offAtMs: null } };
        log.info('Simulated heater switched off after the time limit', { heater });
      }
    }
  }

  /** Where the change stands: 0, 1 or 2 for its thirds. */
  const third = (c: FilamentChange): 0 | 1 | 2 =>
    Math.min(2, Math.floor(((nowMs() - c.startMs) / c.durationMs) * 3)) as 0 | 1 | 2;

  /** What is in the extruder now, as this module sees it; `null`: as the simulation says. */
  function feedNow(): SlotAddress | 'none' | null {
    if (change === null) return feedOverride;
    if (change.action === 'load') return third(change) >= 1 ? change.address : 'none';
    return third(change) >= 2 ? 'none' : change.address;
  }

  /** The nozzle during a change: 255 °C, the change temperature in the last third (recording `filament-change`). */
  function changeNozzle(c: FilamentChange, base: Temperature): Temperature {
    const target = third(c) === 2 ? c.temperature : MOCK_CHANGE_NOZZLE_C;
    const elapsed = Math.max(0, nowMs() - c.startMs);
    const from = base.current ?? AMBIENT;
    return {
      current: round1(target + (from - target) * Math.exp(-elapsed / HEAT_TAU_MS.nozzle)),
      target,
    };
  }

  /** The fan's reported speed: following its target at the ramp, in the screen's steps of 10. */
  function fanNow(f: FanOverride): number {
    const elapsedS = Math.max(0, nowMs() - f.atMs) / 1000;
    const span = FAN_RAMP_PERCENT_PER_S * elapsedS;
    const value = f.target > f.from ? Math.min(f.target, f.from + span) : Math.max(f.target, f.from - span);
    return Math.round(value / 10) * 10;
  }

  function overlay(base: PrinterReading): PrinterReading {
    if (!base.connection.reachable) return base;
    if (ACTIVE.has(base.state)) {
      // The print takes over: its G-code sets the heaters and the fan, and it feeds from its slots.
      heaters = {};
      fan = null;
      feedOverride = null;
      change = null;
      return withAirduct(base);
    }
    settle();
    let result = withAirduct(base);
    const nozzle = change
      ? changeNozzle(change, base.temperatures.nozzle)
      : heaters.nozzle && heaterNow('nozzle', heaters.nozzle);
    const bed = heaters.bed && heaterNow('bed', heaters.bed);
    if (nozzle || bed) {
      result = {
        ...result,
        temperatures: {
          ...result.temperatures,
          ...(nozzle ? { nozzle } : {}),
          ...(bed ? { bed } : {}),
        },
      };
    }
    if (fan !== null && result.fans) {
      result = { ...result, fans: { ...result.fans, part_cooling_percent: fanNow(fan) } };
    }
    const feed = feedNow();
    if (feed !== null) {
      result = {
        ...result,
        ams: result.ams.map((unit) => ({
          ...unit,
          trays: unit.trays.map((tray) => ({
            ...tray,
            in_use: feed !== 'none' && feed.amsId === unit.id && feed.trayId === tray.slot,
          })),
        })),
        external_spool: result.external_spool ? { ...result.external_spool, in_use: false } : null,
      };
    }
    return result;
  }

  /** The air duct mode the mock is in, named as the snapshot names it. */
  const withAirduct = (base: PrinterReading): PrinterReading =>
    base.airduct_mode === undefined ? base : { ...base, airduct_mode: namedAirductMode(airduct) };

  const feedOf = (current: PrinterReading): Feed => {
    for (const unit of current.ams) {
      const tray = unit.trays.find((t) => t.in_use);
      if (tray) return { kind: 'ams', unit: unit.id, slot: tray.slot };
    }
    return current.external_spool?.in_use ? { kind: 'external' } : { kind: 'none' };
  };

  /** The mock's slot details, a filled slot with the nozzle range of its material when it has none. */
  const slotsWithRanges = (current: PrinterReading): SlotDetail[] =>
    slots(current).map((slot) => {
      if (slot.nozzle_temp_min !== null && slot.nozzle_temp_max !== null) return slot;
      if (slot.present !== true || slot.tray_type === null) return slot;
      const [min, max] = MOCK_NOZZLE_RANGE[slot.tray_type.toUpperCase()] ?? OTHER_NOZZLE_RANGE;
      return { ...slot, nozzle_temp_min: min, nozzle_temp_max: max };
    });

  function current(): PrinterReading {
    const printer = reading();
    if (!printer.connection.reachable) throw unavailable((m) => m.control.printerUnreachable);
    return printer;
  }

  function context(printer: PrinterReading): ControlContext {
    return {
      state: printer.state,
      filamentChanging: change !== null,
      busy: change !== null || pending > 0 || otherBusy(),
      queueActive: queueActive(),
      plate: plate().state,
      feed: feedOf(printer),
      slots: slotsWithRanges(printer),
      airduct: { current: airduct, modes: [AIRDUCT_MODE_ID.cooling, AIRDUCT_MODE_ID.heating] },
    };
  }

  function startChange(
    action: 'load' | 'unload',
    address: SlotAddress,
    temperature: number,
  ): FilamentChangeResult {
    change = {
      action,
      address: { ...address },
      startMs: nowMs(),
      durationMs: action === 'load' ? timeline.loadMs : timeline.unloadMs,
      temperature,
    };
    // The printer sets the nozzle itself during a change; a target set before does not come back.
    const { nozzle: _nozzle, ...others } = heaters;
    heaters = others;
    feedOverride = null;
    log.info('Simulated printer confirmed command', {
      command: 'ams_change_filament',
      action,
      ams_id: address.amsId,
      tray_id: address.trayId,
    });
    return { status: 'started', action, ams_id: address.amsId, tray_id: address.trayId, started_at: now() };
  }

  const control: ExtendedPrinterControl = {
    async setTemperature(heater, target) {
      // The same checks of the input as for the real printer.
      buildTemperatureCommand('mock', heater, target);
      requireTemperatureAllowed(context(current()), target);
      const late = comesLate();
      const wait = late ? DEFAULT_EXTENDED_TIMEOUTS.temperatureMs : MOCK_CONTROL_LATENCY.reportMs;
      const offAtMs = await after(wait, () => {
        const from = reading().temperatures[heater].current ?? AMBIENT;
        const until = target === 0 ? null : nowMs() + HEAT_HOLD_MS;
        setHeater(heater, target, from, until);
        return until;
      });
      if (late) {
        log.warn('Simulated printer confirmed command too late', { command: 'gcode_line', heater, target });
        throw gatewayTimeout((m) =>
          m.extended.timeoutTemperature(target, target, target > 0 ? HEAT_HOLD_MS / 60_000 : null),
        );
      }
      log.info('Simulated printer confirmed command', { command: 'gcode_line', heater, target });
      return {
        heater,
        target,
        reported_target: target,
        confirmed_at: now(),
        off_at: offAtMs === null ? null : iso(offAtMs),
      };
    },

    async setFan(which, percent) {
      buildFanCommand('mock', which, percent);
      const printer = current();
      requireFanAllowed(context(printer));
      const late = comesLate();
      // The fan takes the new target at once; the report a second later shows it on the way.
      const from = fan ? fanNow(fan) : (printer.fans?.part_cooling_percent ?? 0);
      fan = { target: percent, from, atMs: nowMs() };
      const set = fan;
      const measured = await after(
        late ? DEFAULT_EXTENDED_TIMEOUTS.fanMs : MOCK_CONTROL_LATENCY.reportMs,
        () => fanNow(set),
      );
      if (late) {
        log.warn('Simulated printer confirmed command too late', {
          command: 'gcode_line',
          fan: which,
          percent,
        });
        throw gatewayTimeout((m) => m.extended.timeoutFan);
      }
      log.info('Simulated printer confirmed command', { command: 'gcode_line', fan: which, percent });
      return { fan: which, percent, reported_percent: measured, confirmed_at: now() };
    },

    async setAirduct(mode) {
      buildAirductCommand('mock', mode);
      requireAirductAllowed(context(current()), mode);
      const late = comesLate();
      await after(late ? DEFAULT_EXTENDED_TIMEOUTS.airductMs : MOCK_CONTROL_LATENCY.reportMs, () => {
        airduct = AIRDUCT_MODE_ID[mode];
      });
      if (late) {
        log.warn('Simulated printer confirmed command too late', { command: 'set_airduct', mode });
        throw gatewayTimeout((m) => m.extended.timeoutAirduct);
      }
      log.info('Simulated printer confirmed command', { command: 'set_airduct', mode });
      return { mode, mode_id: AIRDUCT_MODE_ID[mode], confirmed_at: now() };
    },

    async sendGcodeLine(line, confirm) {
      buildGcodeLineCommand('mock', line);
      if (confirm !== true) throw validationError((m) => m.extended.gcodeNotConfirmed);
      requireGcodeAllowed(context(current()));
      const sentAt = now();
      // Every `gcode_line` in the recordings was answered with success.
      await after(MOCK_CONTROL_LATENCY.replyMs, () => undefined);
      log.info('Simulated printer took command', { command: 'gcode_line', length: line.length });
      const result: CommandSentResult = {
        status: 'sent',
        command: 'gcode_line',
        sent_at: sentAt,
        printer_reply: 'success',
      };
      return result;
    },

    async loadFilament(address) {
      const { temperature } = requireLoadAllowed(context(current()), address);
      return after(MOCK_CONTROL_LATENCY.changeStartMs, () => startChange('load', address, temperature));
    },

    async unloadFilament() {
      const { from, temperature } = requireUnloadAllowed(context(current()));
      return after(MOCK_CONTROL_LATENCY.changeStartMs, () => startChange('unload', from, temperature));
    },

    async releaseHeat() {
      // As the real control at a graceful stop: the heaters it holds off.
      for (const heater of ['nozzle', 'bed'] as const) {
        const h = heaters[heater];
        if (!h || h.offAtMs === null) continue;
        const from = heaterNow(heater, h).current ?? AMBIENT;
        heaters = { ...heaters, [heater]: { target: 0, from, atMs: nowMs(), offAtMs: null } };
        log.info('Simulated heater switched off at the stop', { heater });
      }
    },
  };

  return {
    control,
    overlay,
    /**
     * The printer lost its power (./power-mock.ts): heaters, fan, air duct and a filament change are gone; it boots
     * with its defaults.
     */
    powerCut(): void {
      heaters = {};
      fan = null;
      airduct = MOCK_AIRDUCT_MODE;
      feedOverride = null;
      change = null;
    },
    /** A command is being answered or a filament change runs. */
    busy: (): boolean => {
      settle();
      return change !== null || pending > 0;
    },
    filamentChanging: (): boolean => {
      settle();
      return change !== null;
    },
    /** The `ams_status` the real printer would report now (recording `filament-change`). */
    amsStatus: (): number => {
      settle();
      if (change !== null) {
        return change.action === 'load'
          ? MOCK_AMS_STATUS.load[third(change)]
          : MOCK_AMS_STATUS.unload[third(change)];
      }
      return feedOverride !== null && feedOverride !== 'none'
        ? MOCK_AMS_STATUS.loaded
        : MOCK_AMS_STATUS.unloaded;
    },
    /** The air duct's mode id. */
    airduct: (): number => airduct,
  };
}

export type SimulatedExtendedControl = ReturnType<typeof createSimulatedExtendedControl>;
