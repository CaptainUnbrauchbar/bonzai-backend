// Controllable mock wrapper around `PrinterStateSource` for `MOCK_HARDWARE=true` (`MOCK_PRINTER=simulation`).
// Enforces the same rules as the real `PrinterControlService` – reachability, valid state transitions, and for the
// start the same gate (`prepareStart`: the pre-flight of phase `start` and the released mapping) – and reflects
// confirmed changes in the simulated snapshot so the app and touch panel can exercise control actions without
// hardware. The simulation has no reports, so there is no report age to check, and no filament change.
//
// A print it starts runs a short timeline of its own (preparing, printing, finished) under the `task_id` it was
// sent with, as the P2S does: `printRefOf` names it to the queue's watcher by that `task_id`, so that the queue
// runner's job walks STARTING → PRINTING → COMPLETED with mock hardware.

import { conflict, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { PrinterReading, PrinterStateName, SpeedLevel } from '../../shared/printer.ts';
import { prepareStart, type PlateView, type PrinterControlService } from '../../services/printer/control.ts';
import type { PrinterStateSource } from '../../services/printer/source.ts';
import { simulatedPrintRef } from '../../services/queue/wiring.ts';

const ACTIVE_STATES = new Set<PrinterStateName>(['preparing', 'printing', 'paused']);

/** How long a print started by the mock prepares and prints. */
export const MOCK_PRINT_TIMELINE = { prepareMs: 5_000, printMs: 60_000 } as const;

export type SimulatedControlOptions = {
  source: PrinterStateSource;
  plate: () => PlateView;
  log: Logger;
  now?: () => string;
  /** The clock of the mock's own print, in milliseconds. */
  nowMs?: () => number;
  timeline?: { prepareMs: number; printMs: number };
};

/** A print the mock started: kept fixed, so that the job looks the same in every reading. */
type MockPrint = {
  name: string;
  plate: number;
  startedAt: string;
  taskId: string;
  startMs: number;
  /** Milliseconds spent paused before the current pause. */
  pausedMs: number;
  pausedAt: number | null;
  stopped: boolean;
};

export function createSimulatedPrinterControl({
  source,
  plate,
  log,
  now = () => isoNow(),
  nowMs = () => Date.now(),
  timeline = MOCK_PRINT_TIMELINE,
}: SimulatedControlOptions): {
  source: PrinterStateSource;
  control: PrinterControlService;
  /** How the queue's watcher names the print of a reading: the mock's own by its `task_id`. */
  printRefOf: (reading: PrinterReading) => string | null;
} {
  /** For the simulation's own print, which the mock does not run: what a command made of it. */
  let stateOverride: PrinterStateName | null = null;
  let speedOverride: SpeedLevel | null = null;
  let lightOverride: boolean | null = null;
  let detectedPlateOverride: { id: string; type: PlateView['type'] } | null = null;
  let print: MockPrint | null = null;

  /** Milliseconds the mock's print has been running, pauses left out. */
  const runMs = (p: MockPrint): number => (p.pausedAt ?? nowMs()) - p.startMs - p.pausedMs;

  const printState = (p: MockPrint): PrinterStateName => {
    if (p.stopped) return 'failed';
    if (p.pausedAt !== null) return 'paused';
    const ms = runMs(p);
    if (ms < timeline.prepareMs) return 'preparing';
    return ms < timeline.prepareMs + timeline.printMs ? 'printing' : 'finished';
  };

  const wrappedSource: PrinterStateSource = {
    kind: source.kind,
    current(): PrinterReading {
      const reading = source.current();
      if (!reading.connection.reachable) return reading;
      const base = {
        ...reading,
        speed_level: speedOverride ?? reading.speed_level ?? 'standard',
        chamber_light: lightOverride ?? reading.chamber_light ?? true,
        ...(detectedPlateOverride
          ? {
              detected_plate_id: detectedPlateOverride.id,
              detected_plate_type: detectedPlateOverride.type,
            }
          : {}),
      };
      if (print === null) return { ...base, state: stateOverride ?? reading.state };

      const state = printState(print);
      const printedMs = Math.min(Math.max(0, runMs(print) - timeline.prepareMs), timeline.printMs);
      const progress = Math.floor((printedMs / timeline.printMs) * 100);
      const layers = reading.job?.layer_total ?? 120;
      return {
        ...base,
        state,
        job: {
          name: print.name,
          plate: print.plate,
          progress_percent: progress,
          layer_current: Math.floor((progress / 100) * layers),
          layer_total: layers,
          remaining_minutes: ACTIVE_STATES.has(state)
            ? Math.ceil((timeline.printMs - printedMs) / 60_000)
            : 0,
          started_at: print.startedAt,
        },
      };
    },
  };

  const printRefOf = (reading: PrinterReading): string | null =>
    print !== null && reading.job?.started_at === print.startedAt && reading.job.name === print.name
      ? print.taskId
      : simulatedPrintRef(reading);

  function requireReachable(): PrinterReading {
    const reading = wrappedSource.current();
    if (!reading.connection.reachable) {
      throw unavailable((m) => m.control.printerUnreachable);
    }
    return reading;
  }

  const control: PrinterControlService = {
    async pause() {
      const reading = requireReachable();
      if (reading.state === 'paused') throw conflict((m) => m.control.alreadyPaused);
      if (reading.state !== 'printing' && reading.state !== 'preparing') {
        throw conflict((m) => m.control.notPrinting);
      }
      if (print) print.pausedAt = nowMs();
      else stateOverride = 'paused';
      log.info('Simulated printer confirmed command', { command: 'pause' });
      return { state: 'paused', confirmed_at: now() };
    },

    async resume() {
      const reading = requireReachable();
      if (reading.state !== 'paused') throw conflict((m) => m.control.notPaused);
      if (print && print.pausedAt !== null) {
        print.pausedMs += nowMs() - print.pausedAt;
        print.pausedAt = null;
      } else {
        stateOverride = 'printing';
      }
      log.info('Simulated printer confirmed command', { command: 'resume' });
      return { state: 'printing', confirmed_at: now() };
    },

    async ignore() {
      const reading = requireReachable();
      if (reading.state !== 'paused') throw conflict((m) => m.control.notPaused);
      if (print && print.pausedAt !== null) {
        print.pausedMs += nowMs() - print.pausedAt;
        print.pausedAt = null;
      } else {
        stateOverride = 'printing';
      }
      log.info('Simulated printer confirmed command', { command: 'ignore' });
      return { state: 'printing', confirmed_at: now() };
    },

    async stop() {
      const reading = requireReachable();
      if (!ACTIVE_STATES.has(reading.state)) throw conflict((m) => m.control.nothingToStop);
      // The P2S reports a stopped print as FAILED under its task_id (spike B).
      if (print) print.stopped = true;
      else stateOverride = 'failed';
      log.info('Simulated printer confirmed command', { command: 'stop' });
      return { state: 'failed', confirmed_at: now() };
    },

    async setSpeed(level) {
      const reading = requireReachable();
      if (!ACTIVE_STATES.has(reading.state)) throw conflict((m) => m.control.notPrinting);
      speedOverride = level;
      log.info('Simulated printer confirmed command', { command: 'print_speed', level });
      return { speed_level: level, confirmed_at: now() };
    },

    async setLight(on) {
      requireReachable();
      lightOverride = on;
      log.info('Simulated printer confirmed command', { command: 'ledctrl', on });
      return { chamber_light: on, confirmed_at: now() };
    },

    async detectPlate() {
      const reading = requireReachable();
      if (ACTIVE_STATES.has(reading.state)) throw conflict((m) => m.control.printerBusyForDetect);
      if (plate().state !== 'clear') throw conflict((m) => m.control.plateNotClearForDetect);
      const detectedType = plate().type ?? 'textured_plate';
      const detectedId =
        detectedType === 'eng_plate' ? 'P0501' : detectedType === 'textured_plate' ? 'P0101' : '00000';
      const resolvedType = detectedId === '00000' ? null : detectedType;
      lightOverride = true;
      detectedPlateOverride = { id: detectedId, type: resolvedType };
      log.info('Simulated printer confirmed command', {
        command: 'gcode_line',
        detected_plate_id: detectedId,
      });
      return {
        detected_plate_id: detectedId,
        detected_plate_type: resolvedType,
        plate_type: resolvedType ?? plate().type,
        confirmed_at: now(),
      };
    },

    async startPrint(input, beforeSend) {
      const reading = requireReachable();
      // The same gate as the real printer; the command it builds is what the real one would send.
      const command = prepareStart(input, 'mock', { reading, plate: plate(), filamentChanging: false });
      beforeSend();
      const subtask = command.payload.print?.subtask_name;
      print = {
        name: typeof subtask === 'string' ? subtask : input.fileName,
        plate: input.plate,
        startedAt: now(),
        taskId: input.taskId,
        startMs: nowMs(),
        pausedMs: 0,
        pausedAt: null,
        stopped: false,
      };
      log.info('Simulated printer confirmed command', { command: 'project_file' });
      return { state: 'preparing', task_id: input.taskId, confirmed_at: now() };
    },
  };

  return { source: wrappedSource, control, printRefOf };
}
