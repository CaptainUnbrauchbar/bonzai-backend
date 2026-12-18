// The extended control of the printer (AP-42) over MQTT: temperatures, the part cooling fan, the air duct mode, one
// free G-code line for the admin, loading and unloading an AMS slot. No Hono imports. It is part of the control
// service: `createPrinterControlService` builds it with its own reachability check (connected, a fresh report) and
// its lock (`busy()`). The rules are ./control-rules.ts, the payloads ./commands.ts.
// NOTHING OF IT IS TRIED AT THE PRINTER YET: docs/PRINTER_TESTS.md lists what the owner's session has to confirm.
//
// Only this connection's values: the merged report keeps the values of before an outage, and a first report after a
// reconnect may be partial. So a command goes out only once a report of this connection has carried what its rule
// reads – `gcode_state` for every command, `ams_status` for those that heat or feed, `device.airduct` for the air
// duct, and the slot values for loading and unloading (the slot commands' rule) – otherwise 503.
//
// What confirms a command (scope section 4 item 2: done only when a report shows the new state):
//   temperature   a later report with the heater's target at the value, or changed to another one (the printer may
//                 set its own: then the answer names it). After 10 s 504, which says that the command went out and
//                 which target the printer reports.
//   fan           a later report with the fan's target (`device.airduct.parts` id 16, `tar_state`, in the screen's
//                 steps of 10 %) at exactly the asked speed; without a target the measured speed (`state`) at
//                 exactly it; without that entry the step of 0 to 15 the request maps to. The answer names the
//                 speed the printer measured then (it may still be on the way). 15 s, then 504.
//   airduct       a later report with `device.airduct.modeCur` at the mode id.
//   gcode_line    nothing: no report field says what a line did. The bridge publishes, waits up to 3 s for the
//                 printer's answer to its sequence id (FAIL → refused) and answers that it sent the line
//                 (`status: "sent"`, HTTP 202) – never that it is done.
//   load, unload  a later report showing the filament change running towards our slot (`ams_status` high byte 1,
//                 `ams.tray_tar` the slot's global tray) or away from it (`tray_tar` 255, `tray_now` the slot). The
//                 answer is `started` (HTTP 202): begun, not done. The control stays busy until a report shows the
//                 change over, the connection drops or 5 minutes pass (`filament-change`: unload about 65 s, load
//                 about 155 s), so that the queue runner starts nothing meanwhile. A FAIL answer to
//                 `ams_change_filament` is no refusal: the screen's load in `filament-change` was answered `fail` and
//                 went on. Only `ERROR STATE` refuses.
// A FAIL answer to any other command refuses it at once (`ERROR STATE` 409, anything else 503); a lost connection
// while waiting is 503.
//
// Heat with a time limit: a target above 0 the bridge sent is set back to 0 by the bridge after `HEAT_HOLD_MS` (30
// minutes). At the end it lets go only when the target is no longer its business: a print that runs (it sets its own
// temperatures), the nozzle during a filament change (the printer sets it itself), a target already 0, or another
// target than the one the printer confirmed (someone else set it, or a print began and ended meanwhile). Whatever
// else keeps it from switching off – no fresh report, a queue job that is not printing yet, the bed during a
// filament change, a failed command – makes it try again every minute: a hold is never dropped for it. A target no
// report confirmed (504, a lost connection) is held too, and then any target above 0 is switched off: the command
// may have taken late. The answer says when (`off_at`). The holds survive a restart: each is kept in a small JSON
// file in `DATA_DIR` (`heatHolds`, ./heat-holds.ts) and armed again at the start – one whose time has passed is
// switched off as soon as this connection's reports show the printer. At a graceful stop (`releaseHeat`) the bridge
// switches off the heaters it holds first. The G-code line cannot heat (its allowlist, ./commands.ts).

import type { PrinterCommandTransport, Timers } from '../../adapters/printer/connection.ts';
import { AppError, conflict, gatewayTimeout, unavailable, validationError } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import {
  HEAT_HOLD_MS,
  type AirductControlResult,
  type AirductMode,
  type CommandSentResult,
  type Fan,
  type FanControlResult,
  type FilamentChangeResult,
  type Heater,
  type SentCommand,
  type TemperatureControlResult,
} from '../../shared/control.ts';
import type { Msg } from '../../shared/i18n/api/index.ts';
import {
  AIRDUCT_MODE_ID,
  buildAirductCommand,
  buildFanCommand,
  buildGcodeLineCommand,
  buildLoadFilamentCommand,
  buildTemperatureCommand,
  buildUnloadFilamentCommand,
  fanPwm,
  globalTrayId,
  validateAmsSlotAddress,
  type PrinterCommand,
  type SlotAddress,
} from './commands.ts';
import {
  PRINT_ACTIVE,
  partFanShows,
  reportedAirduct,
  reportedChange,
  reportedPartFan,
  requireAirductAllowed,
  requireFanAllowed,
  requireGcodeAllowed,
  requireLoadAllowed,
  requireTemperatureAllowed,
  requireUnloadAllowed,
  type ControlContext,
} from './control-rules.ts';
import type { ObservablePrinterState, PlateView } from './control.ts';
import type { PrinterStatus } from './model.ts';
import { isObject, type CommandReply } from './report.ts';
import type { PrinterState } from './state.ts';

/** The commands of the extended control; part of `PrinterControlService`. */
export interface ExtendedPrinterControl {
  /** Sets a heater's target (`M104`/`M140`); confirmed by a report of the target. 0 switches it off. */
  setTemperature(heater: Heater, target: number): Promise<TemperatureControlResult>;
  /** Sets a fan's speed (`M106`); confirmed by a report of the fan at that speed. */
  setFan(fan: Fan, percent: number): Promise<FanControlResult>;
  /** Switches the air duct mode (`set_airduct`); confirmed by a report with the new `modeCur`. */
  setAirduct(mode: AirductMode): Promise<AirductControlResult>;
  /** Sends one G-code line as it is, only with `confirm` true. Sent, not confirmed. */
  sendGcodeLine(line: string, confirm: boolean): Promise<CommandSentResult>;
  /** Loads an AMS slot into the empty extruder; answers once a report shows the change to it running. */
  loadFilament(address: SlotAddress): Promise<FilamentChangeResult>;
  /** Unloads the AMS slot that is loaded; answers once a report shows the change from it running. */
  unloadFilament(): Promise<FilamentChangeResult>;
  /**
   * At a graceful stop of the bridge: switches off the heaters it holds (the 30-minute limit) where it may, and stops
   * its timers. A hold it cannot end stays in the file and is armed again at the next start. No HTTP route.
   */
  releaseHeat(): Promise<void>;
}

/** A hold as the file keeps it (./heat-holds.ts). */
export type StoredHeatHold = { heater: Heater; expected: number | null; off_at: string };

/** Where the holds survive a restart. */
export type HeatHoldStore = {
  load(): StoredHeatHold[];
  /** Never throws: a failed write is logged and the holds go on in memory. */
  save(holds: readonly StoredHeatHold[]): void;
};

export type ExtendedTimeouts = {
  /** Until a report shows a heater's new target (the next report, about 1 s). */
  temperatureMs: number;
  /** Until a report shows the fan at its speed (`print-ams`: the measured step from 15 to 1 in about 8 s). */
  fanMs: number;
  /** Until a report shows the new air duct mode. */
  airductMs: number;
  /** How long a command no report confirms waits for the printer's answer to it. */
  sentReplyMs: number;
  /** Until a report shows a filament change running (`filament-change`: about 2 s after the screen's command). */
  filamentStartMs: number;
  /** The longest the control stays busy with a filament change (load about 155 s, unload about 65 s). */
  filamentChangeMs: number;
  /** How long a target the bridge set stays before the bridge sets it back to 0. */
  heatHoldMs: number;
  /** When the switch-off after the limit could not be sent (no printer, a failure): the next try. */
  heatRetryMs: number;
  /** How long the switch-off at a graceful stop waits for its report (the stop has 10 s in all). */
  heatReleaseMs: number;
};

export const DEFAULT_EXTENDED_TIMEOUTS: ExtendedTimeouts = {
  temperatureMs: 10_000,
  fanMs: 15_000,
  airductMs: 10_000,
  sentReplyMs: 3_000,
  filamentStartMs: 15_000,
  filamentChangeMs: 300_000,
  heatHoldMs: HEAT_HOLD_MS,
  heatRetryMs: 60_000,
  heatReleaseMs: 5_000,
};

export type ExtendedControlDeps = {
  /**
   * The printer's state. Its updates tell what this connection's reports carried, so the control is built before the
   * connection starts (src/index.ts); reports that came before it are not counted.
   */
  store: ObservablePrinterState;
  transport: PrinterCommandTransport;
  log: Logger;
  timers: Timers;
  now: () => string;
  nowMs: () => number;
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
  /** Called whenever this module's own lock may have come free (a command settled, a change over). */
  onSettled?: () => void;
  /** The plate as the queue keeps it. */
  plate: () => PlateView;
  /** Whether the queue has an active job (uploading, starting, printing). */
  queueActive: () => boolean;
  /** Where the heater holds survive a restart; without it they live in memory only. */
  heatHolds?: HeatHoldStore;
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
  /** The connection dropped while waiting: the command may have reached the printer or not. */
  onDisconnect?: () => void;
};

/** The refusal a FAIL answer means: `ERROR STATE` is the printer's state (409), anything else 503. */
function refusalOf(reply: CommandReply): AppError {
  return reply.reason?.toUpperCase() === 'ERROR STATE'
    ? conflict((m) => m.control.printerBusy)
    : unavailable((m) => m.control.printerRefused);
}

const defaultReply = <T>(reply: CommandReply): Outcome<T> | null =>
  reply.ok ? null : { ok: false, error: refusalOf(reply) };

/** What a status report of this connection has carried, as far as the rules read it. */
type CarriedPart = 'gcode_state' | 'ams_status' | 'airduct';

/** The parts of a raw status report (`print`) that the rules read. */
function partsOf(payload: unknown): CarriedPart[] {
  const print = isObject(payload) ? payload.print : undefined;
  if (!isObject(print)) return [];
  const parts: CarriedPart[] = [];
  if (typeof print.gcode_state === 'string') parts.push('gcode_state');
  if (print.ams_status !== undefined) parts.push('ams_status');
  const device = print.device;
  if (isObject(device) && isObject(device.airduct)) parts.push('airduct');
  return parts;
}

/** A target the bridge set, and until when it stays. */
type HeatHold = {
  /**
   * The target the printer reported after the command; `null` when no report confirmed it (timeout, lost
   * connection): then any target above 0 is switched off at the end, as the command may have taken late.
   */
  expected: number | null;
  offAtMs: number;
  timer: unknown;
};

/** What to do with a hold whose time has come: switch off, let go, or try again in a minute. */
type HoldDecision = { kind: 'off' } | { kind: 'drop' | 'retry'; why: string };

/** The rule at the end of a hold, from the printer's status. Never drops for something that may pass. */
function decideHold(
  heater: Heater,
  hold: HeatHold,
  status: PrinterStatus,
  queueActive: boolean,
): HoldDecision {
  if (PRINT_ACTIVE.has(status.state)) return { kind: 'drop', why: 'print' };
  if (status.filament_changing) {
    // The printer sets the nozzle itself during a change and 0 at its end; the bed is still the bridge's.
    return heater === 'nozzle'
      ? { kind: 'drop', why: 'filament_change' }
      : { kind: 'retry', why: 'filament_change' };
  }
  const target = status.temperatures[heater].target;
  if (target === 0) return { kind: 'drop', why: 'already_off' };
  if (hold.expected !== null && target !== hold.expected) return { kind: 'drop', why: 'target_changed' };
  // A queue job that is not printing yet (uploading, starting) may still fail: the heater would stay on.
  if (queueActive) return { kind: 'retry', why: 'queue_job_starting' };
  return { kind: 'off' };
}

export function createExtendedControl({
  store,
  transport,
  log,
  timers,
  now,
  nowMs,
  nextSequenceId,
  requireReachable,
  requireSlotValues,
  busy,
  plate,
  queueActive,
  heatHolds,
  onSettled = () => undefined,
  timeouts = {},
}: ExtendedControlDeps): { control: ExtendedPrinterControl; busy: () => boolean } {
  const limits: ExtendedTimeouts = { ...DEFAULT_EXTENDED_TIMEOUTS, ...timeouts };
  /** Commands of this module published and not yet confirmed, refused or timed out. */
  let pending = 0;
  /** A filament change sent by the bridge has begun and is not over yet. */
  let changing = false;
  const ownBusy = () => pending > 0 || changing;
  /** What the status reports of the current connection have carried; emptied at every connect and disconnect. */
  const carried = new Set<CarriedPart>();
  const holds: Partial<Record<Heater, HeatHold>> = {};
  /** Heaters whose switch-off at the end of their hold runs now. */
  const expiring = new Set<Heater>();
  /** After `releaseHeat`: no timer is armed again. */
  let released = false;
  /** Whether this connection's reports carried what a switch-off needs. */
  const inSight = () => carried.has('gcode_state') && carried.has('ams_status');

  store.subscribe((update) => {
    const event = update.event;
    if (event.type === 'connected' || event.type === 'disconnected') carried.clear();
    else if (update.isStatusReport && event.type === 'message') {
      const before = inSight();
      for (const part of partsOf(event.payload)) carried.add(part);
      // A hold whose time passed while the printer was out of sight (a restart, an outage): at once.
      if (!before && inSight()) {
        for (const heater of ['nozzle', 'bed'] as const) {
          const hold = holds[heater];
          if (hold && hold.offAtMs <= nowMs()) void expireHold(heater);
        }
      }
    }
  });

  /** The printer, once this connection's reports carried every part the rule reads; 503 otherwise. */
  function requireCarried(current: PrinterState, parts: readonly CarriedPart[]): PrinterState {
    const missing = parts.filter((part) => !carried.has(part));
    if (missing.length > 0) {
      log.warn('Printer command refused: no report since the connect has carried what its rule reads', {
        missing,
      });
      throw unavailable((m) => m.extended.stateNotReported);
    }
    return current;
  }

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
        onSettled();
      };

      const unsubscribe = store.subscribe((update) => {
        if (settled) return;
        if (update.event.type === 'disconnected') {
          log.warn('Printer disconnected while waiting for command confirmation', {
            command: command.command,
          });
          spec.onDisconnect?.();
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

  // --- Heat with a time limit ---

  /** Writes the holds into the file, if there is one. */
  function persistHolds(): void {
    heatHolds?.save(
      (['nozzle', 'bed'] as const).flatMap((heater) => {
        const hold = holds[heater];
        return hold
          ? [{ heater, expected: hold.expected, off_at: new Date(hold.offAtMs).toISOString() }]
          : [];
      }),
    );
  }

  /** Arms a hold's timer `ms` from now, replacing the one before. */
  function arm(heater: Heater, hold: HeatHold, ms: number): void {
    timers.clearTimeout(hold.timer);
    hold.timer = released ? null : timers.setTimeout(() => void expireHold(heater), ms);
  }

  function dropHold(heater: Heater, why: string): void {
    const hold = holds[heater];
    if (!hold) return;
    timers.clearTimeout(hold.timer);
    delete holds[heater];
    persistHolds();
    log.info('The bridge no longer holds a heater target', { heater, why });
  }

  /** Keeps a target the bridge set, to set it back to 0 after the limit; returns when. */
  function holdTarget(heater: Heater, expected: number | null): number {
    const old = holds[heater];
    if (old) timers.clearTimeout(old.timer);
    const offAtMs = nowMs() + limits.heatHoldMs;
    const hold: HeatHold = { expected, offAtMs, timer: null };
    holds[heater] = hold;
    arm(heater, hold, limits.heatHoldMs);
    persistHolds();
    return offAtMs;
  }

  /** Sends 0 to a heater and waits for the report; throws when it does not come. */
  function switchOff(heater: Heater, timeoutMs: number): Promise<true> {
    const command = buildTemperatureCommand(nextSequenceId(), heater, 0);
    return watch({
      command,
      timeoutMs,
      onTimeout: timedOut(command, (m) => m.extended.timeoutHeatOff, timeoutMs),
      onReport: (state) => (state.status?.temperatures[heater].target === 0 ? true : null),
    });
  }

  /** The limit has passed: set the heater back to 0, unless the target is no longer the bridge's (`decideHold`). */
  async function expireHold(heater: Heater): Promise<void> {
    const hold = holds[heater];
    if (!hold || expiring.has(heater) || released) return;
    expiring.add(heater);
    // Started by the printer coming in sight too: no other try stays armed meanwhile.
    timers.clearTimeout(hold.timer);
    hold.timer = null;
    try {
      let status: PrinterStatus;
      try {
        status = requireCarried(requireReachable(), ['gcode_state', 'ams_status']).status as PrinterStatus;
      } catch {
        log.warn('The heater target the bridge set could not be switched off yet: no fresh report', {
          heater,
        });
        arm(heater, hold, limits.heatRetryMs);
        return;
      }
      const decision = decideHold(heater, hold, status, queueActive());
      if (decision.kind === 'drop') return dropHold(heater, decision.why);
      if (decision.kind === 'retry') {
        log.info('The heater target the bridge set stays a while longer; it tries again', {
          heater,
          why: decision.why,
        });
        arm(heater, hold, limits.heatRetryMs);
        return;
      }
      try {
        await switchOff(heater, limits.temperatureMs);
      } catch {
        log.warn('The heater target the bridge set could not be switched off; it tries again', { heater });
        if (holds[heater] === hold) arm(heater, hold, limits.heatRetryMs);
        return;
      }
      if (holds[heater] === hold) {
        delete holds[heater];
        persistHolds();
      }
      log.info('Switched off a heater the bridge had set, after the time limit', {
        heater,
        hold_ms: limits.heatHoldMs,
      });
    } finally {
      expiring.delete(heater);
    }
  }

  /** The holds of the file, armed again; one whose time has passed waits for the printer to be in sight. */
  function restoreHolds(): void {
    for (const stored of heatHolds?.load() ?? []) {
      const storedMs = Date.parse(stored.off_at);
      if (!Number.isFinite(storedMs) || holds[stored.heater]) continue;
      // Never longer than the limit from now: a clock that jumped, or a file written by hand, cannot stretch it.
      const offAtMs = Math.min(storedMs, nowMs() + limits.heatHoldMs);
      const hold: HeatHold = { expected: stored.expected, offAtMs, timer: null };
      holds[stored.heater] = hold;
      arm(stored.heater, hold, Math.max(0, offAtMs - nowMs()));
      log.info('Armed again a heater target the bridge had set before its restart', {
        heater: stored.heater,
        off_at: new Date(offAtMs).toISOString(),
      });
    }
  }
  restoreHolds();

  /** At a graceful stop: the held heaters off where the rule lets it, the timers stopped. */
  async function releaseHeat(): Promise<void> {
    released = true;
    const attempts = (['nozzle', 'bed'] as const).map(async (heater) => {
      const hold = holds[heater];
      if (!hold) return;
      timers.clearTimeout(hold.timer);
      hold.timer = null;
      let status: PrinterStatus;
      try {
        status = requireCarried(requireReachable(), ['gcode_state', 'ams_status']).status as PrinterStatus;
      } catch {
        log.warn('A held heater could not be switched off at the stop: it is armed again at the start', {
          heater,
        });
        return;
      }
      const decision = decideHold(heater, hold, status, queueActive());
      if (decision.kind === 'drop') return dropHold(heater, decision.why);
      if (decision.kind === 'retry') {
        log.warn('A held heater stays on at the stop: it is armed again at the start', {
          heater,
          why: decision.why,
        });
        return;
      }
      try {
        await switchOff(heater, limits.heatReleaseMs);
        delete holds[heater];
        persistHolds();
        log.info('Switched off a heater the bridge had set, at the stop', { heater });
      } catch {
        log.warn('A held heater could not be switched off at the stop: it is armed again at the start', {
          heater,
        });
      }
    });
    await Promise.allSettled(attempts);
  }

  // --- Filament changes ---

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
    /** Whether a report shows the change going our way (to our slot, or away from it). */
    ours: (report: PrinterState['report']) => boolean,
  ): Promise<FilamentChangeResult> {
    changing = true;
    log.info('Sending a filament change', what);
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
        onReport: (state, at) => (state.status?.filament_changing && ours(state.report) ? at : null),
      });
    } catch (error) {
      changing = false;
      onSettled();
      throw error;
    }
    followChangeEnd(command.command, () => {
      changing = false;
      onSettled();
    });
    log.info('A filament change began', what);
    return { status: 'started', ...what, started_at: startedAt };
  }

  const control: ExtendedPrinterControl = {
    async setTemperature(heater, target) {
      // The builder checks the input first: a bad target is 400 whatever the printer does.
      const command = buildTemperatureCommand(nextSequenceId(), heater, target);
      // Off needs only to know that no print runs; above 0 also whether a filament change runs.
      const current = requireCarried(
        requireReachable(),
        target === 0 ? ['gcode_state'] : ['gcode_state', 'ams_status'],
      );
      requireTemperatureAllowed(context(current), target);
      const before = current.status?.temperatures[heater].target ?? null;
      log.info('Setting a heater target', { heater, target });
      /** Timed out or cut off after the publish: the printer may have taken the command. */
      let mayHaveTaken = false;
      const settle = (expected: number | null) => {
        if (target === 0) {
          dropHold(heater, 'switched_off');
          return null;
        }
        return holdTarget(heater, expected);
      };
      try {
        const confirmed = await watch<{ reported: number; at: string }>({
          command,
          timeoutMs: limits.temperatureMs,
          onTimeout: () => {
            mayHaveTaken = true;
            const shown = store.state().status?.temperatures[heater].target ?? null;
            return timedOut<{ reported: number; at: string }>(
              command,
              (m) =>
                m.extended.timeoutTemperature(target, shown, target > 0 ? limits.heatHoldMs / 60_000 : null),
              limits.temperatureMs,
            )();
          },
          onDisconnect: () => {
            mayHaveTaken = true;
          },
          onReport: (state, at) => {
            const shown = state.status?.temperatures[heater].target ?? null;
            // Our target, or another one the printer set instead of the one it had: either way the command took.
            return shown !== null && (shown === target || shown !== before) ? { reported: shown, at } : null;
          },
        });
        const offAtMs = settle(confirmed.reported);
        if (confirmed.reported !== target) {
          log.warn('The printer set another heater target than the bridge sent', {
            heater,
            target,
            reported_target: confirmed.reported,
          });
        }
        return {
          heater,
          target,
          reported_target: confirmed.reported,
          confirmed_at: confirmed.at,
          off_at: offAtMs === null ? null : new Date(offAtMs).toISOString(),
        };
      } catch (error) {
        // Sent, but not confirmed (no report in time, or the connection dropped): the heater may be on all the
        // same, so the limit holds for it too. A refusal by the printer or a failed publish set nothing.
        if (mayHaveTaken) settle(null);
        throw error;
      }
    },

    async setFan(fan, percent) {
      const command = buildFanCommand(nextSequenceId(), fan, percent);
      // The fan's target comes from `device.airduct`: only this connection's counts.
      requireFanAllowed(context(requireCarried(requireReachable(), ['gcode_state', 'airduct'])));
      log.info('Setting a fan', { fan, percent });
      return watch({
        command,
        timeoutMs: limits.fanMs,
        onTimeout: timedOut(command, (m) => m.extended.timeoutFan, limits.fanMs),
        onReport: (state, at) => {
          const shown = partFanShows(reportedPartFan(state.report), percent, fanPwm(percent));
          return shown === null ? null : { fan, percent, reported_percent: shown, confirmed_at: at };
        },
      });
    },

    async setAirduct(mode) {
      const command = buildAirductCommand(nextSequenceId(), mode);
      requireAirductAllowed(context(requireCarried(requireReachable(), ['gcode_state', 'airduct'])), mode);
      const modeId = AIRDUCT_MODE_ID[mode];
      log.info('Setting the air duct mode', { mode, mode_id: modeId });
      return watch({
        command,
        timeoutMs: limits.airductMs,
        onTimeout: timedOut(command, (m) => m.extended.timeoutAirduct, limits.airductMs),
        onReport: (state, at) =>
          reportedAirduct(state.report)?.current === modeId
            ? { mode, mode_id: modeId, confirmed_at: at }
            : null,
      });
    },

    async sendGcodeLine(line, confirm) {
      const command = buildGcodeLineCommand(nextSequenceId(), line);
      if (confirm !== true) throw validationError((m) => m.extended.gcodeNotConfirmed);
      requireGcodeAllowed(context(requireCarried(requireReachable(), ['gcode_state', 'ams_status'])));
      // Never the line itself: it is the admin's, and logs leave the bridge.
      log.info('Sending a G-code line of the admin', { length: line.length });
      return sendUnconfirmed(command, 'gcode_line');
    },

    async loadFilament(address) {
      validateAmsSlotAddress(address);
      const current = requireCarried(requireSlotValues(), ['gcode_state', 'ams_status']);
      const { temperature } = requireLoadAllowed(context(current), address);
      const command = buildLoadFilamentCommand(nextSequenceId(), address, temperature);
      const target = globalTrayId(address);
      return runFilamentChange(
        command,
        { action: 'load', ams_id: address.amsId, tray_id: address.trayId },
        (report) => reportedChange(report).trayTar === target,
      );
    },

    async unloadFilament() {
      const current = requireCarried(requireSlotValues(), ['gcode_state', 'ams_status']);
      const { from, temperature } = requireUnloadAllowed(context(current));
      const command = buildUnloadFilamentCommand(nextSequenceId(), from, temperature);
      const loaded = globalTrayId(from);
      return runFilamentChange(
        command,
        { action: 'unload', ams_id: from.amsId, tray_id: from.trayId },
        (report) => {
          const change = reportedChange(report);
          return change.trayTar === UNLOADED && change.trayNow === loaded;
        },
      );
    },

    releaseHeat,
  };

  return { control, busy: ownBusy };
}

/** `ams.tray_tar` of an unload: nothing targeted. */
const UNLOADED = 255;

/** The extended control of a read-only printer source (the replay): every command refused like the others. */
export function readOnlyExtendedControl(refuse: (action: string) => Promise<never>): ExtendedPrinterControl {
  return {
    setTemperature: () => refuse('temperature'),
    setFan: () => refuse('fan'),
    setAirduct: () => refuse('airduct'),
    sendGcodeLine: () => refuse('gcode_line'),
    loadFilament: () => refuse('load'),
    unloadFilament: () => refuse('unload'),
    releaseHeat: async () => undefined,
  };
}
