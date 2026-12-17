// Pure MQTT command payload builders for the Bambu Lab P2S (AP-24; scope section 4 items 2 & 4).
//
// Ported from the P2S-verified spike builders (never importing from `spikes/`). No I/O, no clock.
// Protocol facts confirmed on firmware 01.03.00.00 (spike B, 2026-12-16/17):
//   - Commands are published as compact JSON without whitespace (`JSON.stringify`).
//   - `project_file`: `url: "ftp:///<name>"`, `param: "Metadata/plate_N.gcode"`, `md5` from
//     `Metadata/plate_N.gcode.md5`, `ams_mapping` (global tray indices `ams_id * 4 + slot`, `-1` unused) plus
//     `ams_mapping2` (`{ ams_id, slot_id }`, `{ 255, 255 }` unused).
//   - External spool: `use_ams: false`, `ams_mapping: [-1]`, `ams_mapping2: [{ ams_id: 255, slot_id: 0 }]`.
//   - `pause`, `resume`, `stop`: `{ print: { sequence_id, command, param: "" } }`.
//   - `print_speed`: `{ print: { sequence_id, command: "print_speed", param: "1"|"2"|"3"|"4" } }` (OpenBambuAPI;
//     to confirm on the real P2S).
//   - `ledctrl`: `{ system: { sequence_id, command: "ledctrl", led_node, led_mode, ... } }` (confirmed for
//     `chamber_light` on/off).

import { validationError } from '../../lib/errors.ts';
import type { SpeedLevel } from '../../shared/printer.ts';
import type { StartPrintInput, TriState } from '../../shared/control.ts';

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

/** Builds `ams_mapping2` entries (`{ ams_id, slot_id }`) matching each global tray index in `trays`. */
export function buildAmsMapping2(trays: readonly number[]): { ams_id: number; slot_id: number }[] {
  return trays.map((tray) =>
    tray === -1 ? { ams_id: 255, slot_id: 255 } : { ams_id: Math.floor(tray / 4), slot_id: tray % 4 },
  );
}

export function buildPrintControlCommand(
  sequenceId: string,
  action: 'pause' | 'resume' | 'stop',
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

function validateStartInput(input: StartPrintInput): {
  fileName: string;
  subtaskName: string;
  bedType: string;
} {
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
  if (input.taskId.trim() === '') {
    throw validationError((m) => m.control.invalidTaskId);
  }
  if (input.mapping.kind === 'ams') {
    const trays = input.mapping.trays;
    if (
      trays.length === 0 ||
      trays.some((t) => !Number.isInteger(t) || (t !== -1 && (t < 0 || t > 254))) ||
      trays.every((t) => t === -1)
    ) {
      throw validationError((m) => m.control.invalidAmsMapping);
    }
  }
  const bedType = (input.bedType ?? 'auto').trim();
  if (bedType === '') {
    throw validationError((m) => m.control.invalidBedType);
  }
  const subtaskName = (
    input.subtaskName?.trim() || fileName.replace(/\.gcode\.3mf$/i, '').replace(/\.3mf$/i, '')
  ).trim();
  return { fileName, subtaskName: subtaskName || fileName, bedType };
}

export function buildProjectFileCommand(sequenceId: string, input: StartPrintInput): PrinterCommand {
  const { fileName, subtaskName, bedType } = validateStartInput(input);
  const bedLeveling = input.bedLeveling ?? 'auto';
  const flowCali = input.flowCali ?? 'auto';
  const timelapse = input.timelapse ?? false;
  const layerInspect = input.layerInspect ?? true;
  const vibrationCali = input.vibrationCali ?? false;
  const amsMapping = input.mapping.kind === 'external' ? [-1] : [...input.mapping.trays];
  const amsMapping2 =
    input.mapping.kind === 'external' ? [{ ams_id: 255, slot_id: 0 }] : buildAmsMapping2(input.mapping.trays);
  const useAms = input.mapping.kind === 'ams';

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
        task_id: input.taskId.trim(),
        subtask_id: '0',
        bed_type: bedType,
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
        use_ams: useAms,
        ams_mapping: amsMapping,
        ams_mapping2: amsMapping2,
      },
    },
  };
}
