// When a command of the extended control (AP-42) is allowed, decided from the printer as its latest fresh report
// shows it and from what the bridge itself is doing. Pure functions, no I/O, no clock: the real control service and
// the mock decide with the same ones. A refusal is an `AppError` with a text from the catalog (409 for a state,
// 400 for bad input, 404 for a slot the printer does not report). Every command also needs a connected printer with
// a fresh report (`reportIsFresh`) and, since this connection was made, reports that carried what the rule reads
// (the state, the filament change, the slots, the air duct), checked by the control service before these rules.
//
//   Command       Allowed while                                Why
//   temperature   0 (off): not printing, nothing else           A print sets its own temperatures, and the next line
//                 above 0: not printing; no filament change;   of its G-code would undo ours. The scope says nothing
//                 no other command waits; no queue job under   about heating during a print: refused (an open
//                 way; the plate confirmed clear                decision). A filament change heats the nozzle
//                                                               itself. A part on a heated bed deforms, and a hot
//                                                               nozzle oozes onto it. Switching off makes the printer
//                                                               safe: it always passes outside a print
//   fan           any known state, a print included             Moves, heats and feeds nothing; the printer's own
//                                                               screen sets fans during a print too
//   airduct       not printing; no filament change; no other   Refused during a print (the safer option; an open
//                 command waits; no queue job under way; the   decision): the print's G-code chooses the mode; the
//                 printer reports an airduct and offers the mode same lock as the other commands
//   gcode_line    not printing; no filament change; no other   Only lines of the allowlist (./commands.ts), which can
//                 command waits; no queue job under way; the   neither move nor heat; the strict rules stay around
//                 plate confirmed clear                         them all the same
//   load          not printing; no filament change; no other   It heats and feeds. Into an empty extruder only (the
//                 command waits; no queue job under way; the   change of a loaded slot is two steps, unload and
//                 AMS reads and moves no slot; the extruder    load, as the screen did in `filament-change`); the
//                 empty; an AMS slot present, ready, with      temperature comes from the slot. The external spool
//                 nozzle temperatures                           is loaded by hand at the printer
//   unload        as load, and an AMS slot is loaded           The external spool's filament is pulled out by hand
//
// "Not printing" is `idle`, `finished` or `failed`; `unknown` is refused for every command. The queue job "under way"
// is any active job of the queue (uploading, starting, printing): the queue runner and the control lock each other
// as for the slot commands – the runner takes no job while `busy()`, and these commands refuse while a job is active.

import { conflict, notFound } from '../../lib/errors.ts';
import { NOZZLE_MAX_C, type AirductMode } from '../../shared/control.ts';
import type { PrinterStateName } from '../../shared/printer.ts';
import type { Msg } from '../../shared/i18n/api/index.ts';
import type { PlateState } from '../queue/machine.ts';
import { AIRDUCT_MODE_ID, validateAmsSlotAddress, type SlotAddress } from './commands.ts';
import { TRAY_READ_STATES, TRAY_READY, type Feed, type SlotDetail } from './model.ts';
import { isObject, type Json, type JsonObject } from './report.ts';

/** What the rules know at the moment of a command. */
export type ControlContext = {
  state: PrinterStateName;
  /** The printer loads, unloads or purges filament (`ams_status` high byte 1). */
  filamentChanging: boolean;
  /** Another command sequence of the control is under way (`busy()`). */
  busy: boolean;
  /** The queue has an active job: it is about to start, starting or printing one. */
  queueActive: boolean;
  plate: PlateState;
  /** Where the printer feeds from; `null` when not known. */
  feed: Feed;
  slots: readonly SlotDetail[];
  /** The airduct as the raw report names it; `null` when it names none. */
  airduct: ReportedAirduct | null;
};

/** The states in which a print is under way: it sets the heaters, the fans and the feed itself. */
export const PRINT_ACTIVE: ReadonlySet<PrinterStateName> = new Set(['preparing', 'printing', 'paused']);
/** Tray `state` while the AMS rotates or moves a spool (HARDWARE.md); a loaded slot shows it all along. */
const TRAY_MOVING = 27;

function requireNotPrinting(ctx: ControlContext, duringPrint: Msg): void {
  if (ctx.state === 'unknown') throw conflict((m) => m.extended.stateUnknown);
  if (PRINT_ACTIVE.has(ctx.state)) throw conflict(duringPrint);
}

/** No filament change, no other command of the control, no job of the queue under way. */
function requireQuietPrinter(ctx: ControlContext): void {
  if (ctx.filamentChanging) throw conflict((m) => m.control.filamentChanging);
  if (ctx.busy) throw conflict((m) => m.control.commandInProgress);
  if (ctx.queueActive) throw conflict((m) => m.extended.queueActive);
}

/**
 * A heater's target. Switching off (0) always passes outside a print – also during a filament change, another
 * command or a queue job that is not printing yet: it is the way to make the printer safe. Above 0 also no filament
 * change, no other command, no queue job, and only over a plate confirmed clear.
 */
export function requireTemperatureAllowed(ctx: ControlContext, target: number): void {
  requireNotPrinting(ctx, (m) => m.extended.heatingDuringPrint);
  if (target === 0) return;
  requireQuietPrinter(ctx);
  if (ctx.plate !== 'clear') throw conflict((m) => m.extended.plateNotClearForHeat);
}

export function requireFanAllowed(ctx: ControlContext): void {
  if (ctx.state === 'unknown') throw conflict((m) => m.extended.stateUnknown);
}

export function requireAirductAllowed(ctx: ControlContext, mode: AirductMode): void {
  requireNotPrinting(ctx, (m) => m.extended.airductDuringPrint);
  requireQuietPrinter(ctx);
  if (ctx.airduct === null || ctx.airduct.current === null) throw conflict((m) => m.extended.noAirduct);
  if (ctx.airduct.modes !== null && !ctx.airduct.modes.includes(AIRDUCT_MODE_ID[mode])) {
    throw conflict((m) => m.extended.airductModeUnavailable);
  }
}

export function requireGcodeAllowed(ctx: ControlContext): void {
  requireNotPrinting(ctx, (m) => m.extended.gcodeDuringPrint);
  requireQuietPrinter(ctx);
  if (ctx.plate !== 'clear') throw conflict((m) => m.extended.plateNotClearForGcode);
}

/**
 * The nozzle temperature of a filament change for a slot: the middle of its range, as the P2S's screen chose it
 * (230–260 → 245 in `filament-change`, 230–270 → 250 in `print-external`). Refused for a slot without a range, and
 * for one whose middle the nozzle cannot reach.
 */
export function filamentChangeTemperature(
  slot: Pick<SlotDetail, 'nozzle_temp_min' | 'nozzle_temp_max'>,
): number {
  const { nozzle_temp_min: min, nozzle_temp_max: max } = slot;
  if (min === null || max === null || min <= 0 || max <= 0 || min > max) {
    throw conflict((m) => m.extended.slotWithoutTemperatures);
  }
  const middle = Math.round((min + max) / 2);
  if (middle > NOZZLE_MAX_C) throw conflict((m) => m.extended.slotTooHot(NOZZLE_MAX_C));
  return middle;
}

function slotAt(slots: readonly SlotDetail[], { amsId, trayId }: SlotAddress): SlotDetail | undefined {
  return slots.find((slot) => slot.ams_id === amsId && slot.tray_id === trayId);
}

/** The AMS reads a slot's tag or moves a spool that is not loaded: no filament change on top of that. */
function requireAmsStill(ctx: ControlContext): void {
  const inFlux = ctx.slots.some(
    (slot) =>
      slot.reading === true ||
      (slot.state !== null && TRAY_READ_STATES.has(slot.state)) ||
      (slot.state === TRAY_MOVING && !slot.in_use),
  );
  if (inFlux) throw conflict((m) => m.extended.amsBusy);
}

/** Loading an AMS slot: the slot and the temperature of the change, or why not. */
export function requireLoadAllowed(
  ctx: ControlContext,
  address: SlotAddress,
): { slot: SlotDetail; temperature: number } {
  validateAmsSlotAddress(address);
  requireNotPrinting(ctx, (m) => m.extended.filamentDuringPrint);
  requireQuietPrinter(ctx);
  requireAmsStill(ctx);
  if (ctx.feed === null) throw conflict((m) => m.extended.extruderUnknown);
  if (ctx.feed.kind !== 'none') throw conflict((m) => m.extended.extruderLoaded);
  const slot = slotAt(ctx.slots, address);
  if (!slot) throw notFound((m) => m.slots.unknownSlot(address.amsId, address.trayId));
  if (slot.present !== true) throw conflict((m) => m.slots.slotEmpty);
  if (slot.state !== TRAY_READY || slot.reading === true) throw conflict((m) => m.slots.slotNotReady);
  return { slot, temperature: filamentChangeTemperature(slot) };
}

/** Unloading: the AMS slot that is loaded and the temperature of the change, or why not. */
export function requireUnloadAllowed(ctx: ControlContext): { from: SlotAddress; temperature: number } {
  requireNotPrinting(ctx, (m) => m.extended.filamentDuringPrint);
  requireQuietPrinter(ctx);
  requireAmsStill(ctx);
  if (ctx.feed === null) throw conflict((m) => m.extended.extruderUnknown);
  if (ctx.feed.kind === 'none') throw conflict((m) => m.extended.nothingLoaded);
  if (ctx.feed.kind === 'external') throw conflict((m) => m.extended.externalLoaded);
  const from = { amsId: ctx.feed.unit, trayId: ctx.feed.slot };
  const slot = slotAt(ctx.slots, from);
  if (!slot) throw conflict((m) => m.extended.slotWithoutTemperatures);
  return { from, temperature: filamentChangeTemperature(slot) };
}

// --- Read from the raw report: what the snapshot does not decode (the fan's target, the air duct's modes, the slot a
// filament change goes to) ---

function whole(value: Json | undefined): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) ? n : null;
}

/** The parts entry of the part cooling fan in `device.airduct.parts` (model.ts: id 16). */
const PART_COOLING_ENTRY = 16;

/**
 * The part cooling fan as the raw report shows it: the printer's target and measured speed in percent (the parts
 * entry's `tar_state` and `state`, in the screen's steps of 10), and the older step of 0 to 15
 * (`cooling_fan_speed`), measured as well.
 */
export type ReportedFan = { target: number | null; percent: number | null; step: number | null };

export function reportedPartFan(report: JsonObject): ReportedFan {
  const device = report.device;
  const airduct = isObject(device) ? device.airduct : undefined;
  const parts = isObject(airduct) && Array.isArray(airduct.parts) ? airduct.parts.filter(isObject) : [];
  const entry = parts.find((part) => whole(part.id) === PART_COOLING_ENTRY);
  const percent = (value: Json | undefined) => {
    const n = whole(value);
    return n !== null && n >= 0 && n <= 100 ? n : null;
  };
  const step = whole(report.cooling_fan_speed);
  return {
    target: entry ? percent(entry.tar_state) : null,
    percent: entry ? percent(entry.state) : null,
    step: step !== null && step >= 0 && step <= 15 ? step : null,
  };
}

/** The step of 0 to 15 an `M106` value maps to (`S` of 0 to 255 in 17s). */
export function fanStepOf(pwm: number): number {
  return Math.round((pwm * 15) / 255);
}

/**
 * Whether a report shows the fan taking a request of `percent` sent as `pwm`, and if so the speed it measured then
 * (percent). It confirms by the printer's target for the fan (`tar_state`) at exactly the request; without a target
 * by the measured speed at exactly it; without the parts entry by the step of 0 to 15 the request maps to. `null`: not
 * shown – a speed passed on a ramp or a step one off proves nothing (the measured step lags and wobbles).
 */
export function partFanShows(reported: ReportedFan, percent: number, pwm: number): number | null {
  const measured =
    reported.percent ?? (reported.step === null ? null : Math.round((reported.step * 100) / 15));
  if (reported.target !== null) return reported.target === percent ? (measured ?? percent) : null;
  if (reported.percent !== null) return reported.percent === percent ? percent : null;
  if (reported.step !== null) return reported.step === fanStepOf(pwm) ? measured : null;
  return null;
}

/** The slot a filament change runs from and to (`ams.tray_now`, `ams.tray_tar`: global tray ids, 255 none). */
export function reportedChange(report: JsonObject): { trayNow: number | null; trayTar: number | null } {
  const ams = report.ams;
  return isObject(ams)
    ? { trayNow: whole(ams.tray_now), trayTar: whole(ams.tray_tar) }
    : { trayNow: null, trayTar: null };
}

/** The airduct of the report: the current mode id and the mode ids it offers (`null` when not listed). */
export type ReportedAirduct = { current: number | null; modes: number[] | null };

/** `device.airduct` of the merged report (P2S: `modeCur` and `modeList[].modeId`); `null` when there is none. */
export function reportedAirduct(report: JsonObject): ReportedAirduct | null {
  const device = report.device;
  const airduct = isObject(device) ? device.airduct : undefined;
  if (!isObject(airduct)) return null;
  const list = Array.isArray(airduct.modeList) ? airduct.modeList : null;
  const modes = list
    ? list.flatMap((entry) => {
        const id = isObject(entry) ? whole(entry.modeId) : null;
        return id === null ? [] : [id];
      })
    : null;
  return { current: whole(airduct.modeCur), modes };
}
