// A simulated printer for development without hardware (`MOCK_HARDWARE=true`): made-up but plausible states,
// driven by the clock, so that the app's printer view has something that moves. Not derived from recordings and
// not a model of the protocol – the replay of real recordings (step 1.9) comes beside it.
//
// One cycle lasts 8 minutes and repeats:
//
//   0:00  idle            the printer is cold and waits
//   1:00  preparing       a print begins: nozzle and bed heat up
//   1:30  printing        progress and layers count up, filament goes down
//   3:30  paused          30 s, with the door open
//   4:00  printing        again
//   6:30  finished        the heaters are off and cool down   (every second cycle: failed at 5:00 instead)
//   7:30  unreachable     30 s without a connection; the last values stay, the state is unknown
//   8:00  the next cycle
//
// Everything is a pure function of the time since the start, so a test can look at any moment.

import { isoNow } from '../../lib/time.ts';
import type { AmsTray, PrinterReading, PrinterStateName, Temperature } from '../../shared/printer.ts';
import { firmwareCheck } from '../../services/printer/firmware.ts';
import { namedAirductMode, namedStage } from '../../services/printer/model.ts';
import type { PrinterStateSource } from '../../services/printer/source.ts';

const S = 1000;

/** Start of each phase within a cycle, in milliseconds. */
export const SIMULATION_TIMELINE = {
  preparing: 60 * S,
  printing: 90 * S,
  pause: 210 * S,
  resume: 240 * S,
  /** In a cycle that fails, the print ends here. */
  failure: 300 * S,
  finished: 390 * S,
  unreachable: 450 * S,
  cycle: 480 * S,
} as const;

const T = SIMULATION_TIMELINE;
/** Time the print head actually prints in a cycle that finishes. */
const PRINT_MS = T.finished - T.printing - (T.resume - T.pause);
const LAYERS = 120;
const AMBIENT = 22;
const NOZZLE_TARGET = 220;
const BED_TARGET = 55;
const JOB_NAMES = ['bracket', 'cable clip'];

/** Every second cycle (1, 3, …) ends in a failed print. */
export const cycleFails = (cycle: number): boolean => cycle % 2 === 1;

/** Milliseconds of printing up to `at` within a cycle (pauses do not count). */
function printedMs(at: number): number {
  if (at < T.printing) return 0;
  const untilPause = Math.min(at, T.pause) - T.printing;
  const afterPause = at > T.resume ? at - T.resume : 0;
  return Math.min(untilPause + afterPause, PRINT_MS);
}

function stateAt(at: number, fails: boolean): PrinterStateName {
  if (at < T.preparing) return 'idle';
  if (at < T.printing) return 'preparing';
  if (fails && at >= T.failure) return 'failed';
  if (at >= T.finished) return 'finished';
  if (at >= T.pause && at < T.resume) return 'paused';
  return 'printing';
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Heats linearly towards the target while heating, holds it while printing, cools off exponentially afterwards. */
function heater(target: number, at: number, endedAt: number | null): Temperature {
  if (at < T.preparing) return { current: AMBIENT, target: 0 };
  if (endedAt !== null && at >= endedAt) {
    const cooled = AMBIENT + (target - AMBIENT) * Math.exp(-(at - endedAt) / (40 * S));
    return { current: round1(cooled), target: 0 };
  }
  if (at < T.printing) {
    const share = (at - T.preparing) / (T.printing - T.preparing);
    return { current: round1(AMBIENT + (target - AMBIENT) * share), target };
  }
  // A small, steady wobble around the target, as a real heater shows.
  return { current: round1(target + Math.sin(at / (7 * S)) * 0.8), target };
}

function trays(progress: number, feeding: boolean): AmsTray[] {
  const none = {
    name: null,
    color_hex: null,
    remain_percent: null,
    bambu_spool: null,
    material: null,
    filament_id: null,
  };
  return [
    {
      slot: 0,
      present: true,
      material: 'PLA',
      name: 'PLA Basic',
      color_hex: '#FFFFFF',
      remain_percent: 80 - Math.floor(progress / 20),
      // A 1 kg spool, as its tag says.
      nominal_weight_g: 1000,
      bambu_spool: true,
      in_use: feeding,
      filament_id: 'GFA00',
    },
    {
      slot: 1,
      present: true,
      material: 'PETG',
      name: 'PETG',
      color_hex: '#1A1A1A',
      // A spool without a Bambu tag: the printer does not know how much is left.
      remain_percent: null,
      bambu_spool: false,
      in_use: false,
      filament_id: 'GFG99',
    },
    {
      slot: 2,
      present: true,
      material: 'PLA',
      name: 'PLA Matte',
      color_hex: '#FFAA00',
      remain_percent: 35,
      nominal_weight_g: 1000,
      bambu_spool: true,
      in_use: false,
      filament_id: 'GFA01',
    },
    { slot: 3, present: false, ...none, in_use: false },
  ];
}

/**
 * The stage, the fans and the air duct in the P2S's own numbers (src/services/printer/model.ts): homing, then heating
 * the nozzle while preparing, `printing` also while paused, no stage outside a print; the part cooling fan while
 * printing, the chamber fan at 50 % while preparing, the heat break fan while the nozzle is warm; the air duct in the
 * mode the recordings show.
 */
function activity(
  state: PrinterStateName,
  at: number,
  nozzle: Temperature,
): Pick<PrinterReading, 'stage' | 'fans' | 'airduct_mode'> {
  const preparing = state === 'preparing';
  const stage = preparing
    ? at < T.preparing + 15 * S
      ? 13
      : 7
    : state === 'printing' || state === 'paused'
      ? 0
      : -1;
  return {
    stage: namedStage(stage),
    fans: {
      part_cooling_percent: state === 'printing' ? 60 : 0,
      chamber_percent: preparing ? 50 : 0,
      heatbreak_percent: (nozzle.current ?? 0) >= 50 ? 100 : 0,
    },
    airduct_mode: namedAirductMode(1),
  };
}

/** The simulated reading `elapsedMs` after the start of the simulation at `startMs` (epoch milliseconds). */
export function simulatedReading(startMs: number, elapsedMs: number): PrinterReading {
  const elapsed = Math.max(0, elapsedMs);
  const cycle = Math.floor(elapsed / T.cycle);
  const cycleStart = startMs + cycle * T.cycle;
  const iso = (offset: number) => isoNow(new Date(cycleStart + offset));
  const fails = cycleFails(cycle);
  const endedAt = fails ? T.failure : T.finished;

  const inCycle = elapsed - cycle * T.cycle;
  const reachable = inCycle < T.unreachable;
  // While unreachable, the last values stay as they were when the connection broke.
  const at = reachable ? inCycle : T.unreachable;
  const state = stateAt(at, fails);

  const progress = Math.floor((printedMs(Math.min(at, endedAt)) / PRINT_MS) * 100);
  const working = state === 'preparing' || state === 'printing' || state === 'paused';
  const remainingMs = PRINT_MS - printedMs(at);
  const nozzle = heater(NOZZLE_TARGET, at, endedAt);

  return {
    connection: {
      reachable,
      since: reachable ? iso(0) : iso(T.unreachable),
      last_report_at: iso(at),
    },
    state: reachable ? state : 'unknown',
    job:
      state === 'idle'
        ? null
        : {
            name: JOB_NAMES[cycle % JOB_NAMES.length] ?? null,
            plate: 1,
            progress_percent: progress,
            layer_current: Math.floor((progress / 100) * LAYERS),
            layer_total: LAYERS,
            remaining_minutes: working ? Math.ceil(remainingMs / (60 * S)) : 0,
            started_at: iso(T.preparing),
          },
    temperatures: {
      nozzle,
      bed: heater(BED_TARGET, at, endedAt),
      chamber: { current: round1(AMBIENT + (working ? 8 : 0)), target: null },
    },
    ams: [
      {
        id: 0,
        humidity_percent: 18,
        humidity_level: 4,
        drying: {
          active: false,
          filament: null,
          temperature_c: null,
          duration_hours: null,
          remaining_minutes: 0,
          reason_codes: [],
        },
        temperature: 24,
        firmware: '00.00.07.00',
        trays: trays(progress, working),
      },
    ],
    external_spool: {
      present: false,
      material: null,
      name: null,
      color_hex: null,
      remain_percent: null,
      bambu_spool: null,
      in_use: false,
      filament_id: null,
    },
    firmware: {
      printer: '01.02.00.00',
      modules: [{ name: 'ota', product: 'Bambu Lab P2S', version: '01.02.00.00' }],
      // Older than the tested firmware, so that the app and the panel have the firmware note to show.
      check: firmwareCheck('01.02.00.00'),
    },
    usb_stick: true,
    door_open: state === 'paused',
    speed_level: 'standard',
    chamber_light: true,
    nozzle_diameter: 0.4,
    ...activity(state, at, nozzle),
  };
}

export type SimulationOptions = {
  /** The wall clock; the simulation starts at its first reading. */
  now?: () => Date;
};

/** A printer state source that walks through the scenarios above. Named as a simulation in every snapshot. */
export function createPrinterSimulation({
  now = () => new Date(),
}: SimulationOptions = {}): PrinterStateSource {
  const startMs = now().getTime();
  return {
    kind: 'simulation',
    current: () => simulatedReading(startMs, now().getTime() - startMs),
  };
}
