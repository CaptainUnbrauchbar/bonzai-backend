// The extended control (AP-42) of the simulated printer (`MOCK_HARDWARE=true`, `MOCK_PRINTER=simulation`): the same
// rules as the real control service (src/services/printer/control-rules.ts), plausible answers, and their effect on
// the simulated reading, so that the app and the panel can be built against it:
//   - temperatures: the target at once, the current value following it over time (the nozzle most of the way in
//     about 15 s, the bed in about 45 s), cooling towards the room when switched off
//   - fans and the airduct mode: kept and answered, the fan in the printer's steps of 0 to 15. The snapshot has no
//     fields for them yet (to-do `snapshot-completion`); the answers carry them
//   - moves, homing, a G-code line: answered `sent` with the printer's `success`; nothing changes
//   - load and unload: the change walks through the AMS states of the recording `filament-change` – `ams_status` 261,
//     262, 263 and then 768 for a load (the slot in use from the first third on), 258, 259, 260 and then 0 for an
//     unload (the slot free for the last third) – shortened to `MOCK_FILAMENT_TIMELINE`. Meanwhile the mock is busy
//     and refuses what the real control refuses during a change
// When the simulation's own print begins, it takes over the heaters and the feed, as a print's G-code does.
// The simulated trays carry no nozzle temperatures unless a slot was written; for the rules the mock gives a filled
// slot the range of its material, as the real AMS reports one for every loaded slot.

import { unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import {
  AIRDUCT_MODE_ID,
  buildAirductCommand,
  buildFanCommand,
  buildGcodeLineCommand,
  buildMoveCommand,
  buildTemperatureCommand,
  type SlotAddress,
} from '../../services/printer/commands.ts';
import {
  requireAirductAllowed,
  requireFanAllowed,
  requireGcodeAllowed,
  requireLoadAllowed,
  requireMoveAllowed,
  requireTemperatureAllowed,
  requireUnloadAllowed,
  stepPercent,
  type ControlContext,
} from '../../services/printer/control-rules.ts';
import type { PlateView } from '../../services/printer/control.ts';
import type { ExtendedPrinterControl } from '../../services/printer/extended-control.ts';
import type { Feed, SlotDetail } from '../../services/printer/model.ts';
import type {
  AirductMode,
  CommandSentResult,
  Fan,
  FilamentChangeResult,
  Heater,
  SentCommand,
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

type HeaterOverride = { target: number; from: number; atMs: number };
type FilamentChange = {
  action: 'load' | 'unload';
  address: SlotAddress;
  startMs: number;
  durationMs: number;
};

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
  timeline?: { loadMs: number; unloadMs: number };
};

const round1 = (value: number) => Math.round(value * 10) / 10;

export function createSimulatedExtendedControl({
  reading,
  slots,
  plate,
  queueActive,
  otherBusy,
  log,
  now,
  nowMs,
  timeline = MOCK_FILAMENT_TIMELINE,
}: SimulatedExtendedOptions) {
  let heaters: Partial<Record<Heater, HeaterOverride>> = {};
  const fans: Record<Fan, number> = { part: 0, aux: 0 };
  let airduct: AirductMode = 'cooling';
  /** What a finished change left in the extruder; `null`: as the simulation says. */
  let feedOverride: SlotAddress | 'none' | null = null;
  let change: FilamentChange | null = null;

  /** Ends a change whose time is up. */
  function settle(): void {
    if (change === null || nowMs() - change.startMs < change.durationMs) return;
    feedOverride = change.action === 'load' ? { ...change.address } : 'none';
    log.info('Simulated filament change finished', { action: change.action });
    change = null;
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

  function heaterNow(heater: Heater, h: HeaterOverride): Temperature {
    const goal = h.target === 0 ? AMBIENT : h.target;
    const elapsed = Math.max(0, nowMs() - h.atMs);
    return {
      current: round1(goal + (h.from - goal) * Math.exp(-elapsed / HEAT_TAU_MS[heater])),
      target: h.target,
    };
  }

  function overlay(base: PrinterReading): PrinterReading {
    if (!base.connection.reachable) return base;
    if (ACTIVE.has(base.state)) {
      // The print takes over: its G-code sets the heaters and feeds from its slots.
      heaters = {};
      feedOverride = null;
      change = null;
      return base;
    }
    settle();
    let result = base;
    const nozzle = heaters.nozzle;
    const bed = heaters.bed;
    if (nozzle || bed) {
      result = {
        ...result,
        temperatures: {
          ...result.temperatures,
          ...(nozzle ? { nozzle: heaterNow('nozzle', nozzle) } : {}),
          ...(bed ? { bed: heaterNow('bed', bed) } : {}),
        },
      };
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
      busy: change !== null || otherBusy(),
      queueActive: queueActive(),
      plate: plate().state,
      feed: feedOf(printer),
      slots: slotsWithRanges(printer),
      airduct: {
        current: AIRDUCT_MODE_ID[airduct],
        modes: [AIRDUCT_MODE_ID.cooling, AIRDUCT_MODE_ID.heating],
      },
    };
  }

  const sent = (command: SentCommand): CommandSentResult => {
    log.info('Simulated printer took command', { command });
    return { status: 'sent', command, sent_at: now(), printer_reply: 'success' };
  };

  function startChange(action: 'load' | 'unload', address: SlotAddress): FilamentChangeResult {
    change = {
      action,
      address: { ...address },
      startMs: nowMs(),
      durationMs: action === 'load' ? timeline.loadMs : timeline.unloadMs,
    };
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
      const printer = current();
      requireTemperatureAllowed(context(printer));
      const from = printer.temperatures[heater].current ?? AMBIENT;
      heaters = { ...heaters, [heater]: { target, from, atMs: nowMs() } };
      log.info('Simulated printer confirmed command', { command: 'gcode_line', heater, target });
      return { heater, target, confirmed_at: now() };
    },

    async setFan(fan, percent) {
      buildFanCommand('mock', fan, percent);
      requireFanAllowed(context(current()));
      fans[fan] = percent;
      log.info('Simulated printer confirmed command', { command: 'gcode_line', fan, percent });
      const step = Math.round((percent * 15) / 100);
      return { fan, percent, reported_percent: stepPercent(step), confirmed_at: now() };
    },

    async setAirduct(mode) {
      buildAirductCommand('mock', mode);
      requireAirductAllowed(context(current()), mode);
      airduct = mode;
      log.info('Simulated printer confirmed command', { command: 'set_airduct', mode });
      return { mode, confirmed_at: now() };
    },

    async moveAxis(axis, distanceMm) {
      buildMoveCommand('mock', axis, distanceMm);
      requireMoveAllowed(context(current()));
      return sent('move');
    },

    async home() {
      requireMoveAllowed(context(current()));
      return sent('home');
    },

    async sendGcodeLine(line) {
      buildGcodeLineCommand('mock', line);
      requireGcodeAllowed(context(current()));
      return sent('gcode_line');
    },

    async loadFilament(address) {
      requireLoadAllowed(context(current()), address);
      return startChange('load', address);
    },

    async unloadFilament() {
      const { from } = requireUnloadAllowed(context(current()));
      return startChange('unload', from);
    },
  };

  return {
    control,
    overlay,
    /** A filament change runs. */
    busy: (): boolean => {
      settle();
      return change !== null;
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
    fans: (): Readonly<Record<Fan, number>> => ({ ...fans }),
    airduct: (): AirductMode => airduct,
  };
}

export type SimulatedExtendedControl = ReturnType<typeof createSimulatedExtendedControl>;
