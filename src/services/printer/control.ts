// Printer print start (`project_file`) and basic control (pause, resume, stop, speed, light) with safety rules
// and report-based confirmation (AP-24; development plan invariant #8). No Hono imports.
//
// Rules enforced here:
//   - A command goes only to a printer that is connected and has sent a status report since the connection was
//     made and within the last 10 s (`REPORT_STALE_MS`). The printer reports about once a second; a connection
//     that has gone quiet may be half-open, and MQTT's keepalive would notice that only after about 90 s.
//   - Every command waits for a status report arriving *after* publishing that shows the new state; otherwise it
//     fails with `timeout` (504) and a localised message. A `SUCCESS` reply alone confirms nothing.
//   - If the printer answers our `sequence_id` with `result: "FAIL"`, the command fails fast instead of waiting
//     for the timeout (e.g. `reason: "ERROR STATE"` during a filament load purge).
//   - If the MQTT connection drops while waiting, the command fails fast with `unavailable` (503). A start may
//     then have reached the printer or not: the queue's plate is occupied from the sent command on either way.
//   - `startPrint` sends `project_file` only from a pre-flight of phase `start` that passed, run here against the
//     live state (printer ready, plate `clear`, USB stick, model, nozzle, plate type, filaments: one set of rules,
//     `src/services/preflight/`), only with the filament mapping that pre-flight produced, and only when that
//     mapping equals the one the person released. It also refuses during a filament change purge (the
//     pre-flight cannot see `ams_status`) and while another command waits for its confirmation.
//   - `writeSlot` (AP-33) writes a slot with `ams_filament_setting` and then selects its K profile: never for an
//     original Bambu spool, never for the slot that feeds the extruder, never during a filament change or while
//     another command waits, and for an AMS slot only once the AMS reports it present and ready (`state` 11). The
//     K profile is the printer's own one for the filament ID and the nozzle (`kprofile.ts`); a K step that fails
//     leaves the written filament values as they are and says so in the result.
//   - `checkSlotFeed` (`ams_select_slot`) and `rereadSlot` (`ams_get_rfid`) act on an AMS slot only, never the
//     external holder, and only outside a print and a filament change, while no other command waits, and for a slot
//     that is present, ready (`state` 11, not being read) and not loaded. The re-read also needs an empty extruder
//     (feed `none`): the AMS reads no tag while a spool is loaded (HARDWARE.md). Both count as busy while they run.
//     The feed check is confirmed by a report showing the feeder move (the slot's hall bit or `state` 27) and done
//     when the slot is ready again; the re-read by a report showing the slot being read (a read state or its
//     `tray_reading_bits` bit), done when the slot is ready again with its tag fields reported.
//   - The three slot commands decide on slot values – a Bambu spool, the slot that feeds, an empty slot – and the
//     merged report keeps those of before an outage. So they are refused (`unavailable`, 503) until the status
//     reports of the current connection have carried the slot values themselves (`slotPartsMissing`, ./state.ts):
//     a first report that is partial proves nothing about the slots.
//   - Fresh after a reconnect: the same holds for the other commands that decide on the printer's state. `startPrint`
//     is refused (`ReportsAwaitedError`, 503) until the reports of this connection have carried what its pre-flight
//     and its rules read (`START_PARTS`: the slot parts – trays, external holder, feed, `gcode_state`, `ams_status`,
//     nozzle – and the USB stick); the queue runner waits on `startAwaitsReports()` as on a busy control. The plate
//     scan needs `gcode_state`, `ams_status` and the plate marker of this connection (`DETECT_PLATE_PARTS`), as it
//     waits for another marker than the one it saw first. Pause, resume, ignore and the speed need `gcode_state` of
//     this connection (`printStateAwaited`, 503). The stop does not wait: without a print state of this connection
//     it is sent anyway, since a stop to a printer that turns out idle does nothing and refusing it could leave a
//     print running. The light reads no state. In practice the answer to `pushall` at the connect carries all of it.
//   - The extended control (AP-42: temperatures, the part cooling fan, the air duct, a G-code line, loading and
//     unloading a slot) is ./extended-control.ts with the rules of ./control-rules.ts; it shares the reachability
//     check and the lock (`busy()`) of this service, and loading and unloading the slot-values check above.
//   - Before `project_file` (AP-33 step 3), `startPrint` checks the K profile of every slot the print uses that holds
//     a spool the bridge wrote (`planKProfileReselection` in ./kprofile.ts; the slot assignment names the spools:
//     option `assignedSlots`). Where the slot shows another profile than the bridge chose last, or the bridge chose
//     it for another nozzle than the printer has now (or for none known), it chooses again by
//     the one rule from the printer's list for the nozzle it has now (`kProfileTarget`), selects only if that differs
//     from what the slot shows, and the slot assignment keeps the new choice (option `keepKProfile`). Never for a slot
//     that may hold an original Bambu spool or no longer shows the filament ID of its spool, only from slot values of
//     this connection, each selection confirmed by a report, all of it within
//     `DEFAULT_K_PROFILE_RESELECT_BUDGET_MS`, and busy meanwhile. A selection that fails does not stop the start: the
//     hook `beforeSend` gets a warning per such slot for the job, and the start goes out only once no other command is
//     in flight, as without selections, and from a fresh pre-flight after any such wait. When the slots show the
//     bridge's choices, nothing is sent but `project_file` (no wait, no second pre-flight).

import { nodeTimers, type PrinterCommandTransport, type Timers } from '../../adapters/printer/connection.ts';
import { AppError, conflict, gatewayTimeout, notFound, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { ApiMessages } from '../../shared/i18n/api/index.ts';
import type {
  DetectPlateResult,
  LightControlResult,
  PrinterControlResult,
  SpeedControlResult,
  StartPrintResult,
} from '../../shared/control.ts';
import type { PlateType } from '../../shared/plate.ts';
import type {
  ManualFilamentMapping,
  PreflightResult,
  PrintAmsMapping,
  StartWarning,
} from '../../shared/preflight.ts';
import type { PrinterReading, SpeedLevel } from '../../shared/printer.ts';
import type { PrinterStateName } from '../../shared/printer.ts';
import type { KProfileResult } from '../../shared/slots.ts';
import {
  formatPreflightBlocker,
  preflightPrinterFromSnapshot,
  spoolIdsOfSlots,
  runPreflight,
  type PreflightFileInfo,
} from '../preflight/check.ts';
import { samePrintMapping, type SpoolIds, type SpoolRemainingInfo } from '../preflight/mapping.ts';
import type { PlateState } from '../queue/machine.ts';
import type { JobRecord } from '../queue/store.ts';
import {
  buildAmsFilamentSettingCommand,
  buildAmsGetRfidCommand,
  buildAmsSelectSlotCommand,
  buildDetectPlateCommand,
  buildExtrusionCaliGetCommand,
  buildExtrusionCaliSelCommand,
  buildLightCommand,
  buildPrintControlCommand,
  buildPrintSpeedCommand,
  buildProjectFileCommand,
  validateAmsSlotAddress,
  validateSlotAddress,
  type PrinterCommand,
  type ProjectFileParams,
  type SlotAddress,
  type SlotSetting,
} from './commands.ts';
import {
  createExtendedControl,
  readOnlyExtendedControl,
  type ExtendedPrinterControl,
  type ExtendedTimeouts,
  type HeatHoldStore,
} from './extended-control.ts';
import {
  bambuSpoolStatus,
  kProfileTarget,
  kProfileWarning,
  parseKProfiles,
  planKProfileReselection,
  type AssignedSlotProfile,
  type KProfile,
  type KProfileStep,
} from './kprofile.ts';
import {
  EXTERNAL_AMS_ID,
  SLOT_PARTS,
  TRAY_READ_STATES,
  TRAY_READY,
  type PrinterStatus,
  type ReportPart,
  type SlotDetail,
} from './model.ts';
import type { CommandReply, JsonObject } from './report.ts';
import {
  readingOf,
  reportPartSeen,
  reportPartsMissing,
  slotPartsMissing,
  type PrinterState,
  type PrinterStateListener,
  type PrinterStateUpdate,
} from './state.ts';

export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const DEFAULT_START_TIMEOUT_MS = 20_000;
/** Full idle plate scan (`G28 A` + `G1 Z50` + `M972`) takes ~46 s from halfway down on the P2S. */
export const DEFAULT_DETECT_PLATE_TIMEOUT_MS = 90_000;
/** Time at `Z ≈ 50 mm` after homing before confirming an unchanged plate ID (`M972` takes ~2.5 s). */
export const DEFAULT_DETECT_PLATE_SETTLE_MS = 5_000;
/** A printer without a status report for longer than this takes no commands (to-do `printer-half-open-connection`). */
export const REPORT_STALE_MS = 10_000;
/** `ams_filament_setting` until a report shows the new values (spike B: the next report, about 1 s). */
export const DEFAULT_SLOT_WRITE_TIMEOUT_MS = 10_000;
/** `extrusion_cali_get` until its answer with the K profiles (spike B: 0.3 s). */
export const DEFAULT_K_PROFILE_REPLY_TIMEOUT_MS = 5_000;
/** `extrusion_cali_sel` until a report shows the slot's new `cali_idx`. */
export const DEFAULT_K_PROFILE_SELECT_TIMEOUT_MS = 10_000;
/**
 * All the K-profile selections before one start together (`extrusion_cali_get` once, `extrusion_cali_sel` per
 * slot): a slot not reached within it is left with a warning. Well inside the queue runner's 120 s
 * (`RUNNER_BUSY_LIMIT_MS`), which it never has to wait for: the runner is inside `startPrint` meanwhile.
 */
export const DEFAULT_K_PROFILE_RESELECT_BUDGET_MS = 30_000;
/** `ams_select_slot` until the slot is ready again after the feeder moved (HARDWARE.md: about 3.6 s in all). */
export const DEFAULT_SLOT_CHECK_TIMEOUT_MS = 10_000;
/** `ams_get_rfid` until a report shows the AMS reading the slot (recording `slot-insert`: the next report, ~1 s). */
export const DEFAULT_SLOT_READ_START_TIMEOUT_MS = 10_000;
/** From the start of a re-read until the slot is read and ready (HARDWARE.md: ~21 s third-party, ~37 s Bambu). */
export const DEFAULT_SLOT_READ_TIMEOUT_MS = 60_000;
/** Tray `state` while the AMS rotates or moves a spool: briefly during a feed check (HARDWARE.md). */
const TRAY_MOVING = 27;

/** What `writeSlot` writes, and where. */
export type WriteSlotInput = SlotAddress & { setting: SlotSetting };

export type SlotWriteResult = {
  /** When a report showed the written values. */
  confirmed_at: string;
  k_profile: KProfileResult;
  /** The nozzle diameter (mm) the K profile was chosen for; `null` when the printer reported none. */
  nozzle_diameter: number | null;
};

/** The position of a report's slot details, if the printer reports it. */
export function findSlot(
  slots: readonly SlotDetail[],
  { amsId, trayId }: SlotAddress,
): SlotDetail | undefined {
  return slots.find((slot) => slot.ams_id === amsId && slot.tray_id === trayId);
}

/**
 * The slot `writeSlot` may write, from the slot details of the latest report; throws why not otherwise. Shared by
 * the real service and the simulation.
 */
export function requireWritableSlot(slots: readonly SlotDetail[], address: SlotAddress): SlotDetail {
  validateSlotAddress(address);
  const slot = findSlot(slots, address);
  if (!slot) throw notFound((m) => m.slots.unknownSlot(address.amsId, address.trayId));
  const bambu = bambuSpoolStatus(slot);
  if (bambu === 'bambu') throw conflict((m) => m.slots.bambuSpool);
  if (slot.in_use) throw conflict((m) => m.slots.slotInUse);
  if (slot.ams_id !== EXTERNAL_AMS_ID) {
    if (slot.present !== true) throw conflict((m) => m.slots.slotEmpty);
    // A slot whose tag fields are not reported yet may still turn out to hold a Bambu spool.
    if (slot.state !== TRAY_READY || bambu === 'unknown') throw conflict((m) => m.slots.slotNotReady);
  }
  return slot;
}

/** When the feed check of a slot was confirmed and done. */
export type SlotFeedCheck = { moved_at: string; finished_at: string };

/** When the re-read of a slot began and ended, and the slot as the AMS read it. */
export type SlotReread = { started_at: string; finished_at: string; slot: SlotDetail };

/** What the feed check and the re-read need to know of the printer. */
export type FeederPrinter = {
  state: PrinterStateName;
  filamentChanging: boolean;
  /** Nothing is loaded in the extruder; `null` when not known. */
  extruderEmpty: boolean | null;
  slots: readonly SlotDetail[];
};

/**
 * The AMS slot `checkSlotFeed` (`check`) or `rereadSlot` (`reread`) may act on, from the latest report; throws why
 * not otherwise. Shared by the real service and the simulation.
 */
export function requireFeederSlot(
  printer: FeederPrinter,
  address: SlotAddress,
  action: 'check' | 'reread',
): SlotDetail {
  validateAmsSlotAddress(address);
  if (ACTIVE_STATES.has(printer.state)) throw conflict((m) => m.slots.printing);
  if (printer.filamentChanging) throw conflict((m) => m.control.filamentChanging);
  const slot = findSlot(printer.slots, address);
  if (!slot) throw notFound((m) => m.slots.unknownSlot(address.amsId, address.trayId));
  if (slot.present !== true) throw conflict((m) => m.slots.slotEmpty);
  if (slot.in_use) throw conflict((m) => m.slots.slotInUse);
  if (action === 'reread' && printer.extruderEmpty !== true) throw conflict((m) => m.slots.extruderLoaded);
  if (slot.state !== TRAY_READY || slot.reading === true) throw conflict((m) => m.slots.slotNotReady);
  return slot;
}

/** The AMS reads the slot's tag: a read state or its bit in `tray_reading_bits`. */
export const slotIsReading = (slot: SlotDetail): boolean =>
  slot.reading === true || (slot.state !== null && TRAY_READ_STATES.has(slot.state));

/** An answer to `extrusion_cali_get` that lists no profile (`filaments: []`). */
const isEmptyProfileList = (body: JsonObject): boolean =>
  Array.isArray(body.filaments) && body.filaments.length === 0;

const sameText = (a: string | null, b: string) => a !== null && a.toUpperCase() === b.toUpperCase();

/** Whether a reported slot shows the values `ams_filament_setting` wrote; colours by RGB, any case. */
export function slotShowsSetting(slot: SlotDetail | undefined, setting: SlotSetting): boolean {
  return (
    slot !== undefined &&
    sameText(slot.tray_type, setting.tray_type.trim()) &&
    sameText(slot.tray_info_idx, setting.tray_info_idx) &&
    slot.tray_color !== null &&
    sameText(slot.tray_color.slice(0, 6), setting.tray_color.slice(0, 6)) &&
    slot.nozzle_temp_min === setting.nozzle_temp_min &&
    slot.nozzle_temp_max === setting.nozzle_temp_max
  );
}

/** What `startPrint` needs: the file on the stick, the job's parsed file data and the mapping it was released with. */
export type StartPrintInput = Omit<ProjectFileParams, 'bedType' | 'mapping'> & {
  /** What the pre-flight needs of the job's file (its parsed metadata). */
  file: PreflightFileInfo;
  /** Slots a person chose by hand for the job. */
  overrides?: readonly ManualFilamentMapping[];
  /** What is left on the spools in the slots (the low-filament warning, never a blocker); none without. */
  spools?: readonly SpoolRemainingInfo[];
  /** The mapping of the release pre-flight the person released (`JobRecord.printMapping`); `null` blocks. */
  releasedMapping: PrintAmsMapping | null;
};

/**
 * The start input for a job of the queue: its parsed file data, its plate and MD5, the mapping it was released
 * with, the slots a person chose by hand (the start's pre-flight maps with them as the release's did, so a
 * hand-mapped job meets its released mapping), its print options and what is left on the spools in the slots
 * (`spools`, as the release pre-flight reads them: `PrinterService.spools()`). `fileName` is the name on the stick
 * (`remoteFileNameForJob` of the FTPS adapter), `taskId` a fresh one (`newTaskId()`).
 */
export function startInputForJob(
  job: Pick<
    JobRecord,
    | 'plate'
    | 'md5'
    | 'printerModelId'
    | 'printerModel'
    | 'nozzleDiameter'
    | 'plateType'
    | 'filaments'
    | 'printMapping'
    | 'filamentOverrides'
    | 'printOptions'
  >,
  fileName: string,
  taskId: string,
  spools: readonly SpoolRemainingInfo[] = [],
): StartPrintInput {
  return {
    fileName,
    plate: job.plate,
    // A job without an MD5 fails the builder's check (400): nothing is sent.
    md5: job.md5 ?? '',
    taskId,
    file: {
      printer_model_id: job.printerModelId,
      printer_model: job.printerModel,
      nozzle_diameter: job.nozzleDiameter,
      plate_type: job.plateType,
      filaments: job.filaments,
    },
    overrides: job.filamentOverrides,
    spools,
    releasedMapping: job.printMapping,
    bedLeveling: job.printOptions.bed_leveling,
    flowCali: job.printOptions.flow_cali,
    timelapse: job.printOptions.timelapse,
  };
}

/** What the start has to tell the job when it goes out. */
export type StartNotes = {
  /** One per slot whose K profile could not be checked or selected again (`k_profile_not_selected`). */
  warnings: StartWarning[];
};

/**
 * Called once, synchronously, after every check passed and right before `project_file` is published. The queue's
 * `startSent` belongs here, so that the plate is occupied from the sent command on (docs/QUEUE.md), with the notes
 * for the job. If it throws, nothing is sent.
 */
export type BeforeStartSent = (notes: StartNotes) => void;

export interface PrinterControlService extends ExtendedPrinterControl {
  pause(): Promise<PrinterControlResult>;
  resume(): Promise<PrinterControlResult>;
  /** Sends `ignore` to skip a recoverable warning pause (e.g. build-plate mismatch 0500-8051 / unread 0500-8062). */
  ignore(): Promise<PrinterControlResult>;
  stop(): Promise<PrinterControlResult>;
  setSpeed(level: SpeedLevel): Promise<SpeedControlResult>;
  setLight(on: boolean): Promise<LightControlResult>;
  /**
   * Runs the fixed P2S build-plate detection macro (`G28 A`, `G1 Z50`, `M972 S19 P1 T50000`) while idle.
   * Refused unless `plate.state === 'clear'` and no print is active.
   */
  detectPlate(): Promise<DetectPlateResult>;
  /**
   * Sends `project_file` and waits until a status report shows the print `preparing` or `printing` under its
   * `task_id`. Before that it selects the K profiles of the used slots again where the printer lost them (see the
   * rules above). No HTTP route calls it: the queue's start does (release, upload, start), and the rules above hold
   * whoever calls it.
   */
  startPrint(input: StartPrintInput, beforeSend: BeforeStartSent): Promise<StartPrintResult>;
  /**
   * Writes material, filament ID, colour and nozzle temperatures into a slot (`ams_filament_setting`), confirmed by
   * a later report, then selects the slot's K profile (`extrusion_cali_get`, `extrusion_cali_sel`). Refused for an
   * original Bambu spool, the slot that feeds the extruder, an AMS slot that is not present and ready, during a
   * filament change and while another command waits.
   */
  writeSlot(input: WriteSlotInput): Promise<SlotWriteResult>;
  /**
   * The feed check of an AMS slot (`ams_select_slot`): the feeder moves the filament a little. Confirmed by a report
   * showing it move (the slot's hall bit or `state` 27), done when the slot is ready again. Refused for the external
   * holder (400), during a print or a filament change, while another command waits, and for a slot that is empty,
   * loaded or not ready (409); 404 for a slot the report does not name.
   */
  checkSlotFeed(address: SlotAddress): Promise<SlotFeedCheck>;
  /**
   * Reads an AMS slot's spool again (`ams_get_rfid`), as pushing it in does. Confirmed by a report showing the slot
   * being read, done when it is ready again with its tag fields. The same refusals as the feed check, and refused
   * unless the extruder is empty.
   */
  rereadSlot(address: SlotAddress): Promise<SlotReread>;
  /**
   * Whether a start would be refused now because the reports since the connection was made have not yet carried
   * everything it reads (`START_PARTS`; `ReportsAwaitedError`). Read-only; the queue runner waits on it as on
   * `busy()`. Says nothing about the connection itself.
   */
  startAwaitsReports(): boolean;
  /**
   * Whether the connection is up but no report of it has named `gcode_state` yet: the state of the merged report may
   * be that of before the outage. The stop is sent anyway then (see `stop`); the queue runner's cancel does the same.
   * False while unreachable (a command is refused then) and once this connection's reports have named the state.
   */
  awaitsPrintState(): boolean;
  /**
   * Whether a command sequence is under way (a command waiting for its confirmation, a plate scan, a slot write, a
   * feed check, a re-read, a start selecting K profiles again, a filament change the bridge sent until it is over):
   * then `startPrint`, `detectPlate`, `writeSlot`, `checkSlotFeed`, `rereadSlot` and the extended commands that heat
   * or feed refuse with `commandInProgress`. Read-only; the queue runner waits on it before a start.
   */
  busy(): boolean;
}

export type ObservablePrinterState = {
  state(): PrinterState;
  subscribe(listener: PrinterStateListener): () => void;
};

/** The plate as the queue keeps it: its state and the plate type set on the bed. */
export type PlateView = { state: PlateState; type: PlateType | null };

export type PrinterControlOptions = {
  store: ObservablePrinterState;
  transport: PrinterCommandTransport;
  /** The plate as the queue keeps it (`queue.plate()`). */
  plate: () => PlateView;
  log: Logger;
  timers?: Timers;
  now?: () => string;
  /** Wall clock in milliseconds, compared with the times of the reports. */
  nowMs?: () => number;
  commandTimeoutMs?: number;
  startTimeoutMs?: number;
  detectPlateTimeoutMs?: number;
  detectPlateSettleMs?: number;
  slotWriteTimeoutMs?: number;
  kProfileReplyTimeoutMs?: number;
  kProfileSelectTimeoutMs?: number;
  slotCheckTimeoutMs?: number;
  slotReadStartTimeoutMs?: number;
  slotReadTimeoutMs?: number;
  /**
   * Whether the queue has an active job (uploading, starting, printing): the extended commands that heat or
   * feed refuse then. Without it they always refuse – the safe side for a control that does not know the queue.
   */
  queueActive?: () => boolean;
  extendedTimeouts?: Partial<ExtendedTimeouts>;
  /** Where the extended control's heater holds survive a restart (./heat-holds.ts); memory only without it. */
  heatHolds?: HeatHoldStore;
  /**
   * The slots holding a spool the bridge wrote, with the K profile it chose last (the slot assignment's
   * `assignedProfiles`): the start checks those slots. Without it the start checks none.
   */
  assignedSlots?: () => readonly AssignedSlotProfile[];
  /** Keeps a slot's new K-profile choice made before a start (the slot assignment's `keepKProfile`). */
  keepKProfile?: (address: SlotAddress, caliIdx: number, nozzleDiameter: number | null) => void;
  kProfileReselectBudgetMs?: number;
};

/** A used slot whose K profile the start chooses again. */
type ReselectionTodo = { address: SlotAddress; step: Extract<KProfileStep, { kind: 'choose' }> };

const ACTIVE_STATES: ReadonlySet<PrinterStateName> = new Set(['preparing', 'printing', 'paused']);

/**
 * The refusal while the printer is connected and reports, but its reports since the connection was made have not
 * yet carried what the bridge acts on the slots by (`slotPartsMissing`): 503 like an unreachable printer, with a
 * text of its own and `details[0].path` `slots.awaiting_slots`, so that a client can tell the two apart.
 */
export function slotsAwaitedError(): AppError {
  const text = (m: ApiMessages) => m.slots.awaitingSlots;
  return new AppError('unavailable', 503, text, [{ path: 'slots.awaiting_slots', message: text }]);
}

/**
 * What a start reads of the printer's reports, all of which must be this connection's: the slot parts (the trays and
 * the external holder the pre-flight maps the filaments to, the feed, `gcode_state` for "ready", `ams_status` for a
 * filament change, the nozzle) and the USB stick it prints from. The printer model comes from `get_version`, the
 * plate state and type from the queue.
 */
export const START_PARTS: readonly ReportPart[] = [...SLOT_PARTS, 'sdcard'];
/** What the plate scan reads: no print, no filament change, and the marker it waits to see change. */
export const DETECT_PLATE_PARTS: readonly ReportPart[] = ['gcode_state', 'ams_status', 'plate_marker'];

/**
 * The refusal of a start (or a plate scan) while the printer is connected and reports, but its reports since the
 * connection was made have not yet carried everything the command reads: the merged report still holds values of
 * before an outage. 503 with `details[0].path` `printer.awaiting_reports`; the queue runner waits instead of putting
 * the job on hold. Nothing was sent.
 */
export class ReportsAwaitedError extends AppError {
  constructor() {
    const text = (m: ApiMessages) => m.control.reportsAwaited;
    super('unavailable', 503, text, [{ path: 'printer.awaiting_reports', message: text }]);
    this.name = 'ReportsAwaitedError';
  }
}

/** The refusal of pause, resume, ignore and the speed until this connection's reports have named `gcode_state`. */
export function printStateAwaitedError(): AppError {
  const text = (m: ApiMessages) => m.control.printStateAwaited;
  return new AppError('unavailable', 503, text, [{ path: 'printer.awaiting_print_state', message: text }]);
}

/**
 * Whether the printer may take a command by its connection: reachable, and a status report since the connection was
 * made and within `REPORT_STALE_MS`. The queue runner starts nothing from an older look either.
 */
export function reportIsFresh(
  connection: { reachable: boolean; since: string | null; last_report_at: string | null },
  nowMs: number,
): boolean {
  if (!connection.reachable) return false;
  const reportMs = connection.last_report_at === null ? NaN : Date.parse(connection.last_report_at);
  const sinceMs = connection.since === null ? -Infinity : Date.parse(connection.since);
  return reportMs >= sinceMs && nowMs - reportMs <= REPORT_STALE_MS;
}

/**
 * The start's own pre-flight refused it: blocked (`preflight_blocked`), or passed with another mapping than the
 * released one (`mapping_changed`). Carries the result, so that the queue can show a person why. Nothing was sent.
 */
export class StartRefusedError extends AppError {
  readonly reason: 'preflight_blocked' | 'mapping_changed';
  readonly preflight: PreflightResult;

  constructor(reason: StartRefusedError['reason'], preflight: PreflightResult, error: AppError) {
    super(error.code, error.status, error.text, error.details);
    this.name = 'StartRefusedError';
    this.reason = reason;
    this.preflight = preflight;
  }
}

/**
 * The gate of a print start, shared by the real service and the simulation: runs the pre-flight of phase `start`
 * against the printer as it is now and returns the `project_file` command built from its mapping. Throws an
 * `AppError` when anything is against the start.
 */
export function prepareStart(
  input: StartPrintInput,
  sequenceId: string,
  printer: { reading: PrinterReading; plate: PlateView; filamentChanging: boolean; spoolIds: SpoolIds },
): PrinterCommand {
  return prepareStartWithMapping(input, sequenceId, printer).command;
}

/** `prepareStart`, with the filament mapping the command carries. */
function prepareStartWithMapping(
  input: StartPrintInput,
  sequenceId: string,
  printer: { reading: PrinterReading; plate: PlateView; filamentChanging: boolean; spoolIds: SpoolIds },
): { command: PrinterCommand; mapping: PrintAmsMapping } {
  if (printer.filamentChanging) throw conflict((m) => m.control.filamentChanging);

  const result = runPreflight(
    {
      file: input.file,
      printer: {
        ...preflightPrinterFromSnapshot({ ...printer.reading, plate: printer.plate }),
        // As the release read them: a result the start keeps (a refused start) has the same value for the same spools.
        spool_ids: printer.spoolIds,
      },
      overrides: input.overrides,
      spools: input.spools,
    },
    { phase: 'start' },
  );
  const bedType = printer.plate.type;
  if (result.status !== 'passed' || result.print_mapping === null || bedType === null) {
    throw new StartRefusedError(
      'preflight_blocked',
      result,
      new AppError(
        'conflict',
        409,
        (m) => m.control.preflightBlocked,
        result.blockers.map((blocker) => ({
          path: `preflight.${blocker.code}`,
          message: (m) => formatPreflightBlocker(blocker, m),
        })),
      ),
    );
  }
  if (!samePrintMapping(result.print_mapping, input.releasedMapping)) {
    throw new StartRefusedError(
      'mapping_changed',
      result,
      conflict((m) => m.control.mappingChanged),
    );
  }

  const {
    file: _file,
    overrides: _overrides,
    spools: _spools,
    releasedMapping: _released,
    ...params
  } = input;
  return {
    command: buildProjectFileCommand(sequenceId, { ...params, bedType, mapping: result.print_mapping }),
    mapping: result.print_mapping,
  };
}

export function createPrinterControlService({
  store,
  transport,
  plate,
  log,
  timers = nodeTimers,
  now = () => isoNow(),
  nowMs = () => Date.now(),
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  detectPlateTimeoutMs = DEFAULT_DETECT_PLATE_TIMEOUT_MS,
  detectPlateSettleMs = DEFAULT_DETECT_PLATE_SETTLE_MS,
  slotWriteTimeoutMs = DEFAULT_SLOT_WRITE_TIMEOUT_MS,
  kProfileReplyTimeoutMs = DEFAULT_K_PROFILE_REPLY_TIMEOUT_MS,
  kProfileSelectTimeoutMs = DEFAULT_K_PROFILE_SELECT_TIMEOUT_MS,
  slotCheckTimeoutMs = DEFAULT_SLOT_CHECK_TIMEOUT_MS,
  slotReadStartTimeoutMs = DEFAULT_SLOT_READ_START_TIMEOUT_MS,
  slotReadTimeoutMs = DEFAULT_SLOT_READ_TIMEOUT_MS,
  queueActive = () => true,
  extendedTimeouts,
  heatHolds,
  assignedSlots = () => [],
  keepKProfile = () => undefined,
  kProfileReselectBudgetMs = DEFAULT_K_PROFILE_RESELECT_BUDGET_MS,
}: PrinterControlOptions): PrinterControlService {
  let sequence = 20_000;
  const nextSequenceId = () => {
    sequence += 1;
    return String(sequence);
  };
  /** Commands published and not yet confirmed, refused or timed out. */
  let inFlight = 0;
  /** Waiting until no command is in flight (`waitForNothingInFlight`). */
  const idleWaiters = new Set<() => void>();
  /** No command in flight, the extended control's own included (it confirms its commands itself). */
  const nothingInFlight = () => inFlight === 0 && !extended.busy();
  const wakeIfIdle = () => {
    if (nothingInFlight()) for (const wake of [...idleWaiters]) wake();
  };
  /** One command less in flight; at none, the waiters go on. */
  const settledOne = () => {
    inFlight -= 1;
    wakeIfIdle();
  };
  /**
   * Resolves `true` once no command is in flight (at once when none is), `false` after `ms`. Every command has its
   * own time limit, so the wait ends unless new commands keep coming.
   */
  function waitForNothingInFlight(ms: number): Promise<boolean> {
    if (nothingInFlight()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (idle: boolean) => {
        idleWaiters.delete(wake);
        timers.clearTimeout(timer);
        resolve(idle);
      };
      const wake = () => done(true);
      idleWaiters.add(wake);
      const timer = timers.setTimeout(() => done(nothingInFlight()), ms);
    });
  }
  /** True while an idle plate detection scan (light + macro) is under way. */
  let detectingPlate = false;
  /** True while a slot is written and its K profile selected (up to three commands). */
  let writingSlot = false;
  /** True while the AMS checks a slot's feed or reads a slot again (the re-read waits beyond its command). */
  let amsSlotBusy = false;
  /** True while a start selects the K profiles of its slots again, until its send. */
  let preparingStart = false;
  /** Another command sequence is under way: a start, a plate scan or a slot write would race against it. */
  const busy = (): boolean =>
    inFlight > 0 || detectingPlate || writingSlot || amsSlotBusy || preparingStart || extended.busy();

  /** The printer as the feed check and the re-read see it. */
  const feederPrinter = (status: PrinterStatus): FeederPrinter => ({
    state: status.state,
    filamentChanging: status.filament_changing,
    extruderEmpty: status.feed === null ? null : status.feed.kind === 'none',
    slots: status.slots,
  });

  /** Temperatures, fans, airduct, moves, a G-code line, loading a slot (AP-42): same reachability, same lock. */
  const extended = createExtendedControl({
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
    onSettled: wakeIfIdle,
    timeouts: extendedTimeouts,
  });

  /** The printer, if it may take a command now: connected, and a report since the connect within the limit. */
  function requireReachable(): PrinterState {
    const current = store.state();
    if (!current.connection.reachable) throw unavailable((m) => m.control.printerUnreachable);
    if (!reportIsFresh(current.connection, nowMs()) || current.status === null) {
      log.warn('Printer command refused: no recent status report', {
        last_report_at: current.connection.last_report_at,
      });
      throw unavailable((m) => m.control.printerSilent);
    }
    return current;
  }

  /**
   * The printer for a slot command, which decides on slot values (a Bambu spool, the slot that feeds, an empty
   * slot), on whether a filament change is under way and, for the K profile, on the nozzle: those must be the
   * printer's of this connection, not what the merged report keeps from before an outage (`slotPartsMissing`).
   * After a (re)connect that takes until the answer to `pushall`.
   */
  function requireSlotValues(): PrinterState {
    const current = requireReachable();
    const missing = slotPartsMissing(current);
    if (missing.length > 0) {
      log.warn('Slot command refused: no report since the connect has carried the slot values', { missing });
      throw slotsAwaitedError();
    }
    return current;
  }

  /** The printer for a command that reads `parts`: each must be this connection's where the merged report holds it. */
  function requireReportsOf(parts: readonly ReportPart[], action: string): PrinterState {
    const current = requireReachable();
    const missing = reportPartsMissing(current, parts);
    if (missing.length > 0) {
      log.warn('Printer command refused: no report since the connect has carried what it reads', {
        action,
        missing,
      });
      throw new ReportsAwaitedError();
    }
    return current;
  }

  /** The printer for a command that decides on the print state: `gcode_state` of this connection. */
  function requirePrintState(action: string): PrinterState {
    const current = requireReachable();
    if (!reportPartSeen(current, 'gcode_state')) {
      log.warn('Printer command refused: no report since the connect has named the print state', { action });
      throw printStateAwaitedError();
    }
    return current;
  }

  async function sendAndConfirm<T>(
    command: PrinterCommand,
    timeoutMs: number,
    timeoutError: () => AppError,
    matchStatus: ((status: PrinterStatus, confirmedAt: string) => T | null) | null,
    settle?: {
      ms: number;
      isReady: (status: PrinterStatus) => boolean;
      value: (status: PrinterStatus, confirmedAt: string) => T;
    },
    /** For a command whose answer carries the data (`extrusion_cali_get`): its `SUCCESS` answer resolves it. */
    matchReply?: (reply: CommandReply) => T | null,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: unknown = null;
      let settleTimer: unknown = null;
      inFlight += 1;

      const clearSettleTimer = () => {
        if (settleTimer !== null) {
          timers.clearTimeout(settleTimer);
          settleTimer = null;
        }
      };

      const finish = (outcome: { ok: true; value: T } | { ok: false; error: AppError }) => {
        if (settled) return;
        settled = true;
        settledOne();
        if (timer !== null) timers.clearTimeout(timer);
        clearSettleTimer();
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
        // A command whose answer carries data sees its answer first: a FAIL may still be an answer.
        if (
          matchReply &&
          reply &&
          reply.namespace === command.namespace &&
          reply.command === command.command &&
          reply.sequence_id === command.sequenceId
        ) {
          const answered = matchReply(reply);
          if (answered !== null) {
            log.info('Printer answered command', { command: command.command });
            finish({ ok: true, value: answered });
            return;
          }
        }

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

        // Reports are socket events: every one handled from here on arrived after the publish below.
        if (matchStatus && update.isStatusReport && update.state.status) {
          const confirmedAt = update.event.type === 'message' ? update.event.at : now();
          const matched = matchStatus(update.state.status, confirmedAt);
          if (matched !== null) {
            log.info('Printer confirmed command', { command: command.command });
            finish({ ok: true, value: matched });
            return;
          }
          if (settle) {
            if (settle.isReady(update.state.status)) {
              if (settleTimer === null) {
                settleTimer = timers.setTimeout(() => {
                  settleTimer = null;
                  const latest = store.state().status;
                  if (!latest) return;
                  log.info('Printer confirmed command', { command: command.command });
                  finish({ ok: true, value: settle.value(latest, now()) });
                }, settle.ms);
              }
            } else {
              clearSettleTimer();
            }
          }
        }
      };

      // Subscribe BEFORE publishing so an immediate FAIL reply or a fast report can never be missed.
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

  /**
   * Waits, sending nothing, until a later status report matches: the second half of a command that runs long (the
   * re-read). Fails on a lost connection and after `timeoutMs`.
   */
  function awaitReport<T>(
    label: string,
    timeoutMs: number,
    timeoutError: () => AppError,
    matchStatus: (status: PrinterStatus, confirmedAt: string) => T | null,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: unknown = null;
      inFlight += 1;
      const finish = (outcome: { ok: true; value: T } | { ok: false; error: AppError }) => {
        if (settled) return;
        settled = true;
        settledOne();
        if (timer !== null) timers.clearTimeout(timer);
        unsubscribe();
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
      };
      const unsubscribe = store.subscribe((update) => {
        if (settled) return;
        if (update.event.type === 'disconnected') {
          log.warn('Printer disconnected while waiting for a command to finish', { command: label });
          finish({ ok: false, error: unavailable((m) => m.control.connectionLost) });
          return;
        }
        if (!update.isStatusReport || !update.state.status) return;
        const confirmedAt = update.event.type === 'message' ? update.event.at : now();
        const matched = matchStatus(update.state.status, confirmedAt);
        if (matched !== null) finish({ ok: true, value: matched });
      });
      timer = timers.setTimeout(() => {
        log.warn('Printer did not finish command in time', { command: label, timeout_ms: timeoutMs });
        finish({ ok: false, error: timeoutError() });
      }, timeoutMs);
    });
  }

  /** The printer's K profiles for the nozzle (`extrusion_cali_get`, answered with the list). Throws on a failure. */
  async function readKProfiles(nozzle: number, timeoutMs: number): Promise<KProfile[]> {
    const body = await sendAndConfirm<JsonObject>(
      buildExtrusionCaliGetCommand(nextSequenceId(), nozzle),
      timeoutMs,
      () => gatewayTimeout((m) => m.slots.timeoutKProfile),
      null,
      undefined,
      // Finding no profile the printer answers `fail`, `reason: "Not find"`, `filaments: []` (recordings
      // `session`, `filament-setting`, `print-external`): an empty list, not a failure.
      (reply) => (reply.ok || isEmptyProfileList(reply.body) ? reply.body : null),
    );
    return parseKProfiles(body);
  }

  /** `extrusion_cali_sel` for one slot, confirmed by a report showing its new `cali_idx`. Throws on a failure. */
  async function sendKProfileSelection(
    address: SlotAddress,
    caliIdx: number,
    filamentId: string,
    nozzle: number,
    timeoutMs: number,
  ): Promise<void> {
    await sendAndConfirm(
      buildExtrusionCaliSelCommand(nextSequenceId(), {
        ...address,
        caliIdx,
        filamentId,
        nozzleDiameter: nozzle,
      }),
      timeoutMs,
      () => gatewayTimeout((m) => m.slots.timeoutKProfile),
      (status, confirmedAt) => (findSlot(status.slots, address)?.cali_idx === caliIdx ? confirmedAt : null),
    );
  }

  /**
   * The K profile of a slot just written: the printer's profiles for the nozzle, the one rule (`kProfileTarget`), and
   * `extrusion_cali_sel` when the slot has another one. Never throws: a failure is the result `failed`.
   */
  async function selectKProfile(
    address: SlotAddress,
    filamentId: string,
  ): Promise<{ k_profile: KProfileResult; nozzle_diameter: number | null }> {
    // The nozzle the choice is made for, and kept with it: a later nozzle change is noticed by it.
    const nozzle = store.state().status?.nozzle_diameter ?? null;
    const failed = (why: string) => {
      log.warn('The K profile of a slot could not be selected', {
        ams_id: address.amsId,
        tray_id: address.trayId,
        why,
      });
      const k_profile: KProfileResult = { status: 'failed', cali_idx: null, name: null, reason: null };
      return { k_profile, nozzle_diameter: nozzle };
    };
    if (nozzle === null) return failed('nozzle_unknown');

    let profiles: KProfile[];
    try {
      profiles = await readKProfiles(nozzle, kProfileReplyTimeoutMs);
    } catch {
      return failed('profiles_unread');
    }

    const currentIdx = findSlot(store.state().status?.slots ?? [], address)?.cali_idx ?? null;
    const choice = kProfileTarget(profiles, filamentId, nozzle, currentIdx);
    const matched = choice.reason === 'matched';
    const result: KProfileResult = {
      status: matched ? 'set' : 'default',
      cali_idx: choice.cali_idx,
      name: choice.name,
      reason: choice.reason,
    };
    // A profile a person selected at the printer, one of several that fit, stays: it is no default.
    if (choice.kept) return { k_profile: { ...result, status: 'unchanged' }, nozzle_diameter: nozzle };
    if (currentIdx === choice.cali_idx) {
      return {
        k_profile: { ...result, status: matched ? 'unchanged' : 'default' },
        nozzle_diameter: nozzle,
      };
    }

    try {
      await sendKProfileSelection(address, choice.cali_idx, filamentId, nozzle, kProfileSelectTimeoutMs);
    } catch {
      return failed('selection_unconfirmed');
    }
    log.info('Selected the K profile of a slot', {
      ams_id: address.amsId,
      tray_id: address.trayId,
      cali_idx: choice.cali_idx,
      reason: choice.reason,
    });
    return { k_profile: result, nozzle_diameter: nozzle };
  }

  /** Notes why a slot's K profile was not selected again, and the warning for the job. */
  function warnKProfile(warnings: StartWarning[], address: SlotAddress, why: string): void {
    log.warn('The K profile of a slot was not selected again before the start', {
      ams_id: address.amsId,
      tray_id: address.trayId,
      why,
    });
    warnings.push(kProfileWarning(address));
  }

  /**
   * Before a start, the half that sends nothing: which used slots need a K profile selected again (or chosen again
   * first), and the warnings for those the bridge cannot tell. Empty `todo` – the common case – means no command.
   */
  function planReselection(mapping: PrintAmsMapping): {
    warnings: StartWarning[];
    todo: ReselectionTodo[];
    nozzle: number;
  } {
    const warnings: StartWarning[] = [];
    const assigned = assignedSlots();
    const state = store.state();
    const nozzle = state.status?.nozzle_diameter ?? null;
    if (assigned.length === 0) return { warnings, todo: [], nozzle: nozzle ?? 0 };
    const plan = planKProfileReselection(mapping, assigned, state.status?.slots ?? [], nozzle);
    // After a reconnect the merged report may still show the profiles of before a restart of the printer – exactly
    // the case this is for. Until this connection's reports carried the slots, nothing is known: warn, send nothing.
    const fresh = slotPartsMissing(state).length === 0;
    const todo: ReselectionTodo[] = [];
    for (const { address, step } of plan) {
      if (step.kind === 'leave' && step.why === 'bambu') continue;
      if (!fresh) warnKProfile(warnings, address, 'slots_not_fresh');
      else if (step.kind === 'leave') continue;
      else if (step.kind === 'unknown') warnKProfile(warnings, address, step.why);
      else if (nozzle === null) warnKProfile(warnings, address, 'nozzle_unknown');
      else todo.push({ address, step });
    }
    return { warnings, todo, nozzle: nozzle ?? 0 };
  }

  /**
   * Before a start, the half that sends: the printer's profiles for the nozzle once, then per slot the one rule
   * (`kProfileTarget`) against what the slot shows now, `extrusion_cali_sel` only where that differs – confirmed by a
   * report – and the new choice kept by the slot assignment, all within the budget. Never throws: a slot it cannot
   * choose or select for adds a warning. Answers how many commands it sent.
   */
  async function runReselection(
    todo: readonly ReselectionTodo[],
    nozzle: number,
    warnings: StartWarning[],
  ): Promise<number> {
    const deadline = nowMs() + kProfileReselectBudgetMs;
    let sent = 0;
    /** The printer's profiles, read once for all slots; `null` when they could not be. */
    let profiles: KProfile[] | null | undefined;
    for (const { address, step } of todo) {
      // A printer gone quiet or away takes nothing more; the start then ends at its own check.
      if (!reportIsFresh(store.state().connection, nowMs())) {
        warnKProfile(warnings, address, 'printer_unreachable');
        continue;
      }
      if (deadline - nowMs() <= 0) {
        warnKProfile(warnings, address, 'time_spent');
        continue;
      }
      if (profiles === undefined) {
        sent += 1;
        profiles = await readKProfiles(nozzle, Math.min(kProfileReplyTimeoutMs, deadline - nowMs())).catch(
          () => null,
        );
      }
      if (profiles === null) {
        warnKProfile(warnings, address, 'profiles_unread');
        continue;
      }
      const reported = findSlot(store.state().status?.slots ?? [], address)?.cali_idx ?? null;
      const choice = kProfileTarget(profiles, step.filamentId, nozzle, reported);
      const keep = () => {
        keepKProfile(address, choice.cali_idx, nozzle);
        log.info('Chose the K profile of a slot again before the start', {
          ams_id: address.amsId,
          tray_id: address.trayId,
          cali_idx: choice.cali_idx,
          reported_cali_idx: reported,
          reason: choice.reason,
          kept_the_slots_own: choice.kept,
        });
      };
      if (reported === choice.cali_idx) {
        keep();
        continue;
      }
      const left = deadline - nowMs();
      if (left <= 0) {
        warnKProfile(warnings, address, 'time_spent');
        continue;
      }
      try {
        sent += 1;
        await sendKProfileSelection(
          address,
          choice.cali_idx,
          step.filamentId,
          nozzle,
          Math.min(kProfileSelectTimeoutMs, left),
        );
        keep();
      } catch {
        warnKProfile(warnings, address, 'selection_unconfirmed');
      }
    }
    return sent;
  }

  return {
    async pause() {
      const current = requirePrintState('pause');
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
      const current = requirePrintState('resume');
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

    async ignore() {
      const current = requirePrintState('ignore');
      const state = current.status?.state ?? 'unknown';
      if (state !== 'paused') {
        throw conflict((m) => m.control.notPaused);
      }
      const cmd = buildPrintControlCommand(nextSequenceId(), 'ignore');
      return sendAndConfirm(
        cmd,
        commandTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutIgnore),
        (status, confirmedAt) =>
          (status.state === 'printing' || status.state === 'preparing') &&
          (status.print_error === null || status.print_error === 0)
            ? { state: status.state, confirmed_at: confirmedAt }
            : null,
      );
    },

    async stop() {
      const current = requireReachable();
      const state = current.status?.state ?? 'unknown';
      if (!reportPartSeen(current, 'gcode_state')) {
        // Right after a (re)connect the state may be that of before the outage: a stop is sent anyway. To a printer
        // that turns out idle it does nothing; refusing it could leave a print running.
        log.info('Stop sent before a report of this connection named the print state', { last_known: state });
      } else if (!ACTIVE_STATES.has(state)) {
        throw conflict((m) => m.control.nothingToStop);
      }
      const cmd = buildPrintControlCommand(nextSequenceId(), 'stop');
      return sendAndConfirm(
        cmd,
        commandTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutStop),
        // After a stop the P2S reports FAILED (spike B); a print that ended on its own meanwhile is over as well.
        (status, confirmedAt) =>
          status.state === 'failed' || status.state === 'idle' || status.state === 'finished'
            ? { state: status.state, confirmed_at: confirmedAt }
            : null,
      );
    },

    async setSpeed(level) {
      const current = requirePrintState('speed');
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

    async detectPlate() {
      const current = requireReportsOf(DETECT_PLATE_PARTS, 'detect_plate');
      if (busy()) throw conflict((m) => m.control.commandInProgress);
      const state = current.status?.state ?? 'unknown';
      if (ACTIVE_STATES.has(state)) throw conflict((m) => m.control.printerBusyForDetect);
      if (current.status?.filament_changing) throw conflict((m) => m.control.filamentChanging);
      if (plate().state !== 'clear') throw conflict((m) => m.control.plateNotClearForDetect);

      detectingPlate = true;
      try {
        // The chamber camera needs the chamber light on to read the front-left plate marker.
        if (current.status?.chamber_light !== true) {
          try {
            const lightCmd = buildLightCommand(nextSequenceId(), true, 'chamber_light');
            await sendAndConfirm(
              lightCmd,
              commandTimeoutMs,
              () => gatewayTimeout((m) => m.control.timeoutLight),
              (status, confirmedAt) =>
                status.chamber_light === true ? { chamber_light: true, confirmed_at: confirmedAt } : null,
            );
          } catch {
            // Proceed anyway; the macro itself is authoritative.
          }
        }

        const initialPlateId = store.state().status?.detected_plate_id ?? null;
        const cmd = buildDetectPlateCommand(nextSequenceId());
        const toResult = (status: PrinterStatus, confirmedAt: string) => ({
          detected_plate_id: status.detected_plate_id,
          detected_plate_type: status.detected_plate_type,
          plate_type: status.detected_plate_type ?? plate().type,
          confirmed_at: confirmedAt,
        });
        return await sendAndConfirm(
          cmd,
          detectPlateTimeoutMs,
          () => gatewayTimeout((m) => m.control.timeoutDetectPlate),
          (status, confirmedAt) =>
            status.detected_plate_id !== initialPlateId ? toResult(status, confirmedAt) : null,
          {
            ms: detectPlateSettleMs,
            isReady: (status) =>
              status.toolhead_z_mm !== null && Math.abs(status.toolhead_z_mm - 50) <= 2 && !status.homing,
            value: toResult,
          },
        );
      } finally {
        detectingPlate = false;
      }
    },

    async startPrint(input, beforeSend) {
      // Everything the gate and the K-profile check read must be this connection's (`START_PARTS`).
      const first = requireReportsOf(START_PARTS, 'start');
      // Two starts at once (or a start during a plate scan or a slot write) would race against the printer state.
      if (busy()) throw conflict((m) => m.control.commandInProgress);
      const gate = (current: PrinterState) =>
        prepareStartWithMapping(input, nextSequenceId(), {
          reading: readingOf(current),
          plate: plate(),
          filamentChanging: current.status?.filament_changing === true,
          spoolIds: spoolIdsOfSlots(current.status?.slots),
        });
      // The gate first: a start its pre-flight refuses gets no K profile either.
      const prepared = gate(first);
      let cmd = prepared.command;
      const { warnings, todo, nozzle } = planReselection(prepared.mapping);
      if (todo.length > 0) {
        // Busy until the send, also between the selections: nothing else may reach the printer meanwhile.
        preparingStart = true;
        try {
          await runReselection(todo, nozzle, warnings);
          // As without selections, nothing may be in flight when `project_file` goes: a light command sent
          // meanwhile is waited for (each command has its own time limit), then the start is refused as busy.
          if (!(await waitForNothingInFlight(commandTimeoutMs))) {
            throw conflict((m) => m.control.commandInProgress);
          }
          // Time passed since the first look – selections, the printer's list, or a wait for another command: the
          // start goes out from a fresh look, by the same rules. A printer gone offline meanwhile ends the start
          // here, as it would have ended it before.
          cmd = gate(requireReportsOf(START_PARTS, 'start')).command;
        } finally {
          preparingStart = false;
        }
      }
      const taskId = input.taskId;
      const notes: StartNotes = { warnings };
      beforeSend(notes);
      return sendAndConfirm(
        cmd,
        startTimeoutMs,
        () => gatewayTimeout((m) => m.control.timeoutStart),
        // Only our own print confirms the start: the report must name the task_id we sent.
        (next, confirmedAt) =>
          (next.state === 'preparing' || next.state === 'printing') && next.job?.task_id === taskId
            ? { state: next.state, task_id: taskId, confirmed_at: confirmedAt }
            : null,
      );
    },

    async writeSlot({ amsId, trayId, setting }) {
      const address = { amsId, trayId };
      validateSlotAddress(address);
      const current = requireSlotValues();
      if (busy()) throw conflict((m) => m.control.commandInProgress);
      if (current.status?.filament_changing) throw conflict((m) => m.control.filamentChanging);
      requireWritableSlot(current.status?.slots ?? [], address);
      const cmd = buildAmsFilamentSettingCommand(nextSequenceId(), address, setting);

      writingSlot = true;
      try {
        const confirmedAt = await sendAndConfirm(
          cmd,
          slotWriteTimeoutMs,
          () => gatewayTimeout((m) => m.slots.timeoutWrite),
          (status, at) => (slotShowsSetting(findSlot(status.slots, address), setting) ? at : null),
        );
        log.info('Wrote a slot', { ams_id: amsId, tray_id: trayId, tray_type: setting.tray_type });
        const selected = await selectKProfile(address, setting.tray_info_idx);
        return { confirmed_at: confirmedAt, ...selected };
      } finally {
        writingSlot = false;
      }
    },

    async checkSlotFeed(address) {
      validateAmsSlotAddress(address);
      const current = requireSlotValues();
      if (busy()) throw conflict((m) => m.control.commandInProgress);
      // requireReachable guarantees a status.
      requireFeederSlot(feederPrinter(current.status as PrinterStatus), address, 'check');
      const cmd = buildAmsSelectSlotCommand(nextSequenceId(), address);

      amsSlotBusy = true;
      try {
        let movedAt: string | null = null;
        const finishedAt = await sendAndConfirm(
          cmd,
          slotCheckTimeoutMs,
          () => gatewayTimeout((m) => m.slots.timeoutCheck),
          (status, at) => {
            const slot = findSlot(status.slots, address);
            if (!slot) return null;
            if (movedAt === null) {
              if (slot.hall_out === true || slot.state === TRAY_MOVING) movedAt = at;
              return null;
            }
            return slot.state === TRAY_READY && slot.hall_out !== true ? at : null;
          },
        );
        log.info('Checked the feed of a slot', { ams_id: address.amsId, tray_id: address.trayId });
        return { moved_at: movedAt ?? finishedAt, finished_at: finishedAt };
      } finally {
        amsSlotBusy = false;
      }
    },

    async rereadSlot(address) {
      validateAmsSlotAddress(address);
      const current = requireSlotValues();
      if (busy()) throw conflict((m) => m.control.commandInProgress);
      requireFeederSlot(feederPrinter(current.status as PrinterStatus), address, 'reread');
      const cmd = buildAmsGetRfidCommand(nextSequenceId(), address);

      amsSlotBusy = true;
      try {
        const startedAt = await sendAndConfirm(
          cmd,
          slotReadStartTimeoutMs,
          () => gatewayTimeout((m) => m.slots.timeoutReadStart),
          (status, at) => {
            const slot = findSlot(status.slots, address);
            return slot && slotIsReading(slot) ? at : null;
          },
        );
        // Read: ready with its tag fields reported. A Bambu spool is ready about 18 s before its fill level: the
        // AMS rotates it (state 27, `remain` -1) and only then reports `remain` (recording `slot-insert`), so the
        // re-read waits for that too; if the fill level never comes, the slot as last read when the time is up.
        let lastRead: { at: string; slot: SlotDetail; emptied: false } | null = null;
        const done = await awaitReport(
          cmd.command,
          slotReadTimeoutMs,
          () => gatewayTimeout((m) => m.slots.timeoutRead),
          (status, at) => {
            const slot = findSlot(status.slots, address);
            if (!slot) return null;
            if (slot.present === false) return { at, slot, emptied: true };
            if (slot.state !== TRAY_READY || slot.reading === true || slot.bambu === null) return null;
            lastRead = { at, slot, emptied: false };
            return slot.bambu === false || (slot.remain !== null && slot.remain >= 0) ? lastRead : null;
          },
        ).catch((error: unknown) => {
          if (lastRead !== null) return lastRead;
          throw error;
        });
        if (done.emptied) throw conflict((m) => m.slots.emptiedDuringRead);
        log.info('Read a slot again', {
          ams_id: address.amsId,
          tray_id: address.trayId,
          bambu: done.slot.bambu,
        });
        return { started_at: startedAt, finished_at: done.at, slot: done.slot };
      } finally {
        amsSlotBusy = false;
      }
    },

    ...extended.control,

    busy,
    startAwaitsReports: () => reportPartsMissing(store.state(), START_PARTS).length > 0,
    awaitsPrintState: () => {
      const current = store.state();
      return current.connection.reachable && !reportPartSeen(current, 'gcode_state');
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
    ignore: () => refuse('ignore'),
    stop: () => refuse('stop'),
    setSpeed: () => refuse('speed'),
    setLight: () => refuse('light'),
    detectPlate: () => refuse('detect_plate'),
    startPrint: () => refuse('start'),
    writeSlot: () => refuse('write_slot'),
    checkSlotFeed: () => refuse('check_slot_feed'),
    rereadSlot: () => refuse('reread_slot'),
    ...readOnlyExtendedControl(refuse),
    busy: () => false,
    startAwaitsReports: () => false,
    awaitsPrintState: () => false,
  };
}
