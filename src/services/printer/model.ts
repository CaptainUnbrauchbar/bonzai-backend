// The typed state model: what a merged status report of the printer means, in our names and units. Pure functions,
// no I/O, no clock. Built against the recordings of spike B (test/fixtures/printer, P2S on firmware 01.03.00.00 with
// an AMS 2 Pro); the tests replay them.
//
// Which report field feeds which value (`p` is the report's `print` object):
//
//   state             p.gcode_state: IDLE, PREPARE/SLICING, RUNNING, PAUSE, FINISH, FAILED; anything else `unknown`
//   job               while gcode_state is not IDLE: p.subtask_name, the plate from p.gcode_file
//                     (`/data/Metadata/plate_<n>.gcode`), p.mc_percent, p.layer_num, p.total_layer_num,
//                     p.mc_remaining_time; p.task_id tells one print from the next (the start time is the tracker's)
//   temperatures      p.nozzle_temper / p.nozzle_target_temper, p.bed_temper / p.bed_target_temper; without them the
//                     packed form of newer firmware, p.device.extruder.info[0].temp and p.device.bed.info.temp
//                     (target << 16 | current). First inferred from one sample of another P2S; across the 5512 status
//                     reports of the recordings the targets match the plain fields in 99.9 % of reports, the current
//                     values in 96 % (nozzle) and 99.8 % (bed) and never differ by more than 7 degrees – the two are
//                     sampled at slightly different moments. A fallback only, while the P2S sends both. Chamber:
//                     p.chamber_temper, which the P2S does not send
//   AMS               p.ams.ams[]: id, humidity_raw (percent), humidity (the unit's level from 1 to 5), temp, the
//                     drying fields (`decodeDrying`); the trays below
//   tray present      bit (unit × 4 + slot) of p.ams.tray_exist_bits, else the tray's `state` (10 = empty)
//   tray contents     tray_type, tray_sub_brands, tray_color (RRGGBBAA), tray_info_idx (filament id), remain
//   tray reading      `reading: true` (else absent) while the AMS reads the slot's spool: its bit of
//                     p.ams.tray_reading_bits, or the tray in a read state (1/17 inserted, 5/21 reading). An empty tray
//                     reports no tray_color at all (`{ id, state: 10 }`), so no colour is `null`; `00000000` is
//                     Bambu's colour code for clear filament, kept as it is
//   Bambu spool       a non-zero tag_uid or tray_uuid. NOT tray_is_bbl_bits: it mirrors tray_read_done_bits and is
//                     set for third-party spools too. A third-party spool has both all zeros and `remain` -1
//   remain_percent    `remain` of a Bambu spool from 0 to 100; -1 (still estimating, about 18 s after the read) and
//                     any value of a third-party spool are `null`
//   nominal_weight_g  `tray_weight` of a Bambu spool: the filament on a full spool as its tag says ("1000" in the
//                     recordings); "0" (a third-party spool) and any value of a third-party spool are `null`
//   external spool    p.vir_slot[] (P2S, id "255"), else p.vt_tray (older printers). The holder has no sensor: it is
//                     `present` only while the printer feeds from it, otherwise not known
//   in use            p.device.extruder.info[0].snow: unit << 8 | slot, 0xFF00 the external spool, 0xFFFF nothing.
//                     Without it p.ams.tray_now (255 nothing, 254 external, else unit × 4 + slot). With the external
//                     spool loaded the P2S reports tray_now "0", so tray_now alone would name AMS slot 0.
//                     NOT while the AMS reads a slot: then snow and tray_now point to a slot of that AMS for moments
//                     without any feed (HARDWARE.md, `ams_get_rfid`; recording `slot-insert` 23:42:54, 23:43:21,
//                     23:45:24). An AMS slot named while its unit has a bit in p.ams.tray_reading_bits, or while the
//                     named tray is in a read state (1/17 inserted, 5/21 reading), is no feed: `none` – the AMS reads
//                     only with an empty extruder (spike B). Never while a print is active. State 27 alone does not
//                     count: a loaded slot sits at 27 with its hall bit for as long as it is loaded (`print-ams`,
//                     `pause-resume-stop`, `filament-change`). So the fill-level estimation after a Bambu spool's
//                     read (27, no read bit, about 20 s; `slot-insert` 23:51:05–23:51:25) still reads as a feed of
//                     that slot: the model keeps no history to tell the two apart, and a feed too many only refuses
//                     more (a write of that slot, a re-read), where a feed too few would allow too much
//   USB stick         p.sdcard; its space p.ipcam.tl_external_free_kb / tl_external_total_kb (KiB; FTP's AVBL is not
//                     supported by the printer)
//   door              bit 0x00800000 of p.stat (a hex string, longer than 32 bits). Confirmed at the printer on
//                     2026-12-17: opened and closed twice, the bit followed each time within a report (stat
//                     40258000 closed, 40A58000 open)
//   nozzle            p.nozzle_diameter, falling back to p.device.nozzle.info[0].diameter (mm, e.g. 0.4)
//   detected plate    p.device.plate.cur_id (`P0101` Textured PEI, `P0501` Engineering Plate, `00000` unread;
//                     confirmed on P2S in plate-detection-spike, 2026-12-17/18)
//   HMS               p.hms[]: `attr` and `code` (two 32-bit numbers) as `XXXX-XXXX-XXXX-XXXX`, the severity from the
//                     upper 16 bits of `code`; an entry with either of them 0 is malformed and left out. The printer
//                     sends the whole list, `[]` when it is clear. Seen in the recordings: `0300-9600-0003-0001`
//                     (common) for a minute while printing, with the door open (`pause-resume-stop`),
//                     `07FF-2000-0002-0002` and `07FF-7000-0002-0003` (both serious) while loading the external
//                     spool, each with a `print_error` of its own (`print-external`). The texts come from the
//                     catalogue (AP-43, src/services/hms/), not from here
//   firmware update   p.upgrade_state (see `decodeUpdate`): `updating` while `status` names anything but a resting
//                     value or `dis_state` is 2; `update_module` from its `module`. `null` while the report has none.
//                     Every recording shows the same resting object (status IDLE, dis_state 0, module ""): no update was
//                     recorded, so the running values come from ha-bambulab (MIT: UPGRADE_SUCCESS and UPGRADE_FAIL end
//                     an update, a P1 and an X1 sample keep UPGRADE_SUCCESS with progress 100 and dis_state 1 or 3
//                     long after it) and are the conservative reading, see `decodeUpdate`
//   print_error       p.print_error: 50348044 after a stop, 83918929 plate mismatch, 83918946 marker unread; 0 when
//                     none (spike B, plate-detection-spike)
//   stage             p.stg_cur, named as ha-bambulab (MIT, `CURRENT_STAGE_IDS`) names the number, and only the
//                     numbers the P2S sent in the recordings (`STAGES` below; p.stg is the printer's plan of stages
//                     for the print, not used). -1 is `none`: every report outside a print and the first seconds of
//                     one; any other number `unknown` with its code. What each one looked like (times: `print-ams`
//                     unless named): 13 at 22:29:12 and 22:36:41 with the bed heating and again after the levelling;
//                     2 for a second at 23:13:14 (`pause-resume-stop`, the bed target just set); 11 at 22:30:11
//                     (the screen says "Identifying build plate type", plate-detection spike); 4 from 22:30:17 with
//                     ams_status 261–263 (loading the slot); 8 at 22:32:14, only in this print, whose plan has it;
//                     14 from 22:32:24, the nozzle cooling from 180 to 140 for about 200 s; 3 at 22:35:46; 54 at
//                     22:35:53; 1 at 22:35:59 for about 40 s, only in the prints whose plan has it; 7 at 22:37:11, the
//                     nozzle heating to 255; 51 at 22:37:34, at 255 °C right before the first layer; 0 from 22:37:51,
//                     the layers counting up, also while paused (`pause-resume-stop` 23:21:27); 66 from 00:26:03
//                     (`print-external`), the heaters off, the chamber fan at 100 % for about 3 min until FINISH
//                     ("purify air at print end", HARDWARE.md). A paused plate check stays at 11 (HARDWARE.md). A
//                     filament change from the screen outside a print leaves -1 (`filament-change`)
//   fans              percent. Part cooling: p.device.airduct.parts[] entry id 16 `state` (0–100 in steps of 10, as
//                     the screen shows it), else p.cooling_fan_speed (a step 0–15, scaled to percent). The two agree
//                     as a whole (steps 5–6 ↔ 40 %, 8–9 ↔ 60 %, 14–15 ↔ 100 %), not report by report: `state`
//                     differs from its `tar_state` in 245 of the 5512 status reports (a ramp), and the step, which is
//                     measured, disagrees with `state` in 712 – it lags during a ramp and wobbles; p.fan_gear's low
//                     byte (0–255) follows them too. Chamber: the parts
//                     entry id 32, else p.big_fan2_speed (ha-bambulab's chamber fan); p.big_fan1_speed (its auxiliary
//                     fan) equals big_fan2 in all 5512 reports, so the P2S reports one fan twice, and p.aux_part_fan
//                     is always false. It runs at 50 % while a print is prepared, is off while the layers print and
//                     runs at 100 % in stage 66, the air purification: the chamber fan (it still reports 50 % for the
//                     first 3 s of the first layer). Heat break: p.heatbreak_fan_speed (step 0–15), 14 or 15 whenever
//                     the nozzle is at 50 °C or more, 0 when it is cold; it wobbles between 14 and 15 in 2099 report
//                     pairs, so it is rounded up to steps of 10 % (14 and 15 both 100 %), which leaves 28 changes in
//                     the recordings. Not used: p.device.fan, a packed number whose layout the recordings do not
//                     settle
//   airduct mode      p.device.airduct.modeCur, sent as `unknown` with its number: the recordings show only 1, in all
//                     5512 reports, idle and printing alike, so nothing in them says what 1 means. ha-bambulab
//                     (`AIRDUCT_MODES`) names 0 cooling and 1 heating; those names are ready (AIRDUCT_MODE_NAMES)
//                     and switched on once someone has read the mode on the printer's screen while the snapshot
//                     shows 1 (to-do snapshot-fans-airduct-recording)
//   slot details      every AMS tray and the external holder as the printer reports them, for the slot assignment
//                     (AP-33): the raw tray `state` (10 empty, 1/17 inserted, 5/21 reading, 27 read or rotating,
//                     11 ready; spike B), tray_type, tray_info_idx, tray_color (RRGGBBAA, as reported),
//                     nozzle_temp_min/max (strings in vir_slot, numbers or strings in a tray), tray_uuid and tag_uid
//                     (`null` when absent or all zeros), cali_idx (the K profile; -1 the printer default), remain;
//                     `reading` the slot's bit of p.ams.tray_reading_bits (the AMS reads its tag), `hall_out` its bit
//                     of p.ams.tray_hall_out_bits (filament at the slot's outlet sensor: the whole time the slot is
//                     loaded, and for about 1.3 s during a feed check, `ams_select_slot`). Bit unit × 4 + slot, as
//                     tray_exist_bits; `null` for an AMS HT and when the field is missing. Internal: never in the
//                     snapshot
//   slot parts        the pieces of a report all of that is decoded from (`SLOT_PARTS`): the tracker (state.ts) notes
//                     which of them a report of the current connection has carried, because the merge keeps the
//                     values of before an outage and a partial report would pass them off as the printer's now
//   unverified        p.device.ctc.info.temp (rises from 35 to 41 °C during a print; probably the chamber). Kept in
//                     the model, not in the snapshot, until confirmed

import { plateTypeFromDetectedId, type PlateType } from '../../shared/plate.ts';
import {
  formatHmsCode,
  hmsSeverity,
  type AirductMode,
  type AirductModeName,
  type AmsDrying,
  type AmsTray,
  type AmsUnit,
  type ExternalSpool,
  type HmsCode,
  type PrinterFans,
  type PrinterJob,
  type PrinterPhase,
  type PrinterReading,
  type PrinterStage,
  type PrinterStageName,
  type PrinterStateName,
  type SpeedLevel,
  type Temperature,
} from '../../shared/printer.ts';
import { isObject, type Json, type JsonObject } from './report.ts';

/** Where the printer feeds filament from: an AMS slot, the external spool, nothing, or not known (`null`). */
export type Feed =
  { kind: 'ams'; unit: number; slot: number } | { kind: 'external' } | { kind: 'none' } | null;

export type PrinterStatus = {
  state: PrinterStateName;
  /** The printer's own word, for the log and for states the bridge does not map. */
  gcode_state: string | null;
  /** p.stg_cur: the stage of the print (66 is the air purification at the end, while the state stays RUNNING). */
  stage: number | null;
  /** The fans in percent (see the header); `null` when the report names none of them. */
  fans: PrinterFans | null;
  /** p.device.airduct.modeCur; `null` when absent. */
  airduct_mode: number | null;
  /**
   * Whether a firmware update of the printer or an AMS is running (`decodeUpdate`); `null` while the printer has
   * not reported `upgrade_state`. The merge keeps the last report's value across partial reports and an outage.
   */
  updating: boolean | null;
  /** The module being updated (`upgrade_state.module`, e.g. `ota` or `ams/0`); `null` when none is named. */
  update_module: string | null;
  /** p.print_error: 50348044 after a stop, 83918929 plate mismatch, 83918946 marker unread; 0 when none. */
  print_error: number | null;
  /** The active HMS entries (p.hms), without texts; `[]` when there are none or the report has no list. */
  hms: HmsCode[];
  /** Last build plate marker ID reported by the printer camera (`device.plate.cur_id`). */
  detected_plate_id: string | null;
  /** Canonical build plate type decoded from `detected_plate_id` (`null` for `"00000"` or unknown). */
  detected_plate_type: PlateType | null;
  /** Current bed/toolhead Z position in mm (`device.toolhead.pos_z * 1000`), used to confirm idle plate scans. */
  toolhead_z_mm: number | null;
  /** True while `print_real_action === 1` (homing in progress). */
  homing: boolean;
  /** The print without its start time, which only the tracker knows; `key` tells one print from the next. */
  job: (Omit<PrinterJob, 'started_at'> & { key: string; task_id: string | null }) | null;
  temperatures: PrinterReading['temperatures'];
  ams: AmsUnit[];
  external_spool: ExternalSpool | null;
  feed: Feed;
  usb_stick: boolean | null;
  usb_stick_space: { free_bytes: number; total_bytes: number } | null;
  door_open: boolean | null;
  /** Active speed level (`p.spd_lvl` 1–4); `null` when 0 or absent. */
  speed_level: SpeedLevel | null;
  /** Chamber light state from `p.lights_report` (`node === 'chamber_light'`); `null` when absent. */
  chamber_light: boolean | null;
  /** Raw `p.ams_status` (high byte 1 = filament change/load/unload purge in progress). */
  ams_status: number | null;
  /** True while `ams_status` reports an active filament change (`(ams_status >> 8) === 1`). */
  filament_changing: boolean;
  nozzle_diameter: number | null;
  /** Every AMS tray and the external holder as reported, for the slot assignment (AP-33). Never in the snapshot. */
  slots: SlotDetail[];
  /** Read from the report but not confirmed: never in the snapshot. */
  unverified: { chamber_temperature: number | null };
};

/** The address of the external spool holder in the slot assignment (scope section 4 item 5). */
export const EXTERNAL_AMS_ID = 255;
export const EXTERNAL_TRAY_ID = 254;
/** Tray `state` of a slot whose spool the AMS has read and that is ready to load (spike B). */
export const TRAY_READY = 11;

/** One filament position as the printer reports it: an AMS tray or the external holder. */
export type SlotDetail = {
  /** The AMS unit; 255 for the external holder. */
  ams_id: number;
  /** The slot within the unit; 254 for the external holder. */
  tray_id: number;
  /** The raw tray `state` (10 empty, 11 ready, …); `null` for the external holder, which has no sensor. */
  state: number | null;
  present: boolean | null;
  tray_type: string | null;
  tray_info_idx: string | null;
  /** `RRGGBBAA` as reported, upper case; `null` without a valid one. */
  tray_color: string | null;
  nozzle_temp_min: number | null;
  nozzle_temp_max: number | null;
  tray_uuid: string | null;
  tag_uid: string | null;
  /** The selected K profile; -1 the printer default. */
  cali_idx: number | null;
  remain: number | null;
  bambu: boolean | null;
  /** The printer feeds from this position right now. */
  in_use: boolean;
  /** The AMS reads this slot's tag (`tray_reading_bits`); `null` when not reported (the external holder, AMS HT). */
  reading: boolean | null;
  /** Filament at the slot's outlet sensor (`tray_hall_out_bits`); `null` when not reported. */
  hall_out: boolean | null;
};

const GCODE_STATES = new Map<string, PrinterStateName>([
  ['IDLE', 'idle'],
  ['PREPARE', 'preparing'],
  ['SLICING', 'preparing'],
  ['RUNNING', 'printing'],
  ['PAUSE', 'paused'],
  ['FINISH', 'finished'],
  ['FAILED', 'failed'],
]);

/** Tray `state` of an empty slot. */
const TRAY_EMPTY = 10;
/** Tray states in which the AMS reads a spool (spike B: 1 and 17 inserted, 5 and 21 reading). */
export const TRAY_READ_STATES: ReadonlySet<number> = new Set([1, 5, 17, 21]);
/** Printer states of an active print, during which the AMS reads no tag (spike B). */
const PRINT_ACTIVE: ReadonlySet<PrinterStateName> = new Set(['preparing', 'printing', 'paused']);
const FEED_NONE = 0xffff;
const EXTERNAL_UNIT = 0xff;
/** Bit 23 (0x00800000) of `stat`: the door (confirmed at the printer, 2026-12-17). */
const DOOR_BIT = 23;
const SPEED_LEVELS_BY_CODE = new Map<number, SpeedLevel>([
  [1, 'silent'],
  [2, 'standard'],
  [3, 'sport'],
  [4, 'ludicrous'],
]);
/** High byte of `ams_status` while the printer loads, unloads or purges filament (confirmed in spike B). */
const AMS_MAIN_FILAMENT_CHANGE = 1;

/** The stage numbers the P2S sent in the recordings, with ha-bambulab's names (see the header for each one's proof). */
export const STAGES: ReadonlyMap<number, Exclude<PrinterStageName, 'unknown'>> = new Map([
  [-1, 'none'],
  [0, 'printing'],
  [1, 'auto_bed_leveling'],
  [2, 'heatbed_preheating'],
  [3, 'sweeping_xy_mech_mode'],
  [4, 'changing_filament'],
  [7, 'heating_hotend'],
  [8, 'calibrating_extrusion'],
  [11, 'identifying_build_plate_type'],
  [13, 'homing_toolhead'],
  [14, 'cleaning_nozzle_tip'],
  [51, 'print_calibration_lines'],
  [54, 'waiting_for_heatbed_temperature'],
  [66, 'purifying_chamber_air'],
]);

/** The air duct's modes by number, as ha-bambulab names them; not confirmed on the P2S (see the header). */
const AIRDUCT_MODE_NAMES: ReadonlyMap<number, Exclude<AirductModeName, 'unknown'>> = new Map([
  [0, 'cooling'],
  [1, 'heating'],
]);
/** Switched on once the names are compared with the printer's screen; until then every mode is `unknown`. */
const AIRDUCT_MODE_NAMES_CONFIRMED = false;

/** The entries of p.device.airduct.parts of the P2S, by id: what the recordings show each one follows. */
const AIRDUCT_PART_COOLING = 16;
const AIRDUCT_CHAMBER = 32;
/** The legacy fan fields count in steps from 0 to 15. */
const FAN_STEPS = 15;

/** A stage number as the snapshot names it; every number stays, an unseen one as `unknown`. */
export function namedStage(code: number | null): PrinterStage | null {
  return code === null ? null : { code, name: STAGES.get(code) ?? 'unknown' };
}

/** The phase of each named stage while a print runs (see `stagePhase`); `none` is no stage, so no phase of its own. */
const STAGE_PHASES: Readonly<Record<Exclude<PrinterStageName, 'none' | 'unknown'>, PrinterPhase>> = {
  printing: 'printing',
  auto_bed_leveling: 'preparing',
  heatbed_preheating: 'preparing',
  sweeping_xy_mech_mode: 'preparing',
  changing_filament: 'changing_filament',
  heating_hotend: 'preparing',
  calibrating_extrusion: 'preparing',
  identifying_build_plate_type: 'preparing',
  homing_toolhead: 'preparing',
  cleaning_nozzle_tip: 'preparing',
  print_calibration_lines: 'preparing',
  waiting_for_heatbed_temperature: 'preparing',
  purifying_chamber_air: 'finishing',
};

/**
 * The coarse phase of a print from the stage and the state. Order: a state that says nothing runs is `idle` (also
 * when a stale stage is left), an unknown state is `unknown`, a paused printer is `paused` whatever its stage
 * (the stage stays the one it paused in); then the stage decides. No stage while the state says a print runs
 * happens for a second at a start or a stop (`pause-resume-stop` 23:22:31, `mc_print_stage` 1) and counts as
 * `preparing`; a stage number never seen is `unknown`.
 */
export function stagePhase(stage: PrinterStage, state: PrinterStateName): PrinterPhase {
  if (state === 'idle' || state === 'finished' || state === 'failed') return 'idle';
  if (state === 'unknown') return 'unknown';
  if (state === 'paused') return 'paused';
  if (stage.name === 'none') return 'preparing';
  if (stage.name === 'unknown') return 'unknown';
  return STAGE_PHASES[stage.name];
}

/** An air duct mode number as the snapshot names it: `unknown` with its number until the names are confirmed. */
export function namedAirductMode(code: number | null): AirductMode | null {
  if (code === null) return null;
  return { code, name: (AIRDUCT_MODE_NAMES_CONFIRMED && AIRDUCT_MODE_NAMES.get(code)) || 'unknown' };
}

function num(value: Json | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    return Number(value);
  return null;
}

function int(value: Json | undefined): number | null {
  const n = num(value);
  return n === null ? null : Math.round(n);
}

function str(value: Json | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function bool(value: Json | undefined): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function at(value: Json | undefined, ...keys: (string | number)[]): Json | undefined {
  let current = value;
  for (const key of keys) {
    if (typeof key === 'number') current = Array.isArray(current) ? current[key] : undefined;
    else current = isObject(current) ? current[key] : undefined;
  }
  return current;
}

const nonNegativeInt = (value: Json | undefined): number | null => {
  const n = int(value);
  return n === null || n < 0 ? null : n;
};

const positiveInt = (value: Json | undefined): number | null => {
  const n = int(value);
  return n === null || n <= 0 ? null : n;
};

const percent = (value: Json | undefined): number | null => {
  const n = int(value);
  return n === null || n < 0 ? null : Math.min(100, n);
};

/** `RRGGBBAA` or `RRGGBB` → `#RRGGBBAA` / `#RRGGBB`, upper case; anything else `null`. */
export function colorHex(value: Json | undefined): string | null {
  const s = str(value)?.toUpperCase();
  return s && /^[0-9A-F]{6}([0-9A-F]{2})?$/.test(s) ? `#${s}` : null;
}

/** Newer firmware packs a heater into one integer: target in the high 16 bits, current in the low 16 bits. */
export function unpackTemperature(value: Json | undefined): Temperature | null {
  const n = int(value);
  if (n === null || n < 0) return null;
  return { current: n & 0xffff, target: (n >>> 16) & 0xffff };
}

function temperature(
  current: Json | undefined,
  target: Json | undefined,
  packed: Json | undefined,
): Temperature {
  const c = num(current);
  if (c !== null) return { current: c, target: num(target) };
  return unpackTemperature(packed) ?? { current: null, target: null };
}

/** A string of zeros (or nothing at all) is no tag. */
const isTag = (value: Json | undefined): boolean => {
  const s = str(value);
  return s !== null && !/^0+$/.test(s);
};

/** A tag field as the slot details keep it: upper case, `null` when absent or all zeros. */
const tagOf = (value: Json | undefined): string | null =>
  isTag(value) ? (str(value)?.toUpperCase() ?? null) : null;

/** `RRGGBBAA` (or `RRGGBB`) as reported, upper case, without `#`. */
const rawColor = (value: Json | undefined): string | null => colorHex(value)?.slice(1) ?? null;

function slotDetail(
  tray: JsonObject,
  address: { ams_id: number; tray_id: number },
  state: number | null,
  present: boolean | null,
  inUse: boolean,
  bits: { reading: boolean | null; hall_out: boolean | null } = { reading: null, hall_out: null },
): SlotDetail {
  return {
    ...address,
    state,
    present,
    tray_type: str(tray.tray_type),
    tray_info_idx: str(tray.tray_info_idx),
    tray_color: rawColor(tray.tray_color),
    nozzle_temp_min: int(tray.nozzle_temp_min),
    nozzle_temp_max: int(tray.nozzle_temp_max),
    tray_uuid: tagOf(tray.tray_uuid),
    tag_uid: tagOf(tray.tag_uid),
    cali_idx: int(tray.cali_idx),
    remain: int(tray.remain),
    bambu: bambuSpool(tray),
    in_use: inUse,
    ...bits,
  };
}

function bambuSpool(tray: JsonObject): boolean | null {
  if (tray.tag_uid === undefined && tray.tray_uuid === undefined) return null;
  return isTag(tray.tag_uid) || isTag(tray.tray_uuid);
}

/** What a filament position holds. A position without a spool, or one whose tag is still being read, says nothing. */
function contents(tray: JsonObject, present: boolean | null, inUse: boolean): ExternalSpool {
  const material = present === false ? null : str(tray.tray_type);
  if (material === null) {
    return {
      present,
      material: null,
      name: null,
      color_hex: null,
      remain_percent: null,
      nominal_weight_g: null,
      bambu_spool: null,
      in_use: inUse,
      filament_id: null,
    };
  }
  const bambu = bambuSpool(tray);
  return {
    present,
    material,
    name: str(tray.tray_sub_brands),
    color_hex: colorHex(tray.tray_color),
    remain_percent: bambu === true ? percent(tray.remain) : null,
    nominal_weight_g: bambu === true ? positiveInt(tray.tray_weight) : null,
    bambu_spool: bambu,
    in_use: inUse,
    filament_id: str(tray.tray_info_idx),
  };
}

/** Bit `index` of a hex string such as `tray_exist_bits`; `null` when the string is missing or not hex. */
function hexBit(value: Json | undefined, index: number): boolean | null {
  const s = str(value);
  if (s === null || !/^[0-9a-fA-F]+$/.test(s)) return null;
  return ((BigInt(`0x${s}`) >> BigInt(index)) & 1n) === 1n;
}

/** Where snow (or tray_now) points, taken as it is. */
function namedFeed(p: JsonObject): Feed {
  const snow = int(at(p, 'device', 'extruder', 'info', 0, 'snow'));
  if (snow !== null && snow >= 0) {
    if (snow === FEED_NONE) return { kind: 'none' };
    const unit = snow >> 8;
    return unit === EXTERNAL_UNIT ? { kind: 'external' } : { kind: 'ams', unit, slot: snow & 0xff };
  }
  const trayNow = int(at(p, 'ams', 'tray_now'));
  if (trayNow === null || trayNow < 0) return null;
  if (trayNow === 255) return { kind: 'none' };
  if (trayNow === 254) return { kind: 'external' };
  return { kind: 'ams', unit: Math.floor(trayNow / 4), slot: trayNow % 4 };
}

/** The four bits of a unit in a per-slot bit field such as `tray_reading_bits`; `null` for an AMS HT or none. */
function unitBits(value: Json | undefined, unit: number): number | null {
  const s = str(value);
  if (unit < 0 || unit > 3 || s === null || !/^[0-9a-fA-F]+$/.test(s)) return null;
  return Number((BigInt(`0x${s}`) >> BigInt(unit * 4)) & 0xfn);
}

/**
 * Whether the AMS slot snow names is only the AMS reading a slot (see the header): a read bit on its unit, or the
 * named tray in a read state, outside an active print.
 */
function readingNotFeeding(p: JsonObject, feed: { unit: number; slot: number }): boolean {
  if (PRINT_ACTIVE.has(GCODE_STATES.get(str(p.gcode_state) ?? '') ?? 'unknown')) return false;
  const ams = isObject(p.ams) ? p.ams : {};
  if ((unitBits(ams.tray_reading_bits, feed.unit) ?? 0) !== 0) return true;
  const unit = (Array.isArray(ams.ams) ? ams.ams.filter(isObject) : []).find(
    (u) => (int(u.id) ?? 0) === feed.unit,
  );
  const tray = (Array.isArray(unit?.tray) ? unit.tray.filter(isObject) : []).find(
    (t) => (int(t.id) ?? 0) === feed.slot,
  );
  const state = tray ? int(tray.state) : null;
  return state !== null && TRAY_READ_STATES.has(state);
}

export function decodeFeed(p: JsonObject): Feed {
  const feed = namedFeed(p);
  if (feed?.kind === 'ams' && readingNotFeeding(p, feed)) return { kind: 'none' };
  return feed;
}

/**
 * What a unit reports about drying (fixture `test/fixtures/ams-drying`, cut from a 12 h recording of 2026-12-19 whose
 * first 27 minutes are a PETG run; the 24 recordings of spike B are idle). Idle: `dry_time` 0, `dry_setting` { dry_duration -1, dry_filament "", dry_temperature -1 }.
 * Drying: `dry_time` the minutes left (685 of a 12 h run), the setting the run (12 h, "PETG", 65 degrees),
 * `dry_sf_reason` [6]; the unit's `info` word has bits 0x400000 and 0x20 set in every report of the run and in none of
 * the 13000 idle ones (not used: the countdown is the signal). A run ends with `dry_time` 0, the setting back at -1 and
 * "", `dry_sf_reason` []. A run is active while its countdown is above 0. `null` when the unit reports none of the
 * three fields; a field it reports wrongly typed is `null` or empty, never a guess.
 */
export function decodeDrying(unit: JsonObject): AmsDrying | null {
  if (!('dry_time' in unit) && !('dry_setting' in unit) && !('dry_sf_reason' in unit)) return null;
  const setting = isObject(unit.dry_setting) ? unit.dry_setting : {};
  const positive = (value: Json | undefined) => {
    const n = num(value);
    return n !== null && n > 0 ? n : null;
  };
  const left = int(unit.dry_time);
  const remaining = left === null ? null : Math.max(0, left);
  const reasons = Array.isArray(unit.dry_sf_reason)
    ? unit.dry_sf_reason.flatMap((code) => {
        const n = int(code);
        return n === null ? [] : [n];
      })
    : [];
  return {
    active: remaining !== null && remaining > 0,
    filament: str(setting.dry_filament),
    temperature_c: positive(setting.dry_temperature),
    duration_hours: positive(setting.dry_duration),
    remaining_minutes: remaining,
    reason_codes: reasons,
  };
}

/** The AMS units of a report, with the slot details of their trays. */
function decodeUnits(p: JsonObject, feed: Feed): { units: AmsUnit[]; slots: SlotDetail[] } {
  const ams = isObject(p.ams) ? p.ams : {};
  const units = Array.isArray(ams.ams) ? ams.ams.filter(isObject) : [];
  const slots: SlotDetail[] = [];
  const decoded = units
    .map((unit): AmsUnit => {
      const id = int(unit.id) ?? 0;
      const trays = (Array.isArray(unit.tray) ? unit.tray.filter(isObject) : []).map((tray): AmsTray => {
        const slot = int(tray.id) ?? 0;
        const state = int(tray.state);
        // tray_exist_bits has four bits per unit for the first four units; an AMS HT (ids from 128) is not in it.
        const fromBits = id < 4 ? hexBit(ams.tray_exist_bits, id * 4 + slot) : null;
        const present = fromBits ?? (state === null ? null : state !== TRAY_EMPTY);
        const inUse = feed?.kind === 'ams' && feed.unit === id && feed.slot === slot;
        const bits = {
          reading: id < 4 ? hexBit(ams.tray_reading_bits, id * 4 + slot) : null,
          hall_out: id < 4 ? hexBit(ams.tray_hall_out_bits, id * 4 + slot) : null,
        };
        slots.push(slotDetail(tray, { ams_id: id, tray_id: slot }, state, present, inUse, bits));
        // The same reading as the automatic re-check waits for (src/index.ts) and the slot assignment (slots/rules).
        const reading = bits.reading === true || (state !== null && TRAY_READ_STATES.has(state));
        return { slot, ...contents(tray, present, inUse), ...(reading ? { reading: true as const } : {}) };
      });
      const humidity = num(unit.humidity_raw);
      const level = int(unit.humidity);
      return {
        id,
        humidity_percent: humidity === null ? null : Math.min(100, Math.max(0, humidity)),
        humidity_level: level !== null && level >= 1 && level <= 5 ? level : null,
        drying: decodeDrying(unit),
        temperature: num(unit.temp),
        firmware: null,
        trays: trays.sort((a, b) => a.slot - b.slot),
      };
    })
    .sort((a, b) => a.id - b.id);
  slots.sort((a, b) => a.ams_id - b.ams_id || a.tray_id - b.tray_id);
  return { units: decoded, slots };
}

/** The external holder: p.vir_slot (P2S, id "255"), else p.vt_tray. */
function externalHolder(p: JsonObject): JsonObject | null {
  const virtual = Array.isArray(p.vir_slot)
    ? p.vir_slot.filter(isObject)
    : isObject(p.vir_slot)
      ? [p.vir_slot]
      : [];
  return (
    virtual.find((tray) => str(tray.id) === '255') ?? virtual[0] ?? (isObject(p.vt_tray) ? p.vt_tray : null)
  );
}

function decodeExternal(holder: JsonObject | null, feed: Feed): ExternalSpool | null {
  if (!holder) return null;
  const inUse = feed?.kind === 'external';
  return contents(holder, inUse ? true : null, inUse);
}

function externalSlot(holder: JsonObject | null, feed: Feed): SlotDetail | null {
  if (!holder) return null;
  const inUse = feed?.kind === 'external';
  return slotDetail(
    holder,
    { ams_id: EXTERNAL_AMS_ID, tray_id: EXTERNAL_TRAY_ID },
    null,
    inUse ? true : null,
    inUse,
  );
}

function decodeJob(p: JsonObject, state: PrinterStateName): PrinterStatus['job'] {
  if (state === 'idle' || state === 'unknown') return null;
  const file = str(p.gcode_file);
  const plate = file ? Number(/plate_(\d+)\.gcode$/.exec(file)?.[1] ?? NaN) : NaN;
  const name = str(p.subtask_name);
  const taskId = str(p.task_id);
  return {
    key: [taskId, name, file].join('|'),
    task_id: taskId,
    name,
    plate: Number.isInteger(plate) && plate >= 1 ? plate : null,
    progress_percent: percent(p.mc_percent),
    layer_current: nonNegativeInt(p.layer_num),
    layer_total: nonNegativeInt(p.total_layer_num),
    remaining_minutes: nonNegativeInt(p.mc_remaining_time),
  };
}

function decodeSpeedLevel(value: Json | undefined): SpeedLevel | null {
  const code = int(value);
  return code === null ? null : (SPEED_LEVELS_BY_CODE.get(code) ?? null);
}

function decodeChamberLight(lights: Json | undefined): boolean | null {
  if (!Array.isArray(lights)) return null;
  for (const entry of lights) {
    if (!isObject(entry) || str(entry.node) !== 'chamber_light') continue;
    const mode = str(entry.mode)?.toLowerCase();
    if (mode === 'on') return true;
    if (mode === 'off') return false;
  }
  return null;
}

function usbStickSpace(p: JsonObject, stick: boolean | null): PrinterStatus['usb_stick_space'] {
  if (stick !== true) return null;
  for (const holder of [p.ipcam, at(p, 'device', 'cam')]) {
    if (!isObject(holder)) continue;
    const free = nonNegativeInt(holder.tl_external_free_kb);
    const total = nonNegativeInt(holder.tl_external_total_kb);
    if (free !== null && total !== null && total > 0)
      return { free_bytes: free * 1024, total_bytes: total * 1024 };
  }
  return null;
}

/** A 32-bit field of an HMS entry: an integer from 0 to 0xFFFFFFFF, else `null`. */
function uint32(value: Json | undefined): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
    ? value
    : null;
}

/**
 * The HMS entries of a report, each code once, in the printer's order. Malformed entries are left out: no object,
 * `attr` or `code` not a 32-bit integer, or either of them 0 (no module, no error).
 */
function decodeHms(value: Json | undefined): HmsCode[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const entries: HmsCode[] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const attr = uint32(entry.attr);
    const code = uint32(entry.code);
    if (!attr || !code) continue;
    const formatted = formatHmsCode(attr, code);
    if (seen.has(formatted)) continue;
    seen.add(formatted);
    entries.push({ code: formatted, severity: hmsSeverity(code) });
  }
  return entries;
}

/** The `state` of an entry of p.device.airduct.parts in percent (0–100); `null` when absent or out of range. */
function airductPart(p: JsonObject, id: number): number | null {
  const parts = at(p, 'device', 'airduct', 'parts');
  const part = (Array.isArray(parts) ? parts.filter(isObject) : []).find((entry) => int(entry.id) === id);
  const state = part ? int(part.state) : null;
  return state !== null && state >= 0 && state <= 100 ? state : null;
}

/** A legacy fan field (a step from 0 to 15, sent as a string) in percent; `null` when absent or out of range. */
function stepPercent(value: Json | undefined): number | null {
  const step = int(value);
  return step !== null && step >= 0 && step <= FAN_STEPS ? Math.round((step * 100) / FAN_STEPS) : null;
}

/** The same, rounded up to steps of 10 %: the heat break fan's measured step wobbles between 14 and 15. */
function stepPercentByTens(value: Json | undefined): number | null {
  const percent = stepPercent(value);
  return percent === null ? null : Math.ceil(percent / 10) * 10;
}

/** The fans of a report (see the header); `null` when it names none of them. */
function decodeFans(p: JsonObject): PrinterFans | null {
  const fans: PrinterFans = {
    part_cooling_percent: airductPart(p, AIRDUCT_PART_COOLING) ?? stepPercent(p.cooling_fan_speed),
    chamber_percent: airductPart(p, AIRDUCT_CHAMBER) ?? stepPercent(p.big_fan2_speed),
    heatbreak_percent: stepPercentByTens(p.heatbreak_fan_speed),
  };
  return Object.values(fans).every((value) => value === null) ? null : fans;
}

function positiveNum(value: Json | undefined): number | null {
  const n = num(value);
  return n !== null && n > 0 ? n : null;
}

/**
 * The pieces of a report's `print` object the bridge acts on the slots by: what the slot details are decoded from
 * – everything `decodeUnits`, `externalHolder` and `decodeFeed` read – and what else the guards of the slot
 * commands read (../printer/control.ts):
 *
 *   units               p.ams.ams (an array): the AMS units with their trays
 *   tray_exist_bits     p.ams.tray_exist_bits: `present`
 *   tray_reading_bits   p.ams.tray_reading_bits: `reading`, and whether a slot named as the feed is only being read
 *   tray_hall_out_bits  p.ams.tray_hall_out_bits: `hall_out`
 *   snow                p.device.extruder.info (an array; `snow` of its first entry): `in_use`
 *   tray_now            p.ams.tray_now: `in_use` without `snow`
 *   gcode_state         p.gcode_state: a print is active, so a slot named as the feed is not merely being read
 *   vir_slot, vt_tray   the external holder
 *   ams_status          p.ams_status: a filament change is under way. No slot value, but the only thing that keeps
 *                       a write, a feed check or a re-read away from an AMS that loads or unloads while the printer
 *                       is idle (started at its screen: `gcode_state` IDLE)
 *   nozzle_diameter,    p.nozzle_diameter and p.device.nozzle.info (an array; `diameter` of its first entry): the
 *   nozzle_info         nozzle the K profile of a written slot is chosen for. With the nozzle of before an outage
 *                       the wrong profile would be selected without a word
 *
 * A piece is one value of the merge (./report.ts): an array or a plain value, which a report replaces whole, or –
 * `vt_tray`, and `vir_slot` where it is no array – an object, which a report may also change key by key.
 */
export const SLOT_PARTS = [
  'units',
  'tray_exist_bits',
  'tray_reading_bits',
  'tray_hall_out_bits',
  'snow',
  'tray_now',
  'gcode_state',
  'vir_slot',
  'vt_tray',
  'ams_status',
  'nozzle_diameter',
  'nozzle_info',
] as const;
export type SlotPart = (typeof SLOT_PARTS)[number];

/**
 * Every piece of a report the tracker (state.ts) follows per connection: the slot parts, and what else a command
 * decides on (../printer/control.ts, "fresh after a reconnect"):
 *
 *   sdcard              p.sdcard: the USB stick a start prints from (the start pre-flight's `usb_stick`)
 *   plate_marker        p.device.plate (an object; `cur_id` is the marker the chamber camera read): the plate scan
 *                       waits for a marker other than the one it saw before, so it must be the printer's of now
 */
export const REPORT_PARTS = [...SLOT_PARTS, 'sdcard', 'plate_marker'] as const;
export type ReportPart = (typeof REPORT_PARTS)[number];

const SLOT_PART_SET: ReadonlySet<ReportPart> = new Set(SLOT_PARTS);
/** Whether a report part is one of the slot parts. */
export const isSlotPart = (part: ReportPart): part is SlotPart => SLOT_PART_SET.has(part);

const arrayOnly = (value: Json | undefined): Json | undefined => (Array.isArray(value) ? value : undefined);

/** Where each piece sits in a `print` object; `undefined` when the object does not hold it. */
const REPORT_PART_VALUE: Record<ReportPart, (p: JsonObject) => Json | undefined> = {
  // Anything but an array decodes to no units and no feed at all: such a value is no piece.
  units: (p) => arrayOnly(at(p, 'ams', 'ams')),
  tray_exist_bits: (p) => at(p, 'ams', 'tray_exist_bits'),
  tray_reading_bits: (p) => at(p, 'ams', 'tray_reading_bits'),
  tray_hall_out_bits: (p) => at(p, 'ams', 'tray_hall_out_bits'),
  snow: (p) => arrayOnly(at(p, 'device', 'extruder', 'info')),
  tray_now: (p) => at(p, 'ams', 'tray_now'),
  gcode_state: (p) => p.gcode_state,
  vir_slot: (p) => p.vir_slot,
  vt_tray: (p) => p.vt_tray,
  ams_status: (p) => p.ams_status,
  nozzle_diameter: (p) => p.nozzle_diameter,
  nozzle_info: (p) => arrayOnly(at(p, 'device', 'nozzle', 'info')),
  sdcard: (p) => p.sdcard,
  plate_marker: (p) => {
    const plate = at(p, 'device', 'plate');
    return isObject(plate) ? plate : undefined;
  },
};

/** The report parts a `print` object holds: a merged report, or one report alone. */
export function reportPartsHeld(p: JsonObject): ReportPart[] {
  return REPORT_PARTS.filter((part) => REPORT_PART_VALUE[part](p) !== undefined);
}

/** The slot parts a `print` object holds: a merged report, or one report alone. */
export function slotPartsHeld(p: JsonObject): SlotPart[] {
  return reportPartsHeld(p).filter(isSlotPart);
}

/**
 * The slot parts one status report carries whole, so that nothing of them in `merged` – the state after the report –
 * is older than the report. An array or a plain value replaces what was there. An object merges key by key: it
 * carries the part whole only if it leaves out none of the keys the merged one has.
 */
export function slotPartsCarried(report: JsonObject, merged: JsonObject): SlotPart[] {
  return reportPartsCarried(report, merged).filter(isSlotPart);
}

/** `slotPartsCarried` for every report part. */
export function reportPartsCarried(report: JsonObject, merged: JsonObject): ReportPart[] {
  return REPORT_PARTS.filter((part) => {
    const carried = REPORT_PART_VALUE[part](report);
    if (carried === undefined) return false;
    const after = REPORT_PART_VALUE[part](merged);
    if (!isObject(carried) || !isObject(after)) return true;
    return Object.keys(after).every((key) => Object.hasOwn(carried, key));
  });
}

/** What a merged status report (the `print` object) means. Missing fields are `null`, never a guess. */
/** `upgrade_state.dis_state` while the printer shows an update under way (0 none, 1 available, 3 finished). */
const DIS_STATE_UPGRADING = 2;

/**
 * An `upgrade_state.status` that is no update under way: `IDLE`, `UPGRADE_SUCCESS` and anything that names a failure
 * (`UPGRADE_FAIL`, `DOWNLOAD_FAIL`, …) – the printer is not flashing then. The finished values stay in the report long
 * after the update (ha-bambulab's samples), so they must not read as "running".
 */
const UPDATE_RESTING = /^(?:IDLE|.*_SUCCESS|.*FAIL.*)$/;

/**
 * The firmware update of the printer or an AMS from `p.upgrade_state`. An update is running when `dis_state` is 2, or
 * when `status` is set and is none of the resting values (`DOWNLOADING`, `FLASHING`, `UPGRADE_REQUEST`, anything the
 * bridge has not seen: unsure counts as running, since a power cut in the middle of a flash can brick the device).
 * `null` without `status` and `dis_state`: nothing known (a firmware without the field, or no report yet). The
 * object merges key by key, so a partial report keeps what it leaves out.
 */
export function decodeUpdate(p: JsonObject): { updating: boolean | null; update_module: string | null } {
  const state = p.upgrade_state;
  if (!isObject(state)) return { updating: null, update_module: null };
  const status = str(state.status)?.toUpperCase() ?? null;
  const display = int(state.dis_state);
  if (status === null && display === null) return { updating: null, update_module: null };
  const updating = display === DIS_STATE_UPGRADING || (status !== null && !UPDATE_RESTING.test(status));
  return { updating, update_module: updating ? str(state.module) : null };
}

export function decodeStatus(p: JsonObject): PrinterStatus {
  const gcodeState = str(p.gcode_state);
  const state = GCODE_STATES.get(gcodeState ?? '') ?? 'unknown';
  const feed = decodeFeed(p);
  const stick = bool(p.sdcard);
  const chamber = num(p.chamber_temper);
  const amsStatus = nonNegativeInt(p.ams_status);
  const nozzleDiameter =
    positiveNum(p.nozzle_diameter) ?? positiveNum(at(p, 'device', 'nozzle', 'info', 0, 'diameter'));
  const detectedPlateId = str(at(p, 'device', 'plate', 'cur_id'));
  const { units, slots } = decodeUnits(p, feed);
  const holder = externalHolder(p);
  const external = externalSlot(holder, feed);
  const rawPosZ = num(at(p, 'device', 'toolhead', 'pos_z'));
  return {
    state,
    gcode_state: gcodeState,
    stage: int(p.stg_cur),
    fans: decodeFans(p),
    airduct_mode: int(at(p, 'device', 'airduct', 'modeCur')),
    ...decodeUpdate(p),
    print_error: int(p.print_error),
    hms: decodeHms(p.hms),
    detected_plate_id: detectedPlateId,
    detected_plate_type: plateTypeFromDetectedId(detectedPlateId),
    toolhead_z_mm: rawPosZ === null ? null : Math.round(rawPosZ * 10_000) / 10,
    homing: int(p.print_real_action) === 1,
    job: decodeJob(p, state),
    temperatures: {
      nozzle: temperature(
        p.nozzle_temper,
        p.nozzle_target_temper,
        at(p, 'device', 'extruder', 'info', 0, 'temp'),
      ),
      bed: temperature(p.bed_temper, p.bed_target_temper, at(p, 'device', 'bed', 'info', 'temp')),
      chamber: chamber === null ? null : { current: chamber, target: null },
    },
    ams: units,
    external_spool: decodeExternal(holder, feed),
    feed,
    usb_stick: stick,
    usb_stick_space: usbStickSpace(p, stick),
    door_open: hexBit(p.stat, DOOR_BIT),
    speed_level: decodeSpeedLevel(p.spd_lvl),
    chamber_light: decodeChamberLight(p.lights_report),
    ams_status: amsStatus,
    filament_changing: amsStatus !== null && amsStatus >> 8 === AMS_MAIN_FILAMENT_CHANGE,
    nozzle_diameter: nozzleDiameter,
    slots: external ? [...slots, external] : slots,
    unverified: {
      chamber_temperature: num(at(p, 'device', 'ctc', 'info', 'temp')),
    },
  };
}
