// Printer print start (`project_file`) and basic control (pause, resume, stop, speed, light) with safety rules
// and report-based confirmation (AP-24; development plan invariant #8). No Hono imports.
//
// Rules enforced here:
//   - Every command requires a reachable printer and waits for a status report arriving *after* publishing that
//     shows the new state; otherwise it fails with `timeout` (504) and a localised message.
//   - If the printer answers our `sequence_id` with `result: "FAIL"`, the command fails fast instead of waiting
//     for the timeout (e.g. `reason: "ERROR STATE"` during a filament load purge).
//   - If the MQTT connection drops while waiting, the command fails fast with `unavailable` (503).
//   - `startPrint` enforces the safety gate directly as defence in depth: plate MUST be `clear`, printer MUST
//     be reachable and ready (`idle` / `finished` / `failed`), USB stick MUST be present, and no filament change
//     purge (`ams_status >> 8 === 1`) may be running.

import { nodeTimers, type PrinterCommandTransport, type Timers } from '../../adapters/printer/connection.ts';
import { AppError, conflict, gatewayTimeout, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type {
  LightControlResult,
  PrinterControlResult,
  SpeedControlResult,
  StartPrintInput,
  StartPrintResult,
} from '../../shared/control.ts';
import type { SpeedLevel } from '../../shared/printer.ts';
import type { PlateState } from '../queue/machine.ts';
import {
  buildLightCommand,
  buildPrintControlCommand,
  buildPrintSpeedCommand,
  buildProjectFileCommand,
  type PrinterCommand,
} from './commands.ts';
import type { PrinterStatus } from './model.ts';
import type { PrinterState, PrinterStateListener, PrinterStateUpdate } from './state.ts';

export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const DEFAULT_START_TIMEOUT_MS = 20_000;

export interface PrinterControlService {
  pause(): Promise<PrinterControlResult>;
  resume(): Promise<PrinterControlResult>;
  stop(): Promise<PrinterControlResult>;
  setSpeed(level: SpeedLevel): Promise<SpeedControlResult>;
  setLight(on: boolean): Promise<LightControlResult>;
  /**
   * Sends `project_file` and waits until a status report confirms the print is `preparing` or `printing`.
   * Not exposed as a raw HTTP bypass route: callers must go through the queue and pre-flight, and `startPrint`
   * itself enforces that the plate is `clear`, the printer is ready, a USB stick is inserted, and no filament
   * change is in progress.
   */
  startPrint(input: StartPrintInput): Promise<StartPrintResult>;
}

export type ObservablePrinterState = {
  state(): PrinterState;
  subscribe(listener: PrinterStateListener): () => void;
};

export type PrinterControlOptions = {
  store: ObservablePrinterState;
  transport: PrinterCommandTransport;
  /** Reads the live plate state of the queue; `startPrint` refuses anything other than `clear`. */
  plate: () => { state: PlateState };
  log: Logger;
  timers?: Timers;
  now?: () => string;
  commandTimeoutMs?: number;
  startTimeoutMs?: number;
};

const ACTIVE_STATES = new Set(['preparing', 'printing', 'paused']);
const READY_FOR_START_STATES = new Set(['idle', 'finished', 'failed']);

export function createPrinterControlService({
  store,
  transport,
  plate,
  log,
  timers = nodeTimers,
  now = () => isoNow(),
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
}: PrinterControlOptions): PrinterControlService {
  let sequence = 20_000;
  const nextSequenceId = () => {
    sequence += 1;
    return String(sequence);
  };

  function requireReachable(): PrinterState {
    const current = store.state();
    if (!current.connection.reachable) {
      throw unavailable((m) => m.control.printerUnreachable);
    }
    return current;
  }

  async function sendAndConfirm<T>(
    command: PrinterCommand,
    timeoutMs: number,
    timeoutError: () => AppError,
    matchStatus: (status: PrinterStatus, confirmedAt: string) => T | null,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: unknown = null;

      const finish = (outcome: { ok: true; value: T } | { ok: false; error: AppError }) => {
        if (settled) return;
        settled = true;
        if (timer !== null) timers.clearTimeout(timer);
        unsubscribe();
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
      };

      const onUpdate = (update: PrinterStateUpdate) => {
        if (settled) return;

        if (update.event.type === 'disconnected') {
          log.warn('Printer disconnected while waiting for command confirmation', {
            command: command.command,
          });
          finish({ ok: false, error: unavailable((m) => m.control.connectionLost) });
          return;
        }

        const reply = update.reply;
        if (
          reply &&
          reply.namespace === command.namespace &&
          reply.command === command.command &&
          reply.sequence_id === command.sequenceId &&
          !reply.ok
        ) {
          log.warn('Printer refused command', {
            command: command.command,
            reason: reply.reason ?? 'unknown',
            err_code: reply.error_code,
          });
          const isErrorState = reply.reason?.toUpperCase() === 'ERROR STATE';
          finish({
            ok: false,
            error: isErrorState
              ? conflict((m) => m.control.printerBusy)
              : unavailable((m) => m.control.printerRefused),
          });
          return;
        }

        if (update.isStatusReport && update.state.status) {
          const confirmedAt = update.event.type === 'message' ? update.event.at : now();
          const matched = matchStatus(update.state.status, confirmedAt);
          if (matched !== null) {
            log.info('Printer confirmed command', { command: command.command });
            finish({ ok: true, value: matched });
          }
        }
      };

      // Subscribe BEFORE publishing so a fast report or immediate FAIL reply can never be missed.
      const unsubscribe = store.subscribe(onUpdate);
      timer = timers.setTimeout(() => {
        log.warn('Printer did not confirm command in time', {
          command: command.command,
          timeout_ms: timeoutMs,
        });
        finish({ ok: false, error: timeoutError() });
      }, timeoutMs);

      Promise.resolve()
        .then(() => transport.publish(command.payload))
        .catch((err: unknown) => {
          const code = (err as { code?: unknown } | null)?.code;
          log.warn('Failed to publish printer command', {
            command: command.command,
            err_code: typeof code === 'string' ? code : 'UNKNOWN',
          });
          finish({ ok: false, error: unavailable((m) => m.control.connectionLost) });
        });
    });
  }

  return {
    async pause() {
      const current = requireReachable();
      const state = current.status?.state ?? 'unknown';
      if (state === 'paused') throw conflict((m) => m.control.alreadyPaused);
      if (state !== 'printing' && state !== 'preparing') {
        throw conflict((m) => m.control.notPrinting);
      }
      const cmd = buildPrintControlCommand(nextSequenceId(), 'pause');
      return sendAndConfirm(
        cmd,
        commandTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutPause),
        (status, confirmedAt) =>
          status.state === 'paused' ? { state: 'paused', confirmed_at: confirmedAt } : null,
      );
    },

    async resume() {
      const current = requireReachable();
      const state = current.status?.state ?? 'unknown';
      if (state !== 'paused') {
        throw conflict((m) => m.control.notPaused);
      }
      const cmd = buildPrintControlCommand(nextSequenceId(), 'resume');
      return sendAndConfirm(
        cmd,
        commandTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutResume),
        (status, confirmedAt) =>
          status.state === 'printing' || status.state === 'preparing'
            ? { state: status.state, confirmed_at: confirmedAt }
            : null,
      );
    },

    async stop() {
      const current = requireReachable();
      const state = current.status?.state ?? 'unknown';
      if (!ACTIVE_STATES.has(state)) {
        throw conflict((m) => m.control.nothingToStop);
      }
      const cmd = buildPrintControlCommand(nextSequenceId(), 'stop');
      return sendAndConfirm(
        cmd,
        commandTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutStop),
        (status, confirmedAt) =>
          status.state === 'failed' || status.state === 'idle'
            ? { state: status.state, confirmed_at: confirmedAt }
            : null,
      );
    },

    async setSpeed(level) {
      const current = requireReachable();
      const state = current.status?.state ?? 'unknown';
      if (!ACTIVE_STATES.has(state)) {
        throw conflict((m) => m.control.notPrinting);
      }
      const cmd = buildPrintSpeedCommand(nextSequenceId(), level);
      return sendAndConfirm(
        cmd,
        commandTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutSpeed),
        (status, confirmedAt) =>
          status.speed_level === level ? { speed_level: level, confirmed_at: confirmedAt } : null,
      );
    },

    async setLight(on) {
      requireReachable();
      const cmd = buildLightCommand(nextSequenceId(), on, 'chamber_light');
      return sendAndConfirm(
        cmd,
        commandTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutLight),
        (status, confirmedAt) =>
          status.chamber_light === on ? { chamber_light: on, confirmed_at: confirmedAt } : null,
      );
    },

    async startPrint(input) {
      const cmd = buildProjectFileCommand(nextSequenceId(), input);
      const current = requireReachable();
      if (plate().state !== 'clear') {
        throw conflict((m) => m.control.plateNotClear);
      }
      const status = current.status;
      if (!status || !READY_FOR_START_STATES.has(status.state)) {
        throw conflict((m) => m.control.printerBusy);
      }
      if (status.usb_stick !== true) {
        throw conflict((m) => m.control.noUsbStick);
      }
      if (status.filament_changing) {
        throw conflict((m) => m.control.filamentChanging);
      }

      const expectedTaskId = input.taskId.trim();
      return sendAndConfirm(
        cmd,
        startTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutStart),
        (next, confirmedAt) => {
          if (next.state !== 'preparing' && next.state !== 'printing') return null;
          if (next.job?.task_id && next.job.task_id !== expectedTaskId) return null;
          return { state: next.state, task_id: expectedTaskId, confirmed_at: confirmedAt };
        },
      );
    },
  };
}

/** Control service used when the printer source is read-only (for example `MOCK_PRINTER=replay`). */
export function createReadOnlyPrinterControl(log: Logger): PrinterControlService {
  const refuse = (action: string): Promise<never> => {
    log.debug('Refused printer control command in read-only mode', { action });
    return Promise.reject(unavailable((m) => m.control.readOnlyMode));
  };
  return {
    pause: () => refuse('pause'),
    resume: () => refuse('resume'),
    stop: () => refuse('stop'),
    setSpeed: () => refuse('speed'),
    setLight: () => refuse('light'),
    startPrint: () => refuse('start'),
  };
}
