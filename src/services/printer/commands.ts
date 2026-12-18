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

import { randomInt } from 'node:crypto';
import { validationError } from '../../lib/errors.ts';
import type { TriState } from '../../shared/control.ts';
import type { PlateType } from '../../shared/plate.ts';
import { PrintAmsMappingSchema, type PrintAmsMapping } from '../../shared/preflight.ts';
import type { SpeedLevel } from '../../shared/printer.ts';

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
