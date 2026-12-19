// Pure pre-flight check (AP-23): verifies every condition required before starting a job on the printer.
// No I/O, no clock, no database, no Hono.
//
// Checked invariants:
//   1. Printer reachable and idle / ready (`idle`, `finished`, `failed`)
//   2. Plate confirmed `clear` (the plate rule: nothing starts unless the plate is confirmed clear)
//   3. USB stick present (addition 2)
//   4. Printer model matches the file
//   5. Nozzle diameter matches the file
//   6. Plate type of the file matches the plate set on the bed (addition 20, B16)
//   7. Every used filament mapped cleanly by material and colour (not filament id) to a loaded AMS tray or the
//      external spool; anything ambiguous blocks and waits in the queue with a reason.
//
// 1-3 are of scope `moment` (can it start right now), 4-7 of scope `job` (does the job fit the printer). The phase
// `release` evaluates the job scope only, so a compatible job can be released while another one prints; the phase
// `start` evaluates everything, right before the start.

import type { ApiMessages } from '../../shared/i18n/api/index.ts';
import { normalizePlateType, plateTypeLabel, type PlateType } from '../../shared/plate.ts';
import type { AmsUnit, ExternalSpool, PrinterSnapshot, PrinterStateName } from '../../shared/printer.ts';
import type {
  ManualFilamentMapping,
  PreflightBlocker,
  PreflightPhase,
  PreflightResult,
  PreflightWarning,
} from '../../shared/preflight.ts';
import type { ParsedFilament } from '../../shared/threemf.ts';
import type { PlateState } from '../queue/machine.ts';
import { EXTERNAL_AMS_ID, type SlotDetail } from '../printer/model.ts';
import { mapFilaments, spoolIdKey, targetKey, type SpoolIds, type SpoolRemainingInfo } from './mapping.ts';
import { canonicalPrinterModel } from './models.ts';
import { countsIn, scopeBlocker, type UnscopedBlocker } from './scope.ts';

const READY_PRINTER_STATES = new Set<PrinterStateName>(['idle', 'finished', 'failed']);
const NOZZLE_EPSILON = 0.005;

export type PreflightFileInfo = {
  printer_model_id: string | null;
  printer_model: string | null;
  nozzle_diameter: number | null;
  plate_type: string | null;
  filaments: readonly ParsedFilament[];
};

export type PreflightPrinterInfo = {
  reachable: boolean;
  state: PrinterStateName;
  plate_state: PlateState;
  bed_plate_type: PlateType | null;
  usb_stick: boolean | null;
  printer_model: string | null;
  printer_model_id?: string | null;
  nozzle_diameter: number | null;
  ams: readonly AmsUnit[];
  external_spool: ExternalSpool | null;
  /** The spools' tag ids per slot (`spoolIdsOfSlots`), for the job's `preflight_fingerprint`; none without. */
  spool_ids?: SpoolIds;
};

export type PreflightInput = {
  file: PreflightFileInfo;
  printer: PreflightPrinterInfo;
  overrides?: readonly ManualFilamentMapping[];
  spools?: readonly SpoolRemainingInfo[];
};

export type PreflightOptions = {
  /** `release`: job-scope checks only (may the job be released?); `start` (default): every check. */
  phase?: PreflightPhase;
};

/** What `preflightPrinterFromSnapshot` reads: a snapshot, or a reading with the plate as the queue keeps it. */
export type PreflightSnapshot = Pick<
  PrinterSnapshot,
  'connection' | 'state' | 'usb_stick' | 'firmware' | 'nozzle_diameter' | 'ams' | 'external_spool'
> & { plate: Pick<PrinterSnapshot['plate'], 'state' | 'type'> };

/** Extracts `PreflightPrinterInfo` from a live `PrinterSnapshot` (with optional fallbacks when reports omit fields). */
export function preflightPrinterFromSnapshot(
  snapshot: PreflightSnapshot,
  fallbacks: { printer_model?: string | null; nozzle_diameter?: number | null } = {},
): PreflightPrinterInfo {
  const otaProduct = snapshot.firmware.modules?.find((m) => m.name === 'ota')?.product ?? null;
  return {
    reachable: snapshot.connection.reachable,
    state: snapshot.state,
    plate_state: snapshot.plate.state,
    bed_plate_type: snapshot.plate.type,
    usb_stick: snapshot.usb_stick,
    printer_model: otaProduct ?? fallbacks.printer_model ?? null,
    nozzle_diameter: snapshot.nozzle_diameter ?? fallbacks.nozzle_diameter ?? null,
    ams: snapshot.ams,
    external_spool: snapshot.external_spool,
  };
}

/** What `spoolIdsOfSlots` reads of a slot. */
export type SpoolIdSlot = Pick<SlotDetail, 'ams_id' | 'tray_id' | 'present' | 'tray_uuid'>;

/**
 * The tag id of the spool in each slot from the slot details of the printer's reports (the state store, the
 * simulation): a slot known to be empty has none. The ids stay inside the bridge (`SpoolIds`).
 */
export function spoolIdsOfSlots(slots: readonly SpoolIdSlot[] | null | undefined): SpoolIds {
  const ids = new Map<string, string>();
  for (const slot of slots ?? []) {
    if (slot.tray_uuid === null || slot.present === false) continue;
    const target =
      slot.ams_id === EXTERNAL_AMS_ID
        ? ({ kind: 'external' } as const)
        : ({ kind: 'ams', unit: slot.ams_id, slot: slot.tray_id } as const);
    ids.set(spoolIdKey(target), slot.tray_uuid);
  }
  return ids;
}

/** Whether the snapshot names a printer model the pre-flight can resolve (the answer to `get_version`). */
export function preflightKnowsPrinterModel(snapshot: PreflightSnapshot): boolean {
  const printer = preflightPrinterFromSnapshot(snapshot);
  return canonicalPrinterModel(printer.printer_model_id ?? null, printer.printer_model) !== null;
}

/**
 * Stable fingerprint of the inputs that affect release pre-flight (phase `release`): plate type, printer model,
 * nozzle diameter, AMS trays and external spool (present, material, colour, filament id), the spools' tag ids
 * (`spoolIds`: the result keeps them for the job's `preflight_fingerprint`, so a tag that arrives a report after
 * the contents must bring a re-check too) and what the copy says is left on them (`spools`: it changes with a
 * booking, a weighing or an assignment, not with a status report, so the low-filament warning follows it). Unrelated
 * fields (temperatures, progress, `in_use`, `remain_percent`, `plate.state`, `usb_stick`, `gcode_state`) are
 * excluded so routine status reports do not trigger re-checks: a Bambu spool's estimate follows the next re-check.
 */
export function preflightInputFingerprint(
  snapshot: PreflightSnapshot,
  spoolIds: SpoolIds,
  spools: readonly SpoolRemainingInfo[] = [],
): string {
  const printerModel = snapshot.firmware.modules?.find((m) => m.name === 'ota')?.product ?? null;
  const ams = [...snapshot.ams]
    .sort((a, b) => a.id - b.id)
    .map((unit) => ({
      id: unit.id,
      trays: [...unit.trays]
        .sort((a, b) => a.slot - b.slot)
        .map((tray) => ({
          slot: tray.slot,
          present: tray.present,
          material: tray.material,
          color_hex: tray.color_hex,
          filament_id: tray.filament_id ?? null,
        })),
    }));
  const ext = snapshot.external_spool;
  const externalSpool = ext
    ? {
        present: ext.present,
        material: ext.material,
        color_hex: ext.color_hex,
        filament_id: ext.filament_id ?? null,
      }
    : null;
  return JSON.stringify({
    plate_type: snapshot.plate.type,
    printer_model: printerModel,
    nozzle_diameter: snapshot.nozzle_diameter ?? null,
    ams,
    external_spool: externalSpool,
    spool_ids: [...spoolIds].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    spools: spools
      .map((spool): [string, number] => [targetKey(spool.target), spool.remaining_grams])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  });
}

/**
 * Runs the pre-flight checks of a phase and produces the proposed (or overridden) AMS / external-spool mapping.
 * Every blocker and warning carries its scope; phase `release` leaves out those of scope `moment`.
 */
export function runPreflight(
  { file, printer, overrides, spools }: PreflightInput,
  { phase = 'start' }: PreflightOptions = {},
): PreflightResult {
  const blockers: UnscopedBlocker[] = [];

  // 1. Printer reachable and idle/ready
  if (!printer.reachable) {
    blockers.push({ code: 'printer_unreachable' });
  } else if (printer.state === 'unknown') {
    blockers.push({ code: 'printer_state_unknown' });
  } else if (!READY_PRINTER_STATES.has(printer.state)) {
    blockers.push({ code: 'printer_busy', actual: printer.state });
  }

  // 2. Plate confirmed clear (the plate safety rule)
  if (printer.plate_state === 'unknown') {
    blockers.push({ code: 'plate_not_confirmed' });
  } else if (printer.plate_state === 'occupied') {
    blockers.push({ code: 'plate_occupied' });
  }

  // 3. USB stick present (addition 2)
  if (printer.usb_stick === false) {
    blockers.push({ code: 'usb_stick_missing' });
  } else if (printer.usb_stick === null) {
    blockers.push({ code: 'usb_stick_unknown' });
  }

  // 4. Printer model match
  const fileModel = canonicalPrinterModel(file.printer_model_id, file.printer_model);
  const printerModel = canonicalPrinterModel(printer.printer_model_id ?? null, printer.printer_model);
  if (!fileModel) {
    blockers.push({ code: 'printer_model_unknown_in_file' });
  } else if (!printerModel) {
    blockers.push({ code: 'printer_model_unknown_on_printer' });
  } else if (fileModel.key !== printerModel.key) {
    blockers.push({
      code: 'printer_model_mismatch',
      expected: fileModel.label,
      actual: printerModel.label,
    });
  }

  // 5. Nozzle diameter match
  if (file.nozzle_diameter === null) {
    blockers.push({ code: 'nozzle_unknown_in_file' });
  } else if (printer.nozzle_diameter === null) {
    blockers.push({ code: 'nozzle_unknown_on_printer' });
  } else if (Math.abs(file.nozzle_diameter - printer.nozzle_diameter) >= NOZZLE_EPSILON) {
    blockers.push({
      code: 'nozzle_mismatch',
      expected: String(file.nozzle_diameter),
      actual: String(printer.nozzle_diameter),
    });
  }

  // 6. Plate type on the bed vs plate type of the file (addition 20, B16)
  const filePlateType = normalizePlateType(file.plate_type);
  if (printer.bed_plate_type === null) {
    blockers.push({ code: 'bed_plate_type_unset' });
  } else if (filePlateType === null) {
    blockers.push({ code: 'file_plate_type_unknown' });
  } else if (filePlateType !== printer.bed_plate_type) {
    blockers.push({
      code: 'plate_type_mismatch',
      expected: filePlateType,
      actual: printer.bed_plate_type,
    });
  }

  // 7. Filament & AMS / external-spool mapping
  const mapping = mapFilaments({
    filaments: file.filaments,
    ams: printer.ams,
    external_spool: printer.external_spool,
    overrides,
    spools,
    spool_ids: printer.spool_ids,
  });

  const scoped = [...blockers.map(scopeBlocker), ...mapping.blockers].filter((b) => countsIn(phase, b));
  return {
    phase,
    status: scoped.length === 0 ? 'passed' : 'blocked',
    blockers: scoped,
    warnings: mapping.warnings.filter((w) => countsIn(phase, w)),
    filaments: mapping.entries,
    // Keep the ready-to-send print_mapping whenever filament mapping succeeded, so the UI can show it even while
    // e.g. the plate still awaits confirmation. Only a `passed` result may be sent to the printer.
    print_mapping: mapping.print_mapping,
  };
}

/** Formats a `PreflightBlocker` into a human-readable message in the requested language (`en` or `de`). */
export function formatPreflightBlocker(blocker: PreflightBlocker, m: ApiMessages): string {
  const t = m.preflight.blockers;
  switch (blocker.code) {
    case 'printer_model_mismatch':
      return t.printer_model_mismatch(blocker.expected ?? '?', blocker.actual ?? '?');
    case 'nozzle_mismatch':
      return t.nozzle_mismatch(blocker.expected ?? '?', blocker.actual ?? '?');
    case 'plate_type_mismatch':
      return t.plate_type_mismatch(
        plateTypeLabel(blocker.expected ?? '?'),
        plateTypeLabel(blocker.actual ?? '?'),
      );
    case 'filament_no_matching_material':
      return t.filament_no_matching_material(String(blocker.filament_id ?? '?'), blocker.expected ?? '?');
    case 'filament_ambiguous':
      return t.filament_ambiguous(String(blocker.filament_id ?? '?'), blocker.expected ?? '?');
    case 'filament_material_mismatch':
      return t.filament_material_mismatch(
        String(blocker.filament_id ?? '?'),
        blocker.expected ?? '?',
        blocker.actual ?? '?',
      );
    case 'filament_target_empty':
      return t.filament_target_empty(String(blocker.filament_id ?? '?'));
    case 'ams_reading':
      return t.ams_reading(String(blocker.filament_id ?? '?'));
    default:
      return t[blocker.code];
  }
}

/** Formats a `PreflightWarning` into a human-readable message in the requested language (`en` or `de`). */
export function formatPreflightWarning(warning: PreflightWarning, m: ApiMessages): string {
  const t = m.preflight.warnings;
  switch (warning.code) {
    case 'color_mismatch':
      return t.color_mismatch(
        String(warning.filament_id ?? '?'),
        warning.expected ?? '?',
        warning.actual ?? '?',
      );
    case 'color_unknown':
      return t.color_unknown(String(warning.filament_id ?? '?'), warning.expected ?? '?');
    case 'low_filament':
      return t.low_filament(String(warning.required_grams ?? '?'), String(warning.remaining_grams ?? '?'));
    case 'external_spool_unverified':
      return t.external_spool_unverified;
    case 'external_spool_loaded':
      return t.external_spool_loaded;
    case 'override_filament_not_used':
      return t.override_filament_not_used(String(warning.filament_id ?? '?'));
  }
}
