// Turns the merged MQTT state of the printer into the bridge's printer snapshot (`GET /api/printer`, contract in
// src/shared/printer.ts). Pure functions, no I/O. A stand-in until the bridge's real adapter exists (phase 1): it
// reads only what spike E needs well (AMS trays, external spool) and fills the rest as far as the report says.
//
// Two optional fields per filament position go beyond schema_version 1 – a proposal of spike E, see README:
//   filament_id    Bambu's filament id of the spool (`tray_info_idx`, e.g. `GFG97`); null when the printer has none
//   slicer_preset  the slicer preset a person chose for the spool; the printer never knows it, so always null here

import type {
  ExternalSpool,
  PrinterReading,
  PrinterSnapshot,
  PrinterStateName,
} from '../../src/shared/printer.ts';
import { isObject, mergeInto } from '../printer/status.ts';
import type { Json, JsonObject } from '../printer/status.ts';

/** What spike E adds to each filament position (optional fields, not in schema_version 1). */
export interface SlotProposal {
  filament_id: string | null;
  slicer_preset: string | null;
}

type Unit = PrinterSnapshot['ams'][number];
export type ProposedTray = Unit['trays'][number] & SlotProposal;
export type ProposedSnapshot = Omit<PrinterSnapshot, 'ams' | 'external_spool'> & {
  ams: (Omit<Unit, 'trays'> & { trays: ProposedTray[] })[];
  external_spool: (ExternalSpool & SlotProposal) | null;
};

export interface ConnectionInfo {
  reachable: boolean;
  since: string | null;
  lastReportAt: string | null;
}

const GCODE_STATES: Record<string, PrinterStateName> = {
  IDLE: 'idle',
  PREPARE: 'preparing',
  SLICING: 'preparing',
  RUNNING: 'printing',
  PAUSE: 'paused',
  FINISH: 'finished',
  FAILED: 'failed',
};

function num(value: Json | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    return Number(value);
  return null;
}

function str(value: Json | undefined): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function int(value: Json | undefined): number | null {
  const n = num(value);
  return n === null ? null : Math.round(n);
}

function clampPercent(value: number | null): number | null {
  return value === null ? null : Math.min(100, Math.max(0, Math.round(value)));
}

/** `RRGGBBAA` or `RRGGBB` from the printer -> `#RRGGBBAA` / `#RRGGBB`; null for empty or fully transparent black. */
export function colorHex(value: Json | undefined): string | null {
  const s = str(value)?.toUpperCase();
  if (!s || !/^[0-9A-F]{6}([0-9A-F]{2})?$/.test(s)) return null;
  if (s === '00000000') return null;
  return `#${s}`;
}

/** A tag UID of zeros means: no RFID tag read. Missing field: unknown. */
function bambuSpool(tray: JsonObject): boolean | null {
  const uid = str(tray.tag_uid);
  if (uid === null) return null;
  return !/^0+$/.test(uid);
}

/** One bit per slot, bit 0 = slot 0 (our reading of `tray_exist_bits`, see spike B's table). */
function existBit(bits: Json | undefined, index: number): boolean | null {
  const s = str(bits);
  if (s === null || !/^[0-9a-fA-F]+$/.test(s)) return null;
  return ((parseInt(s, 16) >> index) & 1) === 1;
}

function position(tray: JsonObject, present: boolean | null, inUse: boolean): ExternalSpool & SlotProposal {
  const material = str(tray.tray_type);
  const remain = num(tray.remain);
  return {
    present: present ?? (material !== null ? true : null),
    material,
    name: str(tray.tray_sub_brands),
    color_hex: material === null ? null : colorHex(tray.tray_color),
    remain_percent: remain === null || remain < 0 ? null : clampPercent(remain),
    bambu_spool: material === null ? null : bambuSpool(tray),
    in_use: inUse,
    filament_id: material === null ? null : str(tray.tray_info_idx),
    slicer_preset: null,
  };
}

function temperature(current: Json | undefined, target: Json | undefined, packed: Json | undefined) {
  const c = num(current);
  if (c !== null) return { current: c, target: num(target) };
  // Newer firmware packs target<<16 | current into one integer (inferred from one sample, see status.ts).
  const p = num(packed);
  if (p !== null && p >= 0) return { current: p & 0xffff, target: (p >>> 16) & 0xffff };
  return { current: null, target: null };
}

function at(obj: Json | undefined, ...keys: (string | number)[]): Json | undefined {
  let cur: Json | undefined = obj;
  for (const key of keys) {
    if (typeof key === 'number') cur = Array.isArray(cur) ? cur[key] : undefined;
    else cur = isObject(cur) ? cur[key] : undefined;
  }
  return cur;
}

/** The reading part of the snapshot from the merged report state (`{ print: {...} }`). */
export function readingFromReport(report: JsonObject, connection: ConnectionInfo): PrinterReading {
  const p: JsonObject = isObject(report.print) ? report.print : {};
  const ams: JsonObject = isObject(p.ams) ? p.ams : {};
  const trayNow = str(ams.tray_now);

  const units = (Array.isArray(ams.ams) ? ams.ams : []).filter(isObject).map((unit) => {
    const unitId = int(unit.id) ?? 0;
    const trays = (Array.isArray(unit.tray) ? unit.tray : []).filter(isObject).map((tray) => {
      const slot = int(tray.id) ?? 0;
      const global = unitId * 4 + slot;
      return {
        slot,
        ...position(tray, existBit(ams.tray_exist_bits, global), trayNow === String(global)),
      };
    });
    const humidity = num(unit.humidity_raw);
    return {
      id: unitId,
      humidity_percent: humidity === null ? null : Math.min(100, Math.max(0, humidity)),
      temperature: num(unit.temp),
      firmware: null,
      trays: trays.sort((a, b) => a.slot - b.slot),
    };
  });

  // P2S: `vir_slot` (a list or one object, id "255"); older printers: `vt_tray`.
  const virtual = Array.isArray(p.vir_slot)
    ? p.vir_slot.find(isObject)
    : isObject(p.vir_slot)
      ? p.vir_slot
      : undefined;
  const ext = virtual ?? (isObject(p.vt_tray) ? p.vt_tray : undefined);
  // tray_now 255 means nothing is loaded, 254 the external spool (OpenBambuAPI; not checked on the P2S yet).
  const extInUse = trayNow === '254';

  const gcodeState = str(p.gcode_state);
  const state: PrinterStateName = connection.reachable
    ? (GCODE_STATES[gcodeState ?? ''] ?? 'unknown')
    : 'unknown';
  const hasJob = gcodeState !== null && gcodeState !== 'IDLE';
  const chamber = num(p.chamber_temper);

  return {
    connection: {
      reachable: connection.reachable,
      since: connection.since,
      last_report_at: connection.lastReportAt,
    },
    state,
    job: hasJob
      ? {
          name: str(p.subtask_name),
          plate: null,
          progress_percent: clampPercent(num(p.mc_percent)),
          layer_current: int(p.layer_num),
          layer_total: int(p.total_layer_num),
          remaining_minutes: int(p.mc_remaining_time),
          started_at: null,
        }
      : null,
    temperatures: {
      nozzle: temperature(
        p.nozzle_temper,
        p.nozzle_target_temper,
        at(p, 'device', 'extruder', 'info', 0, 'temp'),
      ),
      bed: temperature(p.bed_temper, p.bed_target_temper, at(p, 'device', 'bed', 'info', 'temp')),
      chamber: chamber === null ? null : { current: chamber, target: null },
    },
    ams: units.sort((a, b) => a.id - b.id),
    external_spool: ext ? position(ext, null, extInUse) : null,
    firmware: { printer: null },
    usb_stick: typeof p.sdcard === 'boolean' ? p.sdcard : null,
    door_open: null,
  };
}

/** The whole snapshot. The stand-in owns no plate: it is always `unknown` since the start. */
export function snapshotFromReport(
  state: JsonObject,
  connection: ConnectionInfo,
  options: { now: Date; startedAt: Date; source: PrinterSnapshot['source'] },
): ProposedSnapshot {
  return {
    ...readingFromReport(state, connection),
    schema_version: 1,
    generated_at: options.now.toISOString(),
    source: options.source,
    plate: { state: 'unknown', since: options.startedAt.toISOString(), type: null },
  } as ProposedSnapshot;
}

/** A fixture file is a merged report (`{ "print": ... }`), an NDJSON recording of record.ts, or a ready snapshot. */
export type Fixture = { kind: 'report'; state: JsonObject } | { kind: 'snapshot'; snapshot: JsonObject };

export function parseFixture(text: string): Fixture {
  const trimmed = text.trim();
  try {
    const value = JSON.parse(trimmed) as Json;
    if (isObject(value)) {
      if (value.schema_version !== undefined && Array.isArray(value.ams))
        return { kind: 'snapshot', snapshot: value };
      if (isObject(value.print)) return { kind: 'report', state: value };
    }
  } catch {
    // not one JSON document: try NDJSON below
  }
  const state: JsonObject = {};
  let reports = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let record: Json;
    try {
      record = JSON.parse(line) as Json;
    } catch {
      continue;
    }
    if (!isObject(record) || typeof record.topic !== 'string' || !record.topic.endsWith('/report')) continue;
    if (!isObject(record.payload)) continue;
    mergeInto(state, record.payload);
    reports += 1;
  }
  if (reports === 0) {
    throw new Error('the fixture is neither a report ({"print": ...}), a snapshot nor an NDJSON recording');
  }
  return { kind: 'report', state };
}
