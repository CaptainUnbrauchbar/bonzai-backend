// Pure MQTT command payload builders for the Bambu Lab P2S (AP-24; scope section 4 items 2 & 4).
//
// Ported from the P2S-verified spike builders (never importing from `spikes/`). No I/O, no clock.
// Protocol facts confirmed on firmware 01.03.00.00 (spike B, 2026-12-16/17):
//   - Commands are published as compact JSON without whitespace (`JSON.stringify`).
//   - `project_file`: `url: "ftp:///<name>"`, `param: "Metadata/plate_N.gcode"`, `md5` from
//     `Metadata/plate_N.gcode.md5`, `ams_mapping` + `ams_mapping2` exactly as the pre-flight built them
//     (`print_mapping`, docs/ARCHITECTURE.md "AMS filament mapping rule"); the builder never maps by itself.
//   - External spool: `use_ams: false`, `ams_mapping: [-1]`, `ams_mapping2: [{ ams_id: 255, slot_id: 0 }]`.
//   - `pause`, `resume`, `ignore`, `stop`: `{ print: { sequence_id, command, param: "" } }`. `ignore` skips a
//     build-plate warning pause (0500-8051 mismatch / 0500-8062 unread marker; confirmed on P2S, 2026-12-18).
//   - `gcode_line` for plate detection: fixed P2S firmware macro (`G28 A`, `G1 Z50 F1800`, `M972 S19 P1 T50000`,
//     captured 2026-12-18); never accepts arbitrary caller G-code.
//   - `print_speed`: `{ print: { sequence_id, command: "print_speed", param: "1"|"2"|"3"|"4" } }` (OpenBambuAPI;
//     to confirm on the real P2S).
//   - `ledctrl`: `{ system: { sequence_id, command: "ledctrl", led_node, led_mode, ... } }` (confirmed for
//     `chamber_light` on/off).
//   - `ams_filament_setting` (AP-33): exactly seven fields besides `sequence_id` and `command` – `ams_id`,
//     `tray_id` (numbers), `tray_info_idx`, `tray_color` (`RRGGBBAA`), `nozzle_temp_min`, `nozzle_temp_max`
//     (numbers), `tray_type` – no `slot_id`, no `setting_id`; answered with success and shown by the next report
//     (spike B, `send-ams-filament-setting`). The external holder (the bridge's address 255/254) is written as
//     `ams_id` 255, `tray_id` 0, `slot_id` 0: Bambu Studio did so in the recording `print-external` (00:07:02, the
//     printer's echo), answered with success, and `vir_slot` changed. Not sent by the bridge yet.
//   - `extrusion_cali_get`: `filament_id: ""` (every profile) and `nozzle_diameter` as a string (`"0.4"`); the
//     answer lists the K profiles in `filaments` (spike B, `send-cali-get`).
//   - `extrusion_cali_sel`: as Bambu Studio sends it (`tray_id` global, `ams_id`, `slot_id`, `cali_idx`,
//     `filament_id`, `nozzle_diameter` as a string). For the external holder (`tray_id` 254, `ams_id` 255,
//     `slot_id` 0, `cali_idx` -1) seen from Bambu Studio in the recording `print-external` (00:07:02, the echo,
//     success). NOT SENT BY THE BRIDGE YET: an AMS slot and a profile other than -1 are to confirm in a hardware
//     test, together with whether the report then shows the slot's new `cali_idx`.
//   - `ams_select_slot` (feed check) and `ams_get_rfid` (tag re-read): `{ print: { sequence_id, command, ams_id,
//     slot_id } }`, confirmed on the P2S with an AMS 2 Pro on 2026-12-18 (`../docs/HARDWARE.md`); also seen sent by
//     the printer's own screen in the recording `slot-insert` (the echoes at 23:38:04 and 23:43:18). Only for an AMS
//     slot: the external holder has no feeder and no tag reader. An AMS HT (`ams_id` 128–135, `slot_id` 0) passes
//     the address check but is not tried (no AMS HT here).
//
// Extended control (AP-42). NONE OF IT IS TRIED AT THE PRINTER YET: docs/PRINTER_TESTS.md lists what the owner's
// session has to confirm. Sources – documented fields are facts we use; no code of an AGPL/GPL project is copied, and
// of ha-bambulab only commands and fields (THIRD_PARTY_NOTICES.md says which, at which commit):
//   - `gcode_line`: `{ print: { sequence_id, command: "gcode_line", param } }` (OpenBambuAPI `mqtt.md`, GFDL-1.3,
//     which also says that one param may hold several lines). The bridge sends exactly one line and ends it with
//     "\n", as every line the P2S itself sent in the recordings ends; the plate scan went out from the bridge this
//     way with success (2026-12-18). The admin's free line holds only a command of `GCODE_ALLOWLIST`, with bounded
//     values: nothing that moves, homes, heats or sets a factor the next print inherits, refused by default; it is
//     sent in its checked form.
//   - Temperatures: `M104 S<t>` (nozzle) and `M140 S<t>` (bed) in one `gcode_line` (ha-bambulab, MIT,
//     `pybambu/utils.py` `set_temperature_to_gcode`). The P2S's limits: hot end 300 °C, heatbed 110 °C.
//   - The part cooling fan: `M106 P1 S<0–255>`, the percentage in the screen's steps of 10 as `ceil(255 × p / 100)`
//     (ha-bambulab, MIT, `fan_percentage_to_gcode`). No other fan: the P2S reports no auxiliary fan (`aux_part_fan`
//     false), and no recording shows which index drives its chamber fan (the parts entry id 32 of
//     `device.airduct`; `big_fan1_speed` and `big_fan2_speed` report it twice).
//   - Air duct: `{ print: { sequence_id, command: "set_airduct", modeId, submode: -1 } }`, mode ids 0 and 1 named
//     cooling and heating by ha-bambulab (MIT, `AIRDUCT_SET_MODE_TEMPLATE`, `AIRDUCT_MODES`). The names are not
//     confirmed on the P2S: its reports list the ids 0 and 1 in `device.airduct.modeList`, and every recording shows
//     `modeCur` 1.
//   - `ams_change_filament`: `target`, `curr_temp`, `tar_temp` (OpenBambuAPI) and `ams_id`, `slot_id` (ha-bambulab,
//     MIT, `SWITCH_AMS_TEMPLATE`), with the values the P2S's own screen used in the recording `filament-change` (its
//     echoes at 23:26:29 and 23:28:53): unload `ams_id` of the loaded slot, `slot_id` 255, `target` 255; load
//     `ams_id`, `slot_id`, `target` = the global tray (unit × 4 + slot) and `tar_temp` = the middle of the slot's
//     nozzle range (245 for 230–260; 250 for 230–270 in `print-external`). The screen's load was answered `fail` and
//     went on: a FAIL answer to it proves nothing (control service).
//   - No axis moves and no homing: the P2S announces both as commands of their own in its capability field (`fun`,
//     bits 32 and 38), which no recording shows yet (to-do `extended-control-moves-after-recording`).

import { randomInt } from 'node:crypto';
import { validationError } from '../../lib/errors.ts';
import {
  BED_MAX_C,
  FAN_STEP_PERCENT,
  GCODE_LINE_MAX,
  NOZZLE_MAX_C,
  type AirductMode,
  type Fan,
  type Heater,
  type TriState,
} from '../../shared/control.ts';
import type { PlateType } from '../../shared/plate.ts';
import { PrintAmsMappingSchema, type PrintAmsMapping } from '../../shared/preflight.ts';
import type { SpeedLevel } from '../../shared/printer.ts';
import { TRAY_INFO_IDX_PATTERN } from '../../shared/spools.ts';

export type PrinterCommand = {
  namespace: 'print' | 'system';
  command: string;
  sequenceId: string;
  payload: Record<string, Record<string, unknown>>;
};

export const SPEED_LEVEL_PARAM: Record<SpeedLevel, '1' | '2' | '3' | '4'> = {
  silent: '1',
  standard: '2',
  sport: '3',
  ludicrous: '4',
};

const TRI_VALUE: Record<TriState, 0 | 1 | 2> = {
  off: 0,
  on: 1,
  auto: 2,
};

const VALID_ROOT_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/;
const MD5_HEX_RE = /^[0-9a-fA-F]{32}$/;

/** Serialises a command payload as compact JSON without whitespace (scope section 4 item 2). */
export function encodePrinterCommand(payload: Record<string, unknown>): string {
  return JSON.stringify(payload);
}

export function buildPrintControlCommand(
  sequenceId: string,
  action: 'pause' | 'resume' | 'ignore' | 'stop',
): PrinterCommand {
  return {
    namespace: 'print',
    command: action,
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: action,
        param: '',
      },
    },
  };
}

/** Exact P2S build-plate detection macro captured from the printer's camera subsystem (2026-12-18). */
export const DETECT_PLATE_GCODE = 'G28 A\nG90\nM83\nG1 Z50 F1800\nM400 P400\nM972 S19 P1 T50000\n';

/**
 * Builds the fixed `gcode_line` command that homes the printer, moves the bed into the camera's field of view
 * (`Z = 50 mm`) and triggers `M972` plate marker detection. Must only be sent when the plate is confirmed `clear`.
 */
export function buildDetectPlateCommand(sequenceId: string): PrinterCommand {
  return {
    namespace: 'print',
    command: 'gcode_line',
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: 'gcode_line',
        param: DETECT_PLATE_GCODE,
      },
    },
  };
}

export function buildPrintSpeedCommand(sequenceId: string, level: SpeedLevel): PrinterCommand {
  return {
    namespace: 'print',
    command: 'print_speed',
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: 'print_speed',
        param: SPEED_LEVEL_PARAM[level],
      },
    },
  };
}

export function buildLightCommand(
  sequenceId: string,
  on: boolean,
  node: 'chamber_light' | 'work_light' = 'chamber_light',
): PrinterCommand {
  return {
    namespace: 'system',
    command: 'ledctrl',
    sequenceId,
    payload: {
      system: {
        sequence_id: sequenceId,
        command: 'ledctrl',
        led_node: node,
        led_mode: on ? 'on' : 'off',
        led_on_time: 500,
        led_off_time: 500,
        loop_times: 0,
        interval_time: 0,
      },
    },
  };
}

/** What `project_file` sends. The mapping and the plate type come from a passed pre-flight of phase `start`. */
export type ProjectFileParams = {
  /** Plain file name in the root of the printer's USB stick (no slashes). */
  fileName: string;
  /** 1-based plate number inside the `.gcode.3mf`. */
  plate: number;
  /** 32-character hex MD5 from `Metadata/plate_N.gcode.md5`. */
  md5: string;
  /**
   * The print's id, echoed by the printer in every report of the print (spike B) and the queue's `printRef`. A
   * decimal number of 1 to 9 digits, as in spike B: the firmware may read it as a number.
   */
  taskId: string;
  /** Display name for `subtask_name` (defaults to the file name without `.gcode.3mf`). */
  subtaskName?: string;
  /** `bed_type`: the plate on the bed, which the pre-flight compared with the file's. */
  bedType: PlateType;
  /** `use_ams`, `ams_mapping`, `ams_mapping2` as the pre-flight produced them. */
  mapping: PrintAmsMapping;
  bedLeveling?: TriState;
  flowCali?: TriState;
  timelapse?: boolean;
  layerInspect?: boolean;
  vibrationCali?: boolean;
};

const TASK_ID_RE = /^[1-9][0-9]{0,8}$/;

/**
 * A fresh `task_id` for a start: 9 random digits. Not the job's id: after a new database the printer may still
 * report a finished print under a small id, and the queue would take it for the new job's print.
 */
export function newTaskId(): string {
  return String(randomInt(100_000_000, 1_000_000_000));
}

function validateProjectFile(input: ProjectFileParams): { fileName: string; subtaskName: string } {
  if (!Number.isInteger(input.plate) || input.plate < 1) {
    throw validationError((m) => m.control.invalidPlate);
  }
  const fileName = input.fileName.trim();
  if (
    fileName === '' ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('..') ||
    !VALID_ROOT_FILENAME.test(fileName)
  ) {
    throw validationError((m) => m.control.invalidFileName);
  }
  if (!MD5_HEX_RE.test(input.md5)) {
    throw validationError((m) => m.control.invalidMd5);
  }
  if (!TASK_ID_RE.test(input.taskId)) {
    throw validationError((m) => m.control.invalidTaskId);
  }
  const { mapping } = input;
  const parsed = PrintAmsMappingSchema.safeParse(mapping);
  if (
    !parsed.success ||
    mapping.ams_mapping.length !== mapping.ams_mapping2.length ||
    (mapping.use_ams && mapping.ams_mapping.every((tray) => tray === -1))
  ) {
    throw validationError((m) => m.control.invalidAmsMapping);
  }
  const subtaskName = (
    input.subtaskName?.trim() || fileName.replace(/\.gcode\.3mf$/i, '').replace(/\.3mf$/i, '')
  ).trim();
  return { fileName, subtaskName: subtaskName || fileName };
}

export function buildProjectFileCommand(sequenceId: string, input: ProjectFileParams): PrinterCommand {
  const { fileName, subtaskName } = validateProjectFile(input);
  const bedLeveling = input.bedLeveling ?? 'auto';
  const flowCali = input.flowCali ?? 'auto';
  const timelapse = input.timelapse ?? false;
  const layerInspect = input.layerInspect ?? true;
  const vibrationCali = input.vibrationCali ?? false;

  return {
    namespace: 'print',
    command: 'project_file',
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: 'project_file',
        param: `Metadata/plate_${input.plate}.gcode`,
        url: `ftp:///${fileName}`,
        file: fileName,
        md5: input.md5,
        subtask_name: subtaskName,
        project_id: '0',
        profile_id: '0',
        task_id: input.taskId,
        subtask_id: '0',
        bed_type: input.bedType,
        timelapse,
        bed_leveling: bedLeveling === 'on',
        auto_bed_leveling: TRI_VALUE[bedLeveling],
        flow_cali: flowCali === 'on',
        extrude_cali_flag: TRI_VALUE[flowCali],
        extrude_cali_manual_mode: 0,
        vibration_cali: vibrationCali,
        layer_inspect: layerInspect,
        nozzle_offset_cali: 2,
        cfg: '0',
        use_ams: input.mapping.use_ams,
        ams_mapping: [...input.mapping.ams_mapping],
        ams_mapping2: input.mapping.ams_mapping2.map((entry) => ({ ...entry })),
      },
    },
  };
}

/** A filament position: an AMS slot (`ams_id` 0–3, or 128–135 for an AMS HT with its one slot) or the external holder. */
export type SlotAddress = { amsId: number; trayId: number };

/** What `ams_filament_setting` writes into a slot: the five values besides the address. */
export type SlotSetting = {
  /** The material as the printer names it, e.g. `PLA`, `PETG`. */
  tray_type: string;
  /** The filament ID, e.g. `GFL99`. */
  tray_info_idx: string;
  /** `RRGGBBAA`. */
  tray_color: string;
  nozzle_temp_min: number;
  nozzle_temp_max: number;
};

const EXTERNAL_AMS = 255;
const EXTERNAL_TRAY = 254;
const TRAY_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9 +-]{0,19}$/;
const TRAY_COLOR_RE = /^[0-9A-Fa-f]{8}$/;

const isExternal = ({ amsId, trayId }: SlotAddress) => amsId === EXTERNAL_AMS && trayId === EXTERNAL_TRAY;

/** Refuses an address that is neither an AMS slot nor the external holder. */
export function validateSlotAddress(address: SlotAddress): void {
  const { amsId, trayId } = address;
  if (!Number.isInteger(amsId) || !Number.isInteger(trayId)) {
    throw validationError((m) => m.control.invalidSlot);
  }
  if (isExternal(address)) return;
  const ams = amsId >= 0 && amsId <= 3 && trayId >= 0 && trayId <= 3;
  const amsHt = amsId >= 128 && amsId <= 135 && trayId === 0;
  if (!ams && !amsHt) throw validationError((m) => m.control.invalidSlot);
}

/**
 * The global tray number of `extrusion_cali_sel` (and of `ams_mapping`): unit × 4 + slot for an AMS, 254 for the
 * external holder. An AMS HT is named by its own id (Bambu Studio's rule; not tried, no AMS HT here).
 */
export function globalTrayId(address: SlotAddress): number {
  if (isExternal(address)) return EXTERNAL_TRAY;
  return address.amsId >= 128 ? address.amsId : address.amsId * 4 + address.trayId;
}

/** A nozzle diameter as the K-profile commands carry it: `"0.4"`. */
export function formatNozzleDiameter(diameter: number): string {
  if (!Number.isFinite(diameter) || diameter <= 0 || diameter > 2) {
    throw validationError((m) => m.control.invalidNozzle);
  }
  return String(Math.round(diameter * 100) / 100);
}

function validTemperature(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 500;
}

function validateSetting(setting: SlotSetting): SlotSetting {
  const trayType = setting.tray_type.trim();
  if (!TRAY_TYPE_RE.test(trayType)) throw validationError((m) => m.control.invalidTrayType);
  if (!TRAY_INFO_IDX_PATTERN.test(setting.tray_info_idx)) {
    throw validationError((m) => m.control.invalidFilamentId);
  }
  if (!TRAY_COLOR_RE.test(setting.tray_color)) throw validationError((m) => m.control.invalidColor);
  const { nozzle_temp_min: min, nozzle_temp_max: max } = setting;
  if (!validTemperature(min) || !validTemperature(max) || min > max) {
    throw validationError((m) => m.control.invalidTemperatures);
  }
  return { ...setting, tray_type: trayType, tray_color: setting.tray_color.toUpperCase() };
}

/**
 * `ams_filament_setting`: writes material, filament ID, colour and nozzle temperatures into one slot. An AMS slot
 * gets the seven fields of spike B; the external holder is written as `ams_id` 255, `tray_id` 0, `slot_id` 0, as
 * Bambu Studio writes it (recording `print-external`).
 */
export function buildAmsFilamentSettingCommand(
  sequenceId: string,
  address: SlotAddress,
  setting: SlotSetting,
): PrinterCommand {
  validateSlotAddress(address);
  const valid = validateSetting(setting);
  const where = isExternal(address)
    ? { ams_id: EXTERNAL_AMS, tray_id: 0, slot_id: 0 }
    : { ams_id: address.amsId, tray_id: address.trayId };
  return {
    namespace: 'print',
    command: 'ams_filament_setting',
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: 'ams_filament_setting',
        ...where,
        tray_info_idx: valid.tray_info_idx,
        tray_color: valid.tray_color,
        nozzle_temp_min: valid.nozzle_temp_min,
        nozzle_temp_max: valid.nozzle_temp_max,
        tray_type: valid.tray_type,
      },
    },
  };
}

/** `extrusion_cali_get`: asks for every K profile the printer keeps for a nozzle diameter. */
export function buildExtrusionCaliGetCommand(sequenceId: string, nozzleDiameter: number): PrinterCommand {
  return {
    namespace: 'print',
    command: 'extrusion_cali_get',
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: 'extrusion_cali_get',
        filament_id: '',
        nozzle_diameter: formatNozzleDiameter(nozzleDiameter),
      },
    },
  };
}

export type CaliSelectParams = SlotAddress & {
  /** The K profile; -1 the printer default. */
  caliIdx: number;
  /** The slot's filament ID, as the profile names it. */
  filamentId: string;
  nozzleDiameter: number;
};

/**
 * `extrusion_cali_sel`: selects a K profile for one slot, as Bambu Studio sends it. For the external holder
 * (`tray_id` 254, `slot_id` 0) seen from Bambu Studio in the recording `print-external`; not sent by the bridge yet.
 */
export function buildExtrusionCaliSelCommand(sequenceId: string, params: CaliSelectParams): PrinterCommand {
  validateSlotAddress(params);
  if (!Number.isInteger(params.caliIdx) || params.caliIdx < -1) {
    throw validationError((m) => m.control.invalidCaliIdx);
  }
  if (!TRAY_INFO_IDX_PATTERN.test(params.filamentId)) {
    throw validationError((m) => m.control.invalidFilamentId);
  }
  return {
    namespace: 'print',
    command: 'extrusion_cali_sel',
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: 'extrusion_cali_sel',
        tray_id: globalTrayId(params),
        ams_id: params.amsId,
        slot_id: isExternal(params) ? 0 : params.trayId,
        cali_idx: params.caliIdx,
        filament_id: params.filamentId,
        nozzle_diameter: formatNozzleDiameter(params.nozzleDiameter),
      },
    },
  };
}

/** Refuses an address that is not an AMS slot (the external holder has no feeder and no tag reader). */
export function validateAmsSlotAddress(address: SlotAddress): void {
  validateSlotAddress(address);
  if (isExternal(address)) throw validationError((m) => m.control.notAnAmsSlot);
}

function amsSlotCommand(
  sequenceId: string,
  command: 'ams_select_slot' | 'ams_get_rfid',
  address: SlotAddress,
): PrinterCommand {
  validateAmsSlotAddress(address);
  return {
    namespace: 'print',
    command,
    sequenceId,
    payload: {
      print: { sequence_id: sequenceId, command, ams_id: address.amsId, slot_id: address.trayId },
    },
  };
}

/**
 * `ams_select_slot`: the feed check of a loaded AMS slot – the feeder moves the filament a little (about 3.6 s;
 * the slot's hall bit and `state` 27 for a moment). On an empty slot the printer answers success and nothing moves.
 */
export function buildAmsSelectSlotCommand(sequenceId: string, address: SlotAddress): PrinterCommand {
  return amsSlotCommand(sequenceId, 'ams_select_slot', address);
}

/**
 * `ams_get_rfid`: reads the slot's spool again, the same cycle as pushing it in (about 21 s for a third-party spool,
 * 37 s for a Bambu spool, whose fill level is estimated again). Only while no filament is loaded in the extruder.
 */
export function buildAmsGetRfidCommand(sequenceId: string, address: SlotAddress): PrinterCommand {
  return amsSlotCommand(sequenceId, 'ams_get_rfid', address);
}

// --- Extended control (AP-42); sources in the header ---

/** `gcode_line` with lines the bridge itself wrote (each ending in "\n"). */
function gcodeCommand(sequenceId: string, param: string): PrinterCommand {
  return {
    namespace: 'print',
    command: 'gcode_line',
    sequenceId,
    payload: { print: { sequence_id: sequenceId, command: 'gcode_line', param } },
  };
}

/** Printable ASCII only: no line break, no tab, no other control character, nothing outside ASCII. */
const GCODE_LINE_RE = /^[\x20-\x7e]+$/;

/**
 * Refuses anything but exactly one G-code line: 1 to `GCODE_LINE_MAX` printable ASCII characters, not only blanks.
 * The line itself is not changed.
 */
export function validateGcodeLine(line: string): void {
  if (
    typeof line !== 'string' ||
    line.length > GCODE_LINE_MAX ||
    !GCODE_LINE_RE.test(line) ||
    line.trim() === ''
  ) {
    throw validationError((m) => m.extended.invalidGcodeLine(GCODE_LINE_MAX));
  }
}

/** A parameter of an allowed command: a whole number in a range, or a letter without a value (an axis). */
export type GcodeParam = { min: number; max: number } | 'flag';

/**
 * The commands the admin's free line may hold – refused by default, allowed only what no route of its own gives and
 * what can neither move nor heat nor change a value the next print would inherit – with the parameters each takes
 * (each at most once). The reasons are in docs/ARCHITECTURE.md, "Extended control".
 */
export const GCODE_ALLOWLIST: Readonly<Record<string, Readonly<Record<string, GcodeParam>>>> = {
  // The part cooling fan (P1, ha-bambulab's index) at a speed of 0–255; the other indices are unproven on the P2S.
  M106: { P: { min: 1, max: 1 }, S: { min: 0, max: 255 } },
  // The part cooling fan off.
  M107: { P: { min: 1, max: 1 } },
  // Waits until moves have ended; does nothing itself.
  M400: {},
  // Motors on: they hold where they are.
  M17: { X: 'flag', Y: 'flag', Z: 'flag', E: 'flag' },
  // Motors off, e.g. to move the head by hand (no delay: it would stay set).
  M18: { X: 'flag', Y: 'flag', Z: 'flag', E: 'flag' },
  M84: { X: 'flag', Y: 'flag', Z: 'flag', E: 'flag' },
  // The progress (percent) and remaining minutes the screen shows.
  M73: { P: { min: 0, max: 100 }, R: { min: 0, max: 9999 } },
};

/** Heater codes: the temperature route sets them, with its plate rule and its time limit. */
const GCODE_HEATERS: ReadonlySet<string> = new Set(['M104', 'M109', 'M140', 'M190', 'M141', 'M191', 'M303']);

/** A parameter word: its letter and, if any, a whole number without sign, point or exponent. */
const GCODE_WORD_RE = /^([A-Z])(\d+)?$/;

/** The parameters of an allowed command as the refusal names them, e.g. `P1, S0–255` or `X, Y, Z, E`. */
function describeGcodeParams(params: Readonly<Record<string, GcodeParam>>): string {
  return Object.entries(params)
    .map(([letter, rule]) =>
      rule === 'flag'
        ? letter
        : rule.min === rule.max
          ? `${letter}${rule.min}`
          : `${letter}${rule.min}–${rule.max}`,
    )
    .join(', ');
}

/**
 * Checks a line against the allowlist and returns the form that is sent: the command and its parameters in
 * capitals, one blank between them, numbers without leading zeros, the comment after `;` dropped – exactly what was
 * checked. Refuses (400 naming the rule) every G-code (moves, homing, probing), every heater code (the temperature
 * route has a limit), anything else not listed – settings (`M500`–`M504`), files (`M23`, `M24`), firmware (`M997`),
 * Bambu's macros (`M1002`, `M620`–`M623`) among them – a parameter the command does not take or out of its range,
 * and a line that is only a comment (nothing to send).
 */
export function checkGcodeAllowlist(line: string): string {
  const code = (line.split(';')[0] ?? '').trim();
  if (code === '') throw validationError((m) => m.extended.gcodeOnlyComment);
  const [head = '', ...words] = code.toUpperCase().split(/\s+/);
  const command = /^([GMT])0*(\d+)$/.exec(head);
  const name = command ? `${command[1]}${command[2]}` : head.slice(0, 12);
  if (command?.[1] === 'G') throw validationError((m) => m.extended.gcodeMove(name));
  if (GCODE_HEATERS.has(name)) throw validationError((m) => m.extended.gcodeHeater(name));
  const params = command && Object.hasOwn(GCODE_ALLOWLIST, name) ? GCODE_ALLOWLIST[name] : undefined;
  if (params === undefined) {
    const allowed = Object.keys(GCODE_ALLOWLIST).join(', ');
    throw validationError((m) => m.extended.gcodeNotAllowed(name, allowed));
  }
  const refuse = () => validationError((m) => m.extended.gcodeParams(name, describeGcodeParams(params)));
  const seen = new Set<string>();
  const sent = [name];
  for (const word of words) {
    const [, letter = '', digits] = GCODE_WORD_RE.exec(word) ?? [];
    const rule = Object.hasOwn(params, letter) ? params[letter] : undefined;
    if (rule === undefined || seen.has(letter)) throw refuse();
    seen.add(letter);
    if (rule === 'flag') {
      if (digits !== undefined) throw refuse();
      sent.push(letter);
      continue;
    }
    const value = digits === undefined ? Number.NaN : Number(digits);
    if (!Number.isSafeInteger(value) || value < rule.min || value > rule.max) throw refuse();
    sent.push(`${letter}${value}`);
  }
  return sent.join(' ');
}

/** One free G-code line for the admin from the allowlist, sent in its checked form with the line end it expects. */
export function buildGcodeLineCommand(sequenceId: string, line: string): PrinterCommand {
  validateGcodeLine(line);
  return gcodeCommand(sequenceId, `${checkGcodeAllowlist(line)}\n`);
}

/** The highest target of a heater. */
export const HEATER_MAX_C: Record<Heater, number> = { nozzle: NOZZLE_MAX_C, bed: BED_MAX_C };

/** Refuses a target that is not a whole number from 0 (off) to the heater's limit. */
export function validateTemperatureTarget(heater: Heater, target: number): void {
  if (!Object.hasOwn(HEATER_MAX_C, heater)) throw validationError((m) => m.extended.invalidHeater);
  const max = HEATER_MAX_C[heater];
  if (!Number.isInteger(target) || target < 0 || target > max) {
    throw validationError((m) =>
      heater === 'nozzle' ? m.extended.invalidNozzleTarget(max) : m.extended.invalidBedTarget(max),
    );
  }
}

/** `M104 S<t>` for the nozzle, `M140 S<t>` for the bed; 0 switches the heater off. */
export function buildTemperatureCommand(sequenceId: string, heater: Heater, target: number): PrinterCommand {
  validateTemperatureTarget(heater, target);
  return gcodeCommand(sequenceId, `${heater === 'nozzle' ? 'M104' : 'M140'} S${target}\n`);
}

/** The `M106` fan index of each fan the bridge sets. */
export const FAN_INDEX: Record<Fan, 1> = { part: 1 };

/** A percentage as the `S` value of `M106`, 0–255. */
export function fanPwm(percent: number): number {
  return Math.ceil((255 * percent) / 100);
}

/** `M106 P<n> S<0–255>`: the fan's speed in the screen's steps of 10 %; 0 switches it off. */
export function buildFanCommand(sequenceId: string, fan: Fan, percent: number): PrinterCommand {
  if (!Object.hasOwn(FAN_INDEX, fan)) throw validationError((m) => m.extended.invalidFan);
  if (!Number.isInteger(percent) || percent < 0 || percent > 100 || percent % FAN_STEP_PERCENT !== 0) {
    throw validationError((m) => m.extended.invalidFanPercent(FAN_STEP_PERCENT));
  }
  return gcodeCommand(sequenceId, `M106 P${FAN_INDEX[fan]} S${fanPwm(percent)}\n`);
}

/** The `modeId` of each airduct mode, as the P2S lists them in `device.airduct.modeList`. */
export const AIRDUCT_MODE_ID: Record<AirductMode, 0 | 1> = { cooling: 0, heating: 1 };

/** `set_airduct`: switches the air duct of the P2S to mode 0 or 1 (names unconfirmed, see the header). */
export function buildAirductCommand(sequenceId: string, mode: AirductMode): PrinterCommand {
  if (!Object.hasOwn(AIRDUCT_MODE_ID, mode)) throw validationError((m) => m.extended.invalidAirductMode);
  const modeId = AIRDUCT_MODE_ID[mode];
  return {
    namespace: 'print',
    command: 'set_airduct',
    sequenceId,
    payload: { print: { sequence_id: sequenceId, command: 'set_airduct', modeId, submode: -1 } },
  };
}

/** A nozzle temperature for a filament change (`filamentChangeTemperature` in ./control-rules.ts chooses it). */
function validChangeTemperature(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= NOZZLE_MAX_C;
}

/** No filament is loaded and none is targeted: the `target` and `slot_id` of an unload. */
const UNLOAD_TARGET = 255;

/**
 * `ams_change_filament` loading an AMS slot into the empty extruder. `tarTemp` is the slot's change temperature
 * (`filamentChangeTemperature`); with nothing loaded `curr_temp` is the same.
 */
export function buildLoadFilamentCommand(
  sequenceId: string,
  address: SlotAddress,
  tarTemp: number,
): PrinterCommand {
  validateAmsSlotAddress(address);
  if (!validChangeTemperature(tarTemp)) throw validationError((m) => m.extended.slotWithoutTemperatures);
  return {
    namespace: 'print',
    command: 'ams_change_filament',
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: 'ams_change_filament',
        ams_id: address.amsId,
        slot_id: address.trayId,
        target: globalTrayId(address),
        curr_temp: tarTemp,
        tar_temp: tarTemp,
      },
    },
  };
}

/**
 * `ams_change_filament` unloading the AMS slot that is loaded (`from`) at its change temperature `currTemp`; the
 * extruder is empty afterwards (`target` 255).
 */
export function buildUnloadFilamentCommand(
  sequenceId: string,
  from: SlotAddress,
  currTemp: number,
): PrinterCommand {
  validateAmsSlotAddress(from);
  if (!validChangeTemperature(currTemp)) throw validationError((m) => m.extended.slotWithoutTemperatures);
  return {
    namespace: 'print',
    command: 'ams_change_filament',
    sequenceId,
    payload: {
      print: {
        sequence_id: sequenceId,
        command: 'ams_change_filament',
        ams_id: from.amsId,
        slot_id: UNLOAD_TARGET,
        target: UNLOAD_TARGET,
        curr_temp: currTemp,
        tar_temp: currTemp,
      },
    },
  };
}

/**
 * `pushall`: asks the printer for one full status report – `{ pushing: { sequence_id, command: "pushall",
 * version: 1, push_target: 1 } }`, as the connection sends it after every connect (src/adapters/printer/mqtt.ts).
 * Not a command with a confirmation: its answer is the report itself.
 */
export function buildPushAllPayload(sequenceId: string): Record<string, Record<string, unknown>> {
  return { pushing: { sequence_id: sequenceId, command: 'pushall', version: 1, push_target: 1 } };
}
