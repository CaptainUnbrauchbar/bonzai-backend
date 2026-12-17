// Controllable mock wrapper around `PrinterStateSource` for `MOCK_HARDWARE=true` (`MOCK_PRINTER=simulation`).
// Enforces the same rules as the real `PrinterControlService` – reachability, valid state transitions, and for the
// start the same gate (`prepareStart`: the pre-flight of phase `start` and the released mapping) – and reflects
// confirmed changes in the simulated snapshot so the app and touch panel can exercise control actions without
// hardware. The simulation has no reports, so there is no report age to check, and no filament change.

import { conflict, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { PrinterReading, PrinterStateName, SpeedLevel } from '../../shared/printer.ts';
import { prepareStart, type PlateView, type PrinterControlService } from '../../services/printer/control.ts';
import type { PrinterStateSource } from '../../services/printer/source.ts';

const ACTIVE_STATES = new Set<PrinterStateName>(['preparing', 'printing', 'paused']);

export type SimulatedControlOptions = {
  source: PrinterStateSource;
  plate: () => PlateView;
  log: Logger;
  now?: () => string;
};

export function createSimulatedPrinterControl({
  source,
  plate,
  log,
  now = () => isoNow(),
}: SimulatedControlOptions): { source: PrinterStateSource; control: PrinterControlService } {
  let stateOverride: PrinterStateName | null = null;
  let speedOverride: SpeedLevel | null = null;
  let lightOverride: boolean | null = null;
  /** The print the mock started: kept fixed, so that the job looks the same in every reading. */
  let started: { name: string; plate: number; startedAt: string } | null = null;

  const wrappedSource: PrinterStateSource = {
    kind: source.kind,
    current(): PrinterReading {
      const reading = source.current();
      if (!reading.connection.reachable) return reading;
      const state = stateOverride ?? reading.state;
      return {
        ...reading,
        state,
        job:
          started !== null && ACTIVE_STATES.has(state)
            ? {
                name: started.name,
                plate: started.plate,
                progress_percent: reading.job?.progress_percent ?? 0,
                layer_current: reading.job?.layer_current ?? 0,
                layer_total: reading.job?.layer_total ?? 120,
                remaining_minutes: reading.job?.remaining_minutes ?? 30,
                started_at: started.startedAt,
              }
            : reading.job,
        speed_level: speedOverride ?? reading.speed_level ?? 'standard',
        chamber_light: lightOverride ?? reading.chamber_light ?? true,
      };
    },
  };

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
      stateOverride = 'paused';
      log.info('Simulated printer confirmed command', { command: 'pause' });
      return { state: 'paused', confirmed_at: now() };
    },

    async resume() {
      const reading = requireReachable();
      if (reading.state !== 'paused') throw conflict((m) => m.control.notPaused);
      stateOverride = 'printing';
      log.info('Simulated printer confirmed command', { command: 'resume' });
      return { state: 'printing', confirmed_at: now() };
    },

    async stop() {
      const reading = requireReachable();
      if (!ACTIVE_STATES.has(reading.state)) throw conflict((m) => m.control.nothingToStop);
      stateOverride = 'failed';
      started = null;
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

    async startPrint(input, beforeSend) {
      const reading = requireReachable();
      // The same gate as the real printer; the command it builds is what the real one would send.
      const command = prepareStart(input, 'mock', { reading, plate: plate(), filamentChanging: false });
      beforeSend();
      stateOverride = 'preparing';
      const subtask = command.payload.print?.subtask_name;
      started = {
        name: typeof subtask === 'string' ? subtask : input.fileName,
        plate: input.plate,
        startedAt: now(),
      };
      log.info('Simulated printer confirmed command', { command: 'project_file' });
      return { state: 'preparing', task_id: input.taskId, confirmed_at: now() };
    },
  };

  return { source: wrappedSource, control };
}
