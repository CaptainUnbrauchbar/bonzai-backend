// When a command of the extended control (AP-42) is allowed, decided from the printer as its latest fresh report
// shows it and from what the bridge itself is doing. Pure functions, no I/O, no clock: the real control service and
// the mock decide with the same ones. A refusal is an `AppError` with a text from the catalog (409 for a state,
// 400 for bad input, 404 for a slot the printer does not report). Every command also needs a connected printer with
// a fresh report (`reportIsFresh`), checked by the control service before these rules.
//
//   Command       Allowed while                                Why
//   temperature   not printing; no filament change; no other   A print sets its own temperatures, and the next line
//                 command waits; no queue job under way         of its G-code would undo ours. The scope says nothing
//                                                               about heating during a print: refused (an open
//                                                               decision). A filament change heats the nozzle itself
//   fan           any known state, a print included             Moves, heats and feeds nothing; the printer's own
//                                                               screen sets fans during a print too
//   airduct       not printing; the printer reports an airduct Refused during a print (the safer option; an open
//                 and offers the mode                           decision): the print's G-code chooses the mode
//   move, home    not printing; no filament change; no other   They move the nozzle and the bed: never during a
//                 command waits; no queue job under way; the   print, and only over a plate a person confirmed clear,
//                 plate confirmed clear                         like the plate scan (it homes too)
//   gcode_line    as move: the line can do anything a move can The admin's line is not read: the safest rules hold
//   load          not printing; no filament change; no other   It heats and feeds. Into an empty extruder only (the
//                 command waits; no queue job under way; the   change of a loaded slot is two steps, unload and
//                 extruder empty; an AMS slot present, ready,  load, as the screen did in `filament-change`); the
//                 with nozzle temperatures                     temperature comes from the slot. The external spool
//                                                               is loaded by hand at the printer
//   unload        as load, and an AMS slot is loaded           The external spool's filament is pulled out by hand
//
// "Not printing" is `idle`, `finished` or `failed`; `unknown` is refused for every command. The queue job "under way"
// is any active job of the queue (uploading, starting, printing): the queue runner and the control lock each other
// as for the slot commands – the runner takes no job while `busy()`, and these commands refuse while a job is active.

import { conflict, notFound } from '../../lib/errors.ts';
import { NOZZLE_MAX_C, type AirductMode, type Fan } from '../../shared/control.ts';
import type { PrinterStateName } from '../../shared/printer.ts';
import type { Msg } from '../../shared/i18n/api/index.ts';
import type { PlateState } from '../queue/machine.ts';
import { AIRDUCT_MODE_ID, validateAmsSlotAddress, type SlotAddress } from './commands.ts';
import { TRAY_READY, type Feed, type SlotDetail } from './model.ts';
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

const PRINT_ACTIVE: ReadonlySet<PrinterStateName> = new Set(['preparing', 'printing', 'paused']);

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

export function requireTemperatureAllowed(ctx: ControlContext): void {
  requireNotPrinting(ctx, (m) => m.extended.heatingDuringPrint);
  requireQuietPrinter(ctx);
}

export function requireFanAllowed(ctx: ControlContext): void {
  if (ctx.state === 'unknown') throw conflict((m) => m.extended.stateUnknown);
}

export function requireAirductAllowed(ctx: ControlContext, mode: AirductMode): void {
  requireNotPrinting(ctx, (m) => m.extended.airductDuringPrint);
  if (ctx.airduct === null) throw conflict((m) => m.extended.noAirduct);
  if (ctx.airduct.modes !== null && !ctx.airduct.modes.includes(AIRDUCT_MODE_ID[mode])) {
    throw conflict((m) => m.extended.airductModeUnavailable);
  }
}

/** Moving an axis and homing. */
export function requireMoveAllowed(ctx: ControlContext): void {
  requireNotPrinting(ctx, (m) => m.extended.moveDuringPrint);
  requireQuietPrinter(ctx);
  if (ctx.plate !== 'clear') throw conflict((m) => m.extended.plateNotClearForMove);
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

/** Loading an AMS slot: the slot and the temperature of the change, or why not. */
export function requireLoadAllowed(
  ctx: ControlContext,
  address: SlotAddress,
): { slot: SlotDetail; temperature: number } {
  validateAmsSlotAddress(address);
  requireNotPrinting(ctx, (m) => m.extended.filamentDuringPrint);
  requireQuietPrinter(ctx);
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
  if (ctx.feed === null) throw conflict((m) => m.extended.extruderUnknown);
  if (ctx.feed.kind === 'none') throw conflict((m) => m.extended.nothingLoaded);
  if (ctx.feed.kind === 'external') throw conflict((m) => m.extended.externalLoaded);
  const from = { amsId: ctx.feed.unit, trayId: ctx.feed.slot };
  const slot = slotAt(ctx.slots, from);
  if (!slot) throw conflict((m) => m.extended.slotWithoutTemperatures);
  return { from, temperature: filamentChangeTemperature(slot) };
}

// --- Read from the raw report: the snapshot has no fans and no airduct yet (to-do `snapshot-completion`) ---

/** The report field of each fan's speed, in steps of 0 to 15 (OpenBambuAPI: part cooling, auxiliary). */
export const FAN_REPORT_FIELD: Record<Fan, string> = { part: 'cooling_fan_speed', aux: 'big_fan1_speed' };

function whole(value: Json | undefined): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) ? n : null;
}

/** A fan's speed step (0–15) in the merged report; `null` when the field is missing or no step. */
export function reportedFanStep(report: JsonObject, fan: Fan): number | null {
  const step = whole(report[FAN_REPORT_FIELD[fan]]);
  return step !== null && step >= 0 && step <= 15 ? step : null;
}

/**
 * Whether a reported step shows a fan at a speed: within one step of it. The report follows the fan as it speeds up
 * or slows down (`print-ams`: 15 down to 1 in about 8 s), not the value it was set to.
 */
export function fanStepMatches(step: number, percent: number): boolean {
  return Math.abs(step - (percent * 15) / 100) <= 1;
}

/** A step of 0–15 as a percentage. */
export const stepPercent = (step: number): number => Math.round((step / 15) * 100);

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
