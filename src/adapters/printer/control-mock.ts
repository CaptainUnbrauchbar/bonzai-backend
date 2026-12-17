// Controllable mock wrapper around `PrinterStateSource` for `MOCK_HARDWARE=true` (`MOCK_PRINTER=simulation`).
// Enforces the exact same safety rules as the real `PrinterControlService` (reachability, plate clearance on
// print start, valid state transitions and `project_file` validation) and reflects confirmed changes in the
// simulated snapshot so the app and touch panel can exercise control actions without hardware.

import { conflict, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { PrinterReading, PrinterStateName, SpeedLevel } from '../../shared/printer.ts';
import { buildProjectFileCommand } from '../../services/printer/commands.ts';
import type { PrinterControlService } from '../../services/printer/control.ts';
import type { PrinterStateSource } from '../../services/printer/source.ts';
import type { PlateState } from '../../services/queue/machine.ts';

const ACTIVE_STATES = new Set<PrinterStateName>(['preparing', 'printing', 'paused']);
const READY_FOR_START_STATES = new Set<PrinterStateName>(['idle', 'finished', 'failed']);

export type SimulatedControlOptions = {
  source: PrinterStateSource;
  plate: () => { state: PlateState };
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
  let startedJobName: string | null = null;
  let startedPlate: number | null = null;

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
          startedJobName !== null && (state === 'preparing' || state === 'printing' || state === 'paused')
            ? {
                name: startedJobName,
                plate: startedPlate ?? 1,
                progress_percent: reading.job?.progress_percent ?? 0,
                layer_current: reading.job?.layer_current ?? 0,
                layer_total: reading.job?.layer_total ?? 120,
                remaining_minutes: reading.job?.remaining_minutes ?? 30,
                started_at: reading.job?.started_at ?? now(),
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
      startedJobName = null;
      startedPlate = null;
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

    async startPrint(input) {
      // Reuse the exact payload validator so malformed inputs fail identically in mock mode.
      buildProjectFileCommand('mock', input);
      const reading = requireReachable();
      if (plate().state !== 'clear') throw conflict((m) => m.control.plateNotClear);
      if (!READY_FOR_START_STATES.has(reading.state)) throw conflict((m) => m.control.printerBusy);
      if (reading.usb_stick !== true) throw conflict((m) => m.control.noUsbStick);
      stateOverride = 'preparing';
      startedJobName = input.subtaskName?.trim() || input.fileName.replace(/\.gcode\.3mf$/i, '');
      startedPlate = input.plate;
      log.info('Simulated printer confirmed command', { command: 'project_file' });
      return { state: 'preparing', task_id: input.taskId.trim(), confirmed_at: now() };
    },
  };

  return { source: wrappedSource, control };
}
