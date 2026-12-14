// Payload builders for the commands of send.ts. Pure functions, no I/O, tested in commands.test.ts.
//
// Sources (behaviour and field names only; code from MIT projects is marked where reused):
// - OpenBambuAPI mqtt.md (documentation, GFDL): https://github.com/Doridian/OpenBambuAPI/blob/main/mqtt.md
// - BambuLab-P2S-Automation (MIT), main.py / mqtt.py and its captured log extracted-print-mqtt-logs.txt:
//   https://github.com/sowmiksudo/BambuLab-P2S-Automation
// - ha-bambulab (MIT), pybambu/commands.py and models.py (select_default_k_value):
//   https://github.com/greghesp/ha-bambulab
// - spoolbuddy (MIT) backend/mqtt/client.py and bambu-mcp (MIT) spike/k_probe.py for extrusion_cali_get
// - bambu-mcp (MIT) docs/phase0-report.md: a project_file start that worked on a P2S, firmware 01.03.00.00
//
// Every field marked "to verify" is listed in spikes/README.md.

import { CliError } from '../lib/cli.ts';

export type Payload = Record<string, Record<string, unknown>>;

/** A command for send.ts: the payload plus whether it changes the machine (then it needs --yes). */
export interface Command {
  payload: Payload;
  /** Namespace and command name the printer echoes in its answer, e.g. "print" / "project_file". */
  ns: string;
  command: string;
  needsYes: boolean;
}

/**
 * sequence_id: a string in all reference projects (OpenBambuAPI shows both string and integer).
 * The printer echoes it, which lets send.ts find the answer.
 */
export function newSequenceId(now = Date.now()): string {
  return String(20000 + (now % 70000));
}

export function pushall(seq: string): Command {
  // OpenBambuAPI: version and push_target 1; BambuLab-P2S-Automation sends the same.
  return {
    payload: { pushing: { sequence_id: seq, command: 'pushall', version: 1, push_target: 1 } },
    ns: 'pushing',
    command: 'pushall',
    needsYes: false,
  };
}

export function getVersion(seq: string): Command {
  return {
    payload: { info: { sequence_id: seq, command: 'get_version' } },
    ns: 'info',
    command: 'get_version',
    needsYes: false,
  };
}

export function light(seq: string, mode: 'on' | 'off', node: 'chamber_light' | 'work_light'): Command {
  // Field set as in ha-bambulab CHAMBER_LIGHT_ON/OFF (MIT). The timing fields matter only for "flashing".
  // Note: BambuLab-P2S-Automation's mqtt.py sends led_mode "on" with loop_times 1 for "off" – we send "off".
  return {
    payload: {
      system: {
        sequence_id: seq,
        command: 'ledctrl',
        led_node: node,
        led_mode: mode,
        led_on_time: 500,
        led_off_time: 500,
        loop_times: 0,
        interval_time: 0,
      },
    },
    ns: 'system',
    command: 'ledctrl',
    needsYes: true,
  };
}

export function printControl(seq: string, action: 'pause' | 'resume' | 'stop'): Command {
  // OpenBambuAPI: param is always empty.
  return {
    payload: { print: { sequence_id: seq, command: action, param: '' } },
    ns: 'print',
    command: action,
    needsYes: true,
  };
}

/** Accepts RRGGBB or RRGGBBAA (with or without #) and returns RRGGBBAA in upper case. */
export function normaliseTrayColor(input: string): string {
  const hex = input.replace(/^#/, '').toUpperCase();
  if (/^[0-9A-F]{6}$/.test(hex)) return `${hex}FF`;
  if (/^[0-9A-F]{8}$/.test(hex)) return hex;
  throw new CliError(`--tray-color must be RRGGBB or RRGGBBAA, got "${input}"`);
}

export interface FilamentSetting {
  amsId: number;
  trayId: number;
  trayInfoIdx: string;
  trayColor: string;
  nozzleTempMin: number;
  nozzleTempMax: number;
  trayType: string;
  /** Adds slot_id (= tray_id), as bambu-printer-manager documents for newer firmware. To verify. */
  withSlotId?: boolean;
}

export function amsFilamentSetting(seq: string, s: FilamentSetting): Command {
  if (s.nozzleTempMin > s.nozzleTempMax)
    throw new CliError('--nozzle-temp-min must not exceed --nozzle-temp-max');
  if (s.nozzleTempMax > 350 || s.nozzleTempMin < 0) throw new CliError('nozzle temperatures must be 0..350');
  if (!/^[A-Za-z0-9+-]+$/.test(s.trayType)) throw new CliError(`--tray-type looks wrong: "${s.trayType}"`);
  // Exactly the seven fields of scope section 4 item 5 (OpenBambuAPI print.ams_filament_setting).
  // ha-bambulab and OpenSpoolMan also send "setting_id": "" – not sent here, to verify whether needed.
  const body: Record<string, unknown> = {
    sequence_id: seq,
    command: 'ams_filament_setting',
    ams_id: s.amsId,
    tray_id: s.trayId,
    tray_info_idx: s.trayInfoIdx,
    tray_color: normaliseTrayColor(s.trayColor),
    nozzle_temp_min: s.nozzleTempMin,
    nozzle_temp_max: s.nozzleTempMax,
    tray_type: s.trayType,
  };
  if (s.withSlotId) body.slot_id = s.trayId;
  return { payload: { print: body }, ns: 'print', command: 'ams_filament_setting', needsYes: true };
}

export function caliGet(seq: string, filamentId: string, nozzleDiameter: string): Command {
  // As in spoolbuddy (MIT) and bambu-mcp (MIT): an empty filament_id asks for every record.
  // Not in OpenBambuAPI. The answer carries a "filaments" list (cali_idx, filament_id, k_value, name, ...).
  return {
    payload: {
      print: {
        sequence_id: seq,
        command: 'extrusion_cali_get',
        filament_id: filamentId,
        nozzle_diameter: nozzleDiameter,
      },
    },
    ns: 'print',
    command: 'extrusion_cali_get',
    needsYes: false,
  };
}

export interface CaliSel {
  amsId: number;
  slotId: number;
  caliIdx: number;
  filamentId: string;
  nozzleDiameter: string;
}

const EXTERNAL_SPOOL_AMS_IDS = [254, 255];
const AMS_HT_FIRST_ID = 128;

export function caliSel(seq: string, c: CaliSel): Command {
  // Field set and tray_id rule taken from ha-bambulab (MIT) pybambu models.py select_default_k_value
  // and commands.py EXTRUSION_CALI_SEL_TEMPLATE:
  //   external spool: ams_id 255 (or 254), slot_id 0, tray_id = ams_id
  //   AMS HT (ids from 128): tray_id = ams_id
  //   normal AMS: tray_id = ams_id * 4 + slot_id
  // Not in OpenBambuAPI. Whether the P2S accepts it from a third-party client: to verify.
  let trayId: number;
  let slotId = c.slotId;
  if (EXTERNAL_SPOOL_AMS_IDS.includes(c.amsId)) {
    trayId = c.amsId;
    slotId = 0;
  } else if (c.amsId >= AMS_HT_FIRST_ID) {
    trayId = c.amsId;
  } else {
    if (c.slotId < 0 || c.slotId > 3) throw new CliError('--slot-id must be 0..3 for an AMS');
    trayId = c.amsId * 4 + c.slotId;
  }
  return {
    payload: {
      print: {
        sequence_id: seq,
        command: 'extrusion_cali_sel',
        tray_id: trayId,
        ams_id: c.amsId,
        slot_id: slotId,
        cali_idx: c.caliIdx,
        filament_id: c.filamentId,
        nozzle_diameter: c.nozzleDiameter,
      },
    },
    ns: 'print',
    command: 'extrusion_cali_sel',
    needsYes: true,
  };
}

/** "0,1,-1" -> [0, 1, -1]. Each value is the global tray index ams_id * 4 + slot, or -1 for "not used". */
export function parseAmsMapping(text: string): number[] {
  const parts = text.split(',').map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => !/^-?\d+$/.test(p))) {
    throw new CliError(`--ams-mapping must be comma-separated integers such as "0,1,-1", got "${text}"`);
  }
  const values = parts.map(Number);
  for (const v of values) {
    if (v !== -1 && (v < 0 || v > 254)) throw new CliError(`--ams-mapping value out of range: ${v}`);
  }
  if (values.every((v) => v === -1)) throw new CliError('--ams-mapping maps no filament at all');
  return values;
}

/** ams_mapping2 entries: {ams_id, slot_id} per filament. Unused filaments as {255, 255} (bambu-printer-manager docs). */
export function amsMapping2(mapping: number[]): { ams_id: number; slot_id: number }[] {
  return mapping.map((tray) =>
    tray === -1 ? { ams_id: 255, slot_id: 255 } : { ams_id: Math.floor(tray / 4), slot_id: tray % 4 },
  );
}

export type TriState = 'off' | 'on' | 'auto';

export interface ProjectFile {
  plate: number;
  fileName: string;
  /** null = external spool */
  amsMapping: number[] | null;
  bedLeveling: TriState;
  flowCali: TriState;
  timelapse: boolean;
  layerInspect: boolean;
  vibrationCali: boolean;
  bedType: string;
  md5: string;
  /** Overrides the default url "ftp:///<file name>". */
  url?: string;
  taskId: string;
}

const TRI_VALUE: Record<TriState, number> = { off: 0, on: 1, auto: 2 };

export function projectFile(seq: string, p: ProjectFile): Command {
  if (!Number.isInteger(p.plate) || p.plate < 1) throw new CliError('--plate must be 1 or higher');
  if (p.fileName.includes('/') || p.fileName.includes('\\')) {
    throw new CliError('the file name is the name in the root of the USB stick, without a path');
  }
  if (p.md5 !== '' && !/^[0-9a-fA-F]{32}$/.test(p.md5))
    throw new CliError(`--md5 must be 32 hex digits, got "${p.md5}"`);
  const external = p.amsMapping === null;
  const subtaskName = p.fileName.replace(/\.gcode\.3mf$/i, '').replace(/\.3mf$/i, '');
  return {
    payload: {
      print: {
        sequence_id: seq,
        command: 'project_file',
        // Plate N of the file (scope section 4 item 4).
        param: `Metadata/plate_${p.plate}.gcode`,
        // "ftp:///<name>" = file in the root of the USB stick: BambuLab-P2S-Automation main.py and the
        // P2S start in bambu-mcp's phase0-report. The log captured by BambuLab-P2S-Automation shows
        // "ftp://<name>" (two slashes) instead – use --url to try that form if the first fails. To verify.
        url: p.url ?? `ftp:///${p.fileName}`,
        file: p.fileName,
        // md5 of Metadata/plate_N.gcode, taken from Metadata/plate_N.gcode.md5 in the file (bambu-mcp:
        // accepted in lower case). Whether the P2S checks it or accepts "": to verify.
        md5: p.md5,
        subtask_name: subtaskName,
        project_id: '0',
        profile_id: '0',
        // bambu-mcp: a unique task_id is echoed in the reports, which identifies our print.
        task_id: p.taskId,
        subtask_id: '0',
        // P2S capture: "textured_plate"; OpenBambuAPI and ha-bambulab: "auto". To verify.
        bed_type: p.bedType,
        timelapse: p.timelapse,
        // Spelling "bed_leveling" as in ha-bambulab and the P2S capture (OpenBambuAPI writes "bed_levelling").
        bed_leveling: p.bedLeveling === 'on',
        // Newer firmware (P2S capture): tri-state 0/1/2. Meaning 0 = off, 1 = on, 2 = auto is our reading
        // of the capture (2 with the slicer's default) – to verify.
        auto_bed_leveling: TRI_VALUE[p.bedLeveling],
        flow_cali: p.flowCali === 'on',
        // P2S capture: flow calibration travels as extrude_cali_flag (0/2 seen), not only flow_cali. To verify.
        extrude_cali_flag: TRI_VALUE[p.flowCali],
        extrude_cali_manual_mode: 0,
        vibration_cali: p.vibrationCali,
        layer_inspect: p.layerInspect,
        // Copied from the P2S capture without knowing the meaning. To verify.
        nozzle_offset_cali: 2,
        cfg: '0',
        use_ams: !external,
        // P2S capture for the external spool: ams_mapping [-1], ams_mapping2 [{255, 0}], use_ams false.
        // bambu-mcp on a P2S: ams_mapping [slot] and ams_mapping2 [{ams_id 0, slot_id slot}] – one entry per
        // filament of the file, NOT the 5-element right-aligned form of OpenBambuAPI's notes. To verify.
        ams_mapping: external ? [-1] : p.amsMapping,
        ams_mapping2: external ? [{ ams_id: 255, slot_id: 0 }] : amsMapping2(p.amsMapping ?? []),
      },
    },
    ns: 'print',
    command: 'project_file',
    needsYes: true,
  };
}

export function parseTriState(name: string, value: string | undefined, fallback: TriState): TriState {
  if (value === undefined) return fallback;
  if (value === 'off' || value === 'on' || value === 'auto') return value;
  throw new CliError(`--${name} must be off, on or auto, got "${value}"`);
}
