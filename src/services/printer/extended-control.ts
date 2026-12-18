// The extended control of the printer (AP-42) over MQTT: temperatures, fans, the airduct mode, moving the axes and
// homing, one free G-code line for the admin, loading and unloading an AMS slot. No Hono imports. It is part of the
// control service: `createPrinterControlService` builds it with its own reachability check (connected, a fresh
// report) and its lock (`busy()`); loading and unloading also wait, like the slot commands, until this connection's
// reports have carried the slot values (503 before). The rules are ./control-rules.ts, the payloads ./commands.ts.
// NOTHING OF IT IS TRIED AT THE PRINTER YET: docs/PRINTER_TESTS.md lists what the owner's session has to confirm.
//
// What confirms a command (scope section 4 item 2: done only when a report shows the new state):
//   temperature   a later report with the heater's target (`nozzle_target_temper`, `bed_target_temper`) at the value
//   fan           a later report with the fan's step (`cooling_fan_speed`, `big_fan1_speed`, read from the raw report:
//                 the snapshot has no fans yet) within one step of the speed; 15 s, as the report follows the fan
//                 speeding up or slowing down
//   airduct       a later report with `device.airduct.modeCur` at the mode (raw report as well)
//   gcode_line,   nothing: no report field says what a line, a move or homing did. The bridge publishes, waits up to
//   move, home    3 s for the printer's answer to its sequence id (FAIL → refused) and answers that it sent the
//                 command (`status: "sent"`, HTTP 202) – never that it is done
//   load, unload  a later report showing the filament change running (`ams_status` high byte 1). The answer comes then
//                 (`status: "started"`); the control stays busy until a report shows the change over, the connection
//                 drops or 5 minutes pass (`filament-change`: unload about 65 s, load about 155 s), so that the queue
//                 runner starts nothing meanwhile. A FAIL answer to `ams_change_filament` is no refusal: the screen's
//                 load in `filament-change` was answered `fail` and went on. Only `ERROR STATE` refuses.
// A FAIL answer to any other command refuses it at once (`ERROR STATE` 409, anything else 503); a lost connection
// while waiting is 503, the time limit 504.

import type { PrinterCommandTransport, Timers } from '../../adapters/printer/connection.ts';
import { AppError, conflict, gatewayTimeout, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import type {
  AirductControlResult,
  AirductMode,
  Axis,
  CommandSentResult,
  Fan,
  FanControlResult,
  FilamentChangeResult,
  Heater,
  SentCommand,
  TemperatureControlResult,
} from '../../shared/control.ts';
import type { Msg } from '../../shared/i18n/api/index.ts';
import {
  AIRDUCT_MODE_ID,
  buildAirductCommand,
  buildFanCommand,
  buildGcodeLineCommand,
  buildHomeCommand,
  buildLoadFilamentCommand,
  buildMoveCommand,
  buildTemperatureCommand,
  buildUnloadFilamentCommand,
  validateAmsSlotAddress,
  type PrinterCommand,
  type SlotAddress,
} from './commands.ts';
import {
  fanStepMatches,
  reportedAirduct,
  reportedFanStep,
  requireAirductAllowed,
  requireFanAllowed,
  requireGcodeAllowed,
  requireLoadAllowed,
  requireMoveAllowed,
  requireTemperatureAllowed,
  requireUnloadAllowed,
  stepPercent,
  type ControlContext,
} from './control-rules.ts';
import type { ObservablePrinterState, PlateView } from './control.ts';
import type { PrinterStatus } from './model.ts';
import type { CommandReply } from './report.ts';
import type { PrinterState } from './state.ts';

/** The commands of the extended control; part of `PrinterControlService`. */
export interface ExtendedPrinterControl {
  /** Sets a heater's target (`M104`/`M140`); confirmed by a report with the new target. 0 switches it off. */
  setTemperature(heater: Heater, target: number): Promise<TemperatureControlResult>;
  /** Sets a fan's speed (`M106`); confirmed by a report with the fan within one step of it. */
  setFan(fan: Fan, percent: number): Promise<FanControlResult>;
  /** Switches the airduct mode (`set_airduct`); confirmed by a report with the new `modeCur`. */
  setAirduct(mode: AirductMode): Promise<AirductControlResult>;
  /** Moves one axis by a small relative step. Sent, not confirmed. */
  moveAxis(axis: Axis, distanceMm: number): Promise<CommandSentResult>;
  /** Homes all axes (`G28`). Sent, not confirmed. */
  home(): Promise<CommandSentResult>;
  /** Sends one G-code line as it is. Sent, not confirmed. */
  sendGcodeLine(line: string): Promise<CommandSentResult>;
  /** Loads an AMS slot into the empty extruder; answers once a report shows the change running. */
  loadFilament(address: SlotAddress): Promise<FilamentChangeResult>;
  /** Unloads the AMS slot that is loaded; answers once a report shows the change running. */
  unloadFilament(): Promise<FilamentChangeResult>;
}

export type ExtendedTimeouts = {
  /** Until a report shows a heater's new target (the next report, about 1 s). */
  temperatureMs: number;
  /** Until a report shows the fan at its speed (`print-ams`: from full speed to step 1 in about 8 s). */
  fanMs: number;
  /** Until a report shows the new airduct mode. */
  airductMs: number;
  /** How long a command no report confirms waits for the printer's answer to it. */
  sentReplyMs: number;
  /** Until a report shows a filament change running (`filament-change`: about 2 s after the screen's command). */
  filamentStartMs: number;
  /** The longest the control stays busy with a filament change (load about 155 s, unload about 65 s). */
  filamentChangeMs: number;
};

export const DEFAULT_EXTENDED_TIMEOUTS: ExtendedTimeouts = {
  temperatureMs: 10_000,
  fanMs: 15_000,
  airductMs: 10_000,
  sentReplyMs: 3_000,
  filamentStartMs: 15_000,
  filamentChangeMs: 300_000,
};

export type ExtendedControlDeps = {
  store: ObservablePrinterState;
  transport: PrinterCommandTransport;
  log: Logger;
  timers: Timers;
  now: () => string;
  nextSequenceId: () => string;
  /** The printer if it may take a command now (connected, a fresh report); throws otherwise. */
  requireReachable: () => PrinterState;
  /**
   * As `requireReachable`, and the slot values are this connection's (the slots-fresh rule of the slot commands):
   * loading and unloading decide on the slot list, which after a reconnect may still be the one of before.
   */
  requireSlotValues: () => PrinterState;
  /** Whether a command sequence of the control is under way, this module's own included. */
  busy: () => boolean;
  /** The plate as the queue keeps it. */
  plate: () => PlateView;
  /** Whether the queue has an active job (uploading, starting, printing). */
  queueActive: () => boolean;
  timeouts?: Partial<ExtendedTimeouts>;
};

type Outcome<T> = { ok: true; value: T } | { ok: false; error: AppError };

type WatchSpec<T> = {
  command: PrinterCommand;
  timeoutMs: number;
  onTimeout: () => Outcome<T>;
  /** The printer's answer to this very command and sequence id; `null` keeps waiting. Default: FAIL refuses. */
  onReply?: (reply: CommandReply) => Outcome<T> | null;
  /** A status report that arrived after the publish; a value finishes. */
  onReport?: (state: PrinterState, at: string) => T | null;
};

/** The refusal a FAIL answer means: `ERROR STATE` is the printer's state (409), anything else 503. */
function refusalOf(reply: CommandReply): AppError {
  return reply.reason?.toUpperCase() === 'ERROR STATE'
    ? conflict((m) => m.control.printerBusy)
    : unavailable((m) => m.control.printerRefused);
}

const defaultReply = <T>(reply: CommandReply): Outcome<T> | null =>
  reply.ok ? null : { ok: false, error: refusalOf(reply) };

export function createExtendedControl({
  store,
  transport,
  log,
  timers,
  now,
  nextSequenceId,
  requireReachable,
  requireSlotValues,
  busy,
  plate,
  queueActive,
  timeouts = {},
}: ExtendedControlDeps): { control: ExtendedPrinterControl; busy: () => boolean } {
  const limits: ExtendedTimeouts = { ...DEFAULT_EXTENDED_TIMEOUTS, ...timeouts };
  /** Commands of this module published and not yet confirmed, refused or timed out. */
  let pending = 0;
  /** A filament change sent by the bridge has begun and is not over yet. */
  let changing = false;
  const ownBusy = () => pending > 0 || changing;

  /** What the rules see now; `requireReachable` guarantees a status. */
  function context(current: PrinterState): ControlContext {
    const status = current.status as PrinterStatus;
    return {
      state: status.state,
      filamentChanging: status.filament_changing,
      busy: busy(),
      queueActive: queueActive(),
      plate: plate().state,
      feed: status.feed,
      slots: status.slots,
      airduct: reportedAirduct(current.report),
    };
  }

  const timedOut =
    <T>(command: PrinterCommand, text: Msg, timeoutMs: number) =>
    (): Outcome<T> => {
      log.warn('Printer did not confirm command in time', {
        command: command.command,
        timeout_ms: timeoutMs,
      });
      return { ok: false, error: gatewayTimeout(text) };
    };

  /** Publishes a command and waits for what the spec says finishes it. Subscribes before publishing. */
  function watch<T>(spec: WatchSpec<T>): Promise<T> {
    const { command } = spec;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: unknown = null;
      pending += 1;
      const finish = (outcome: Outcome<T>) => {
        if (settled) return;
        settled = true;
        pending -= 1;
        if (timer !== null) timers.clearTimeout(timer);
        unsubscribe();
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
      };

      const unsubscribe = store.subscribe((update) => {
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
          reply.sequence_id === command.sequenceId
        ) {
          const outcome = (spec.onReply ?? defaultReply<T>)(reply);
          if (outcome) {
            if (!outcome.ok) {
              log.warn('Printer refused command', {
                command: command.command,
                reason: reply.reason ?? 'unknown',
                err_code: reply.error_code,
              });
            }
            finish(outcome);
            return;
          }
        }
        // Reports are socket events: every one handled here arrived after the publish below.
        if (spec.onReport && update.isStatusReport && update.state.status) {
          const at = update.event.type === 'message' ? update.event.at : now();
          const value = spec.onReport(update.state, at);
          if (value !== null) {
            log.info('Printer confirmed command', { command: command.command });
            finish({ ok: true, value });
          }
        }
      });
      timer = timers.setTimeout(() => finish(spec.onTimeout()), spec.timeoutMs);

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

  /** A command no report confirms: published, its answer awaited briefly, never "done". */
  function sendUnconfirmed(command: PrinterCommand, kind: SentCommand): Promise<CommandSentResult> {
    const sentAt = now();
    const result = (reply: CommandSentResult['printer_reply']): CommandSentResult => ({
      status: 'sent',
      command: kind,
      sent_at: sentAt,
      printer_reply: reply,
    });
    return watch<CommandSentResult>({
      command,
      timeoutMs: limits.sentReplyMs,
      onTimeout: () => {
        log.info('Printer command sent; no answer came, and no report confirms it', { command: kind });
        return { ok: true, value: result('none') };
      },
      onReply: (reply) =>
        reply.ok ? { ok: true, value: result('success') } : { ok: false, error: refusalOf(reply) },
    });
  }

  /**
   * Calls `onEnd` – in the same tick, so that the lock opens with the report – once a report shows the filament
   * change over, the connection drops or the limit passes.
   */
  function followChangeEnd(command: string, onEnd: () => void): void {
    let done = false;
    const end = (how: string) => {
      if (done) return;
      done = true;
      timers.clearTimeout(timer);
      unsubscribe();
      log.info('The filament change is over for the control', { command, how });
      onEnd();
    };
    const unsubscribe = store.subscribe((update) => {
      if (update.event.type === 'disconnected') return end('disconnected');
      if (update.isStatusReport && update.state.status && !update.state.status.filament_changing) {
        end('reported');
      }
    });
    const timer = timers.setTimeout(() => {
      log.warn('No report showed the filament change over in time', {
        command,
        timeout_ms: limits.filamentChangeMs,
      });
      end('timeout');
    }, limits.filamentChangeMs);
  }

  async function runFilamentChange(
    command: PrinterCommand,
    what: Pick<FilamentChangeResult, 'action' | 'ams_id' | 'tray_id'>,
  ): Promise<FilamentChangeResult> {
    changing = true;
    let startedAt: string;
    try {
      startedAt = await watch<string>({
        command,
        timeoutMs: limits.filamentStartMs,
        onTimeout: timedOut(command, (m) => m.extended.timeoutFilamentChange, limits.filamentStartMs),
        onReply: (reply) => {
          if (reply.ok) return null;
          if (reply.reason?.toUpperCase() === 'ERROR STATE') return { ok: false, error: refusalOf(reply) };
          // The screen's load in `filament-change` was answered `fail` and went on: the reports decide.
          log.info('The printer answered the filament change with fail; the reports decide', {
            action: what.action,
          });
          return null;
        },
        onReport: (state, at) => (state.status?.filament_changing ? at : null),
      });
    } catch (error) {
      changing = false;
      throw error;
    }
    followChangeEnd(command.command, () => {
      changing = false;
    });
    log.info('A filament change began', { action: what.action, ams_id: what.ams_id, tray_id: what.tray_id });
    return { status: 'started', ...what, started_at: startedAt };
  }

  const control: ExtendedPrinterControl = {
    async setTemperature(heater, target) {
      // The builder checks the input first: a bad target is 400 whatever the printer does.
      const command = buildTemperatureCommand(nextSequenceId(), heater, target);
      requireTemperatureAllowed(context(requireReachable()));
      return watch({
        command,
        timeoutMs: limits.temperatureMs,
        onTimeout: timedOut(command, (m) => m.extended.timeoutTemperature, limits.temperatureMs),
        onReport: (state, at) =>
          state.status?.temperatures[heater].target === target ? { heater, target, confirmed_at: at } : null,
      });
    },

    async setFan(fan, percent) {
      const command = buildFanCommand(nextSequenceId(), fan, percent);
      requireFanAllowed(context(requireReachable()));
      return watch({
        command,
        timeoutMs: limits.fanMs,
        onTimeout: timedOut(command, (m) => m.extended.timeoutFan, limits.fanMs),
        onReport: (state, at) => {
          const step = reportedFanStep(state.report, fan);
          return step !== null && fanStepMatches(step, percent)
            ? { fan, percent, reported_percent: stepPercent(step), confirmed_at: at }
            : null;
        },
      });
    },

    async setAirduct(mode) {
      const command = buildAirductCommand(nextSequenceId(), mode);
      requireAirductAllowed(context(requireReachable()), mode);
      return watch({
        command,
        timeoutMs: limits.airductMs,
        onTimeout: timedOut(command, (m) => m.extended.timeoutAirduct, limits.airductMs),
        onReport: (state, at) =>
          reportedAirduct(state.report)?.current === AIRDUCT_MODE_ID[mode]
            ? { mode, confirmed_at: at }
            : null,
      });
    },

    async moveAxis(axis, distanceMm) {
      const command = buildMoveCommand(nextSequenceId(), axis, distanceMm);
      requireMoveAllowed(context(requireReachable()));
      return sendUnconfirmed(command, 'move');
    },

    async home() {
      const command = buildHomeCommand(nextSequenceId());
      requireMoveAllowed(context(requireReachable()));
      return sendUnconfirmed(command, 'home');
    },

    async sendGcodeLine(line) {
      const command = buildGcodeLineCommand(nextSequenceId(), line);
      requireGcodeAllowed(context(requireReachable()));
      log.info('Sending a G-code line of the admin', { length: line.length });
      return sendUnconfirmed(command, 'gcode_line');
    },

    async loadFilament(address) {
      validateAmsSlotAddress(address);
      const { temperature } = requireLoadAllowed(context(requireSlotValues()), address);
      const command = buildLoadFilamentCommand(nextSequenceId(), address, temperature);
      return runFilamentChange(command, { action: 'load', ams_id: address.amsId, tray_id: address.trayId });
    },

    async unloadFilament() {
      const { from, temperature } = requireUnloadAllowed(context(requireSlotValues()));
      const command = buildUnloadFilamentCommand(nextSequenceId(), from, temperature);
      return runFilamentChange(command, { action: 'unload', ams_id: from.amsId, tray_id: from.trayId });
    },
  };

  return { control, busy: ownBusy };
}

/** The extended control of a read-only printer source (the replay): every command refused like the others. */
export function readOnlyExtendedControl(refuse: (action: string) => Promise<never>): ExtendedPrinterControl {
  return {
    setTemperature: () => refuse('temperature'),
    setFan: () => refuse('fan'),
    setAirduct: () => refuse('airduct'),
    moveAxis: () => refuse('move'),
    home: () => refuse('home'),
    sendGcodeLine: () => refuse('gcode_line'),
    loadFilament: () => refuse('load'),
    unloadFilament: () => refuse('unload'),
  };
}
