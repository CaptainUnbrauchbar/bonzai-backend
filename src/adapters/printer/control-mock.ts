// Controllable mock wrapper around `PrinterStateSource` for `MOCK_HARDWARE=true` (`MOCK_PRINTER=simulation`).
// Enforces the same rules as the real `PrinterControlService` – reachability, valid state transitions, and for the
// start the same gate (`prepareStart`: the pre-flight of phase `start` and the released mapping) – and reflects
// confirmed changes in the simulated snapshot so the app and touch panel can exercise control actions without
// hardware. The simulation has no reports, so there is no report age to check, and no filament change.
//
// A print it starts runs a short timeline of its own (preparing, printing, finished) under the `task_id` it was
// sent with, as the P2S does: `printRefOf` names it to the queue's watcher by that `task_id`, so that the queue
// runner's job walks STARTING → PRINTING → COMPLETED with mock hardware.
//
// Slots (AP-33): the mock derives slot details from the simulated reading – AMS slot 0 holds the original Bambu spool
// the fake app knows by its spool ID, slot 2 one it does not know – and a slot it writes keeps the written values
// and the chosen K profile (from a small fixed list of profiles) in every reading afterwards.

import { conflict, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type { ExternalSpool, PrinterReading, PrinterStateName, SpeedLevel } from '../../shared/printer.ts';
import type { KProfileResult } from '../../shared/slots.ts';
import {
  buildAmsFilamentSettingCommand,
  validateSlotAddress,
  type SlotSetting,
} from '../../services/printer/commands.ts';
import {
  prepareStart,
  requireWritableSlot,
  type PlateView,
  type PrinterControlService,
} from '../../services/printer/control.ts';
import { chooseKProfile, DEFAULT_CALI_IDX, type KProfile } from '../../services/printer/kprofile.ts';
import {
  EXTERNAL_AMS_ID,
  EXTERNAL_TRAY_ID,
  TRAY_READY,
  type SlotDetail,
} from '../../services/printer/model.ts';
import type { SlotObservation } from '../../services/slots/source.ts';
import type { PrinterStateSource } from '../../services/printer/source.ts';
import { simulatedPrintRef } from '../../services/queue/wiring.ts';

const ACTIVE_STATES = new Set<PrinterStateName>(['preparing', 'printing', 'paused']);

/** How long a print started by the mock prepares and prints. */
export const MOCK_PRINT_TIMELINE = { prepareMs: 5_000, printMs: 60_000 } as const;

/**
 * Spool IDs of the simulated Bambu spools, by `<ams_id>/<tray_id>`: slot 0 is the fake app's PLA Basic White, slot
 * 2 a spool the fake app does not know.
 */
export const MOCK_TRAY_UUIDS: Readonly<Record<string, string>> = {
  '0/0': '0123456789ABCDEF0123456789ABCDEF',
  '0/2': 'F0E1D2C3B4A5968778695A4B3C2D1E0F',
};

/** The K profiles the mock printer keeps: the one recorded in spike B and one for the fake app's PETG Black. */
export const MOCK_K_PROFILES: readonly KProfile[] = [
  {
    cali_idx: 0,
    filament_id: 'GFG00',
    name: 'Bambu PETG Basic',
    k_value: '0.029000',
    nozzle_diameter: 0.4,
    extruder_id: 0,
  },
  {
    cali_idx: 1,
    filament_id: 'GFG99',
    name: 'Generic PETG',
    k_value: '0.040000',
    nozzle_diameter: 0.4,
    extruder_id: 0,
  },
];

/** What the mock wrote into a slot. */
type SlotOverride = { setting: SlotSetting; caliIdx: number };

const slotKey = (amsId: number, trayId: number) => `${amsId}/${trayId}`;

/** A filament position of the reading as slot details, with what the mock wrote into it. */
function slotOf(
  position: ExternalSpool,
  address: { ams_id: number; tray_id: number },
  override: SlotOverride | undefined,
): SlotDetail {
  const external = address.ams_id === EXTERNAL_AMS_ID;
  const color = position.color_hex?.slice(1) ?? null;
  const uuid = position.bambu_spool
    ? (MOCK_TRAY_UUIDS[slotKey(address.ams_id, address.tray_id)] ?? null)
    : null;
  return {
    ...address,
    state: external ? null : position.present === true ? TRAY_READY : position.present === false ? 10 : null,
    present: external ? (position.in_use ? true : null) : position.present,
    tray_type: override?.setting.tray_type ?? position.material,
    tray_info_idx: override?.setting.tray_info_idx ?? position.filament_id ?? null,
    tray_color: override?.setting.tray_color ?? (color && color.length === 6 ? `${color}FF` : color),
    nozzle_temp_min: override?.setting.nozzle_temp_min ?? null,
    nozzle_temp_max: override?.setting.nozzle_temp_max ?? null,
    tray_uuid: uuid,
    tag_uid: null,
    cali_idx: override?.caliIdx ?? (position.material === null ? null : DEFAULT_CALI_IDX),
    remain: position.remain_percent,
    bambu: position.bambu_spool,
    in_use: position.in_use,
  };
}

/** Every slot of a reading as slot details: the AMS trays by unit and slot, then the external holder. */
export function slotsOfReading(
  reading: PrinterReading,
  overrides: ReadonlyMap<string, SlotOverride> = new Map(),
): SlotDetail[] {
  const slots: SlotDetail[] = [];
  for (const unit of reading.ams) {
    for (const tray of unit.trays) {
      slots.push(
        slotOf(tray, { ams_id: unit.id, tray_id: tray.slot }, overrides.get(slotKey(unit.id, tray.slot))),
      );
    }
  }
  if (reading.external_spool) {
    slots.push(
      slotOf(
        reading.external_spool,
        { ams_id: EXTERNAL_AMS_ID, tray_id: EXTERNAL_TRAY_ID },
        overrides.get(slotKey(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID)),
      ),
    );
  }
  return slots;
}

/** A position of the reading with what the mock wrote into it. */
function withOverride<T extends ExternalSpool>(position: T, override: SlotOverride | undefined): T {
  if (!override) return position;
  return {
    ...position,
    material: override.setting.tray_type,
    name: override.setting.tray_type,
    color_hex: `#${override.setting.tray_color}`,
    filament_id: override.setting.tray_info_idx,
  };
}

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
  /** The slot details of the reading now, for the slot assignment; `null` while nothing is known. */
  slots: () => SlotObservation | null;
} {
  /** For the simulation's own print, which the mock does not run: what a command made of it. */
  let stateOverride: PrinterStateName | null = null;
  let speedOverride: SpeedLevel | null = null;
  let lightOverride: boolean | null = null;
  let detectedPlateOverride: { id: string; type: PlateView['type'] } | null = null;
  let print: MockPrint | null = null;
  const slotOverrides = new Map<string, SlotOverride>();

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
      const raw = source.current();
      const reading: PrinterReading =
        slotOverrides.size === 0
          ? raw
          : {
              ...raw,
              ams: raw.ams.map((unit) => ({
                ...unit,
                trays: unit.trays.map((tray) =>
                  withOverride(tray, slotOverrides.get(slotKey(unit.id, tray.slot))),
                ),
              })),
              external_spool: raw.external_spool
                ? withOverride(
                    raw.external_spool,
                    slotOverrides.get(slotKey(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID)),
                  )
                : null,
            };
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

    async writeSlot({ amsId, trayId, setting }) {
      const address = { amsId, trayId };
      validateSlotAddress(address);
      const reading = requireReachable();
      // The real service also refuses while another command waits and during a filament change. Neither exists
      // here: the mock confirms every command at once, so none is ever waiting, and the simulation has no filament
      // change (as for the start, `filamentChanging: false`). Every other refusal is the real one's.
      const slot = requireWritableSlot(slotsOfReading(reading, slotOverrides), address);
      // The same checks of the values as for the real printer.
      buildAmsFilamentSettingCommand('mock', address, setting);
      const written = {
        ...setting,
        tray_type: setting.tray_type.trim(),
        tray_color: setting.tray_color.toUpperCase(),
      };
      const choice = chooseKProfile(MOCK_K_PROFILES, written.tray_info_idx, reading.nozzle_diameter ?? null);
      const matched = choice.reason === 'matched';
      const unchanged = slot.cali_idx === choice.cali_idx;
      slotOverrides.set(slotKey(amsId, trayId), { setting: written, caliIdx: choice.cali_idx });
      const kProfile: KProfileResult = {
        status: matched ? (unchanged ? 'unchanged' : 'set') : 'default',
        cali_idx: choice.cali_idx,
        name: choice.name,
        reason: choice.reason,
      };
      log.info('Simulated printer confirmed command', {
        command: 'ams_filament_setting',
        ams_id: amsId,
        tray_id: trayId,
        cali_idx: choice.cali_idx,
      });
      return { confirmed_at: now(), k_profile: kProfile };
    },

    // Every simulated command is confirmed at once: nothing is ever under way.
    busy: () => false,
  };

  const slots = (): SlotObservation | null => {
    const reading = wrappedSource.current();
    if (reading.connection.last_report_at === null) return null;
    return { slots: slotsOfReading(reading, slotOverrides), fresh: reading.connection.reachable };
  };

  return { source: wrappedSource, control, printRefOf, slots };
}
