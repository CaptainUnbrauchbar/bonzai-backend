// The printer state over time: what the bridge knows after every message and every change of the connection. A
// pure reducer – no clock, no I/O; every event carries its own time – and a small store around it that serves as a
// `PrinterStateSource`. The MQTT adapter (real printer) and the replay of recordings feed the same store, so both
// give the same reading for the same messages.
//
// What the tracker adds to a single report:
//   - the merge: status reports merge into one state (partial ones included); answers to commands never do
//   - the connection: reachable since / unreachable since, and when the last report came. While unreachable the
//     last values stay and the state is `unknown`
//   - the start time of a print: the time of the first report of a print that the bridge saw begin. A print that
//     was already running when the bridge first heard from the printer has no known start (`null`)
//   - the firmware, from the answer to `get_version`, and whether it is the tested one (./firmware.ts)
//   - which slot values are the printer's of this connection: the merge keeps every value across an outage, so
//     after a (re)connect the slot details are those of before until the reports of the new connection have
//     carried them. A first report that is partial would otherwise pass an old slot list off as fresh – an empty
//     slot that was filled meanwhile, a spool that was swapped. The tracker notes which pieces of the report the
//     slot details are decoded from (`SLOT_PARTS` of ./model.ts) a report since the connect has carried whole;
//     `slotPartsMissing` names those the merged report still has only from before. Nobody acts on slot values
//     while one is missing: the slot source (../slots/source.ts) reports them as not fresh and the control refuses
//     its slot commands. The queue has the same rule for `gcode_state` (../queue/wiring.ts). The same is noted for
//     the other pieces a command decides on (`REPORT_PARTS`: the USB stick, the plate marker): `reportPartsMissing`
//     names those of a given list, for the start, the print controls and the plate scan (./control.ts)

import type { FirmwareModule, PrinterReading, PrinterSourceKind } from '../../shared/printer.ts';
import { firmwareCheck } from './firmware.ts';
import {
  decodeStatus,
  isSlotPart,
  namedAirductMode,
  namedStage,
  reportPartsCarried,
  reportPartsHeld,
  slotPartsHeld,
  type PrinterStatus,
  type ReportPart,
  type SlotPart,
} from './model.ts';
import {
  classifyMessage,
  parseCommandReply,
  type CommandReply,
  type JsonObject,
  mergeReport,
} from './report.ts';
import { emptyReading, type PrinterStateSource } from './source.ts';

export type PrinterEvent =
  /** The connection to the printer is up (MQTT: the broker accepted the login). */
  | { type: 'connected'; at: string }
  /** The connection is down or could not be made. */
  | { type: 'disconnected'; at: string }
  /** A message on the report topic, parsed as JSON. */
  | { type: 'message'; at: string; payload: unknown };

export type PrinterState = {
  connection: { reachable: boolean; since: string | null; last_report_at: string | null };
  /** The merged `print` object of all status reports so far. */
  report: JsonObject;
  /** `report` decoded; `null` until the first status report. */
  status: PrinterStatus | null;
  firmware: FirmwareModule[] | null;
  /** When the current (or last) print began, if the bridge saw it begin. */
  job_started_at: string | null;
  /**
   * The slot parts (`SLOT_PARTS`) a status report has carried whole since the connection was last made or lost:
   * what `report` holds of them is the printer's of this connection. Emptied at every connect and disconnect.
   */
  slot_parts: SlotPart[];
  /** Every report part (`REPORT_PARTS`, the slot parts included) carried whole since the last connect or disconnect. */
  report_parts: ReportPart[];
  /**
   * The time of the last status report after which no slot part was missing: what `status.slots` shows is the
   * printer's as of then. `null` before the first such report.
   */
  slots_as_of: string | null;
};

/** States in which a print is under way. */
const ACTIVE = new Set(['preparing', 'printing', 'paused']);

/** The state before anything happened: not reachable since `at` (the start of the bridge), nothing known. */
export function initialPrinterState(at: string | null): PrinterState {
  return {
    connection: { reachable: false, since: at, last_report_at: null },
    report: {},
    status: null,
    firmware: null,
    job_started_at: null,
    slot_parts: [],
    report_parts: [],
    slots_as_of: null,
  };
}

/** The start time of the print after a status report, from the status before and after it. */
function jobStart(before: PrinterStatus | null, after: PrinterStatus, startedAt: string | null, at: string) {
  if (!after.job) return null;
  const active = ACTIVE.has(after.state);
  const wasActive = before !== null && ACTIVE.has(before.state);
  const samePrint = before?.job?.key === after.job.key;
  if (wasActive && samePrint) return startedAt;
  if (active) return before === null ? null : at;
  // Finished or failed: the print that ended keeps its start; one the bridge never saw running has none.
  return samePrint ? startedAt : null;
}

function connectionChange(state: PrinterState, reachable: boolean, at: string): PrinterState {
  // Every connect is a new connection, also one that follows no disconnect: what was carried before proves nothing.
  const next =
    state.report_parts.length === 0 && state.slot_parts.length === 0
      ? state
      : { ...state, slot_parts: [], report_parts: [] };
  if (next.connection.reachable === reachable && next.connection.since !== null) return next;
  return { ...next, connection: { ...next.connection, reachable, since: at } };
}

/**
 * The slot parts the merged report holds that no status report of the current connection has carried whole: values
 * of before the connection was made, which may no longer be true. Empty: the slot details are the printer's of this
 * connection. A part the merged report does not hold at all is not missing – no slot value is decoded from it.
 *
 * In practice the answer to `pushall`, which the bridge asks for at every connect, carries all of them at once (so
 * does every status report of the P2S on firmware 01.03). Arrays replace on a merge, so a report that carries the
 * AMS units leaves no unit and no tray of before behind: a unit it does not name is gone from the slot list, not
 * kept. Should the printer stop sending a part the merged report still holds (a firmware that drops a field, while
 * the bridge runs), the part stays missing until the bridge restarts.
 */
export function slotPartsMissing(state: PrinterState): SlotPart[] {
  return slotPartsHeld(state.report).filter((part) => !state.slot_parts.includes(part));
}

/**
 * `slotPartsMissing` for the given report parts: those the merged report holds that no status report of the current
 * connection has carried whole.
 */
export function reportPartsMissing(state: PrinterState, parts: readonly ReportPart[]): ReportPart[] {
  return reportPartsHeld(state.report).filter(
    (part) => parts.includes(part) && !state.report_parts.includes(part),
  );
}

/** Whether a status report of the current connection has carried the part whole (held or not, before). */
export function reportPartSeen(state: PrinterState, part: ReportPart): boolean {
  return state.report_parts.includes(part);
}

export function reducePrinterState(state: PrinterState, event: PrinterEvent): PrinterState {
  switch (event.type) {
    case 'connected':
      return connectionChange(state, true, event.at);
    case 'disconnected':
      return connectionChange(state, false, event.at);
    case 'message': {
      const message = classifyMessage(event.payload);
      if (message.kind === 'version') {
        return message.modules.length > 0 ? { ...state, firmware: message.modules } : state;
      }
      if (message.kind !== 'status') return state;
      const report = mergeReport(state.report, message.report);
      const status = decodeStatus(report);
      const carried = reportPartsCarried(message.report, report).filter(
        (part) => !state.report_parts.includes(part),
      );
      const reportParts = carried.length === 0 ? state.report_parts : [...state.report_parts, ...carried];
      const carriedSlots = carried.filter(isSlotPart);
      const slotParts = carriedSlots.length === 0 ? state.slot_parts : [...state.slot_parts, ...carriedSlots];
      const current = slotPartsHeld(report).every((part) => slotParts.includes(part));
      return {
        ...state,
        connection: { ...state.connection, last_report_at: event.at },
        report,
        status,
        job_started_at: jobStart(state.status, status, state.job_started_at, event.at),
        slot_parts: slotParts,
        report_parts: reportParts,
        slots_as_of: current && state.connection.reachable ? event.at : state.slots_as_of,
      };
    }
  }
}

const AMS_MODULE = /^(?:ams|ams_f1|n3f|n3s)\/(\d+)$/;

/** The reading for the snapshot. Unverified values of the model stay out. */
export function readingOf(state: PrinterState): PrinterReading {
  const { connection, status, firmware } = state;
  const printerFirmware = firmware?.find((module) => module.name === 'ota')?.version ?? null;
  const amsFirmware = new Map<number, string>();
  for (const module of firmware ?? []) {
    const unit = AMS_MODULE.exec(module.name)?.[1];
    if (unit !== undefined) amsFirmware.set(Number(unit), module.version);
  }

  if (!status) {
    return {
      ...emptyReading(connection.since),
      connection: { ...connection },
      firmware: {
        printer: printerFirmware,
        modules: firmware ? structuredClone(firmware) : null,
        check: firmwareCheck(printerFirmware),
      },
    };
  }
  return {
    connection: { ...connection },
    state: connection.reachable ? status.state : 'unknown',
    job: status.job
      ? {
          name: status.job.name,
          plate: status.job.plate,
          progress_percent: status.job.progress_percent,
          layer_current: status.job.layer_current,
          layer_total: status.job.layer_total,
          remaining_minutes: status.job.remaining_minutes,
          started_at: state.job_started_at,
        }
      : null,
    temperatures: structuredClone(status.temperatures),
    ams: status.ams.map((unit) => ({
      ...structuredClone(unit),
      firmware: amsFirmware.get(unit.id) ?? unit.firmware,
    })),
    external_spool: structuredClone(status.external_spool),
    firmware: {
      printer: printerFirmware,
      modules: firmware ? structuredClone(firmware) : null,
      check: firmwareCheck(printerFirmware),
    },
    usb_stick: status.usb_stick,
    usb_stick_space: status.usb_stick_space ? { ...status.usb_stick_space } : null,
    door_open: status.door_open,
    speed_level: status.speed_level,
    chamber_light: status.chamber_light,
    nozzle_diameter: status.nozzle_diameter,
    print_error: status.print_error !== null && status.print_error > 0 ? status.print_error : null,
    hms: status.hms.map((entry) => ({ ...entry })),
    detected_plate_id: status.detected_plate_id,
    detected_plate_type: status.detected_plate_type,
    stage: namedStage(status.stage),
    fans: status.fans ? { ...status.fans } : null,
    airduct_mode: namedAirductMode(status.airduct_mode),
    update: { running: status.updating, module: status.update_module },
  };
}

export type PrinterStateUpdate = {
  event: PrinterEvent;
  /** True when `event` carried a status report that updated `state.status`. */
  isStatusReport: boolean;
  /** Parsed command reply if `event` was an answer to a command (never merged into `state.report`). */
  reply: CommandReply | null;
  state: PrinterState;
};

export type PrinterStateListener = (update: PrinterStateUpdate) => void;

export interface PrinterStateStore extends PrinterStateSource {
  /** Feeds one event into the state. */
  handle(event: PrinterEvent): void;
  /** The whole state, unverified values included: for tests and the log, not for the API. */
  state(): PrinterState;
  /** Subscribes to every processed event (status reports, command replies and connection changes). */
  subscribe(listener: PrinterStateListener): () => void;
}

export type PrinterStateStoreOptions = {
  kind: PrinterSourceKind;
  /** The start of the bridge: unreachable since then until the first connection. */
  startedAt: string | null;
};

export function createPrinterStateStore({ kind, startedAt }: PrinterStateStoreOptions): PrinterStateStore {
  let state = initialPrinterState(startedAt);
  const listeners = new Set<PrinterStateListener>();
  return {
    kind,
    current: () => readingOf(state),
    handle: (event) => {
      const isStatusReport = event.type === 'message' && classifyMessage(event.payload).kind === 'status';
      const reply = event.type === 'message' ? parseCommandReply(event.payload) : null;
      state = reducePrinterState(state, event);
      const update: PrinterStateUpdate = { event, isStatusReport, reply, state };
      for (const listener of [...listeners]) listener(update);
    },
    state: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
