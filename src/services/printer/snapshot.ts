// Puts the printer snapshot together: the reading of a state source, the plate as the queue keeps it, and the
// envelope (contract version, time, source). The plate comes from the queue, never from the source: only the queue
// decides what the plate is (docs/QUEUE.md).
//
// Texts (AP-43): the source knows the codes of the HMS entries and `print_error`; the snapshot adds what they mean
// from the HMS catalogue, in the language of its reader (the request's `Accept-Language`, on the live WebSocket the
// language of the ticket request), else in the default language of the instance. The same for the stage and the air
// duct's mode, from the API catalogs: an unknown number keeps its number in the text.
//
// The OrcaSlicer preset per slot (AP-37, `slicer_preset`): the source knows what the printer reports, the slot
// assignment which spool of the app sits where; the snapshot adds the preset name of that spool to each AMS tray and
// to the external spool, `null` where there is none. Nothing else of the spool copy enters the snapshot.

import { isoNow } from '../../lib/time.ts';
import { API_MESSAGES } from '../../shared/i18n/api/index.ts';
import type { Language } from '../../shared/i18n/core.ts';
import {
  PRINTER_SNAPSHOT_VERSION,
  type AirductMode,
  type AirductModeName,
  type PlateInfo,
  type PrinterSnapshot,
  type PrinterPhase,
  type PrinterStage,
  type PrinterStageName,
} from '../../shared/printer.ts';
import { createHmsCatalogue, type HmsCatalogue } from '../hms/catalogue.ts';
import { spoolIdsOfSlots, type SpoolIdSlot } from '../preflight/check.ts';
import type { SpoolIds, SpoolRemainingInfo } from '../preflight/mapping.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID, stagePhase } from './model.ts';
import type { PrinterStateSource } from './source.ts';

/** The OrcaSlicer preset name of the spool assigned to a slot, `null` for none. */
export type SlicerPresetLookup = (amsId: number, trayId: number) => string | null;

/** The stage in words; every named stage has a text in every language (a missing one is a type error). */
export function stageLabel(stage: PrinterStage, language: Language): string {
  const texts = API_MESSAGES[language].printer;
  const named: Record<Exclude<PrinterStageName, 'unknown'>, string> = texts.stages;
  return stage.name === 'unknown' ? texts.unknownStage(stage.code) : named[stage.name];
}

/** The phase in words. */
export function phaseLabel(phase: PrinterPhase, language: Language): string {
  return API_MESSAGES[language].printer.phases[phase];
}

/** The air duct's mode in words. */
export function airductModeLabel(mode: AirductMode, language: Language): string {
  const texts = API_MESSAGES[language].printer;
  const named: Record<Exclude<AirductModeName, 'unknown'>, string> = texts.airductModes;
  return mode.name === 'unknown' ? texts.unknownAirductMode(mode.code) : named[mode.name];
}

export type PrinterService = {
  /** The snapshot, its texts in `language` (default: the instance's default language). */
  snapshot(language?: Language): PrinterSnapshot;
  /**
   * The tag ids of the spools in the slots, for the release pre-flight; inside the bridge only, never in the
   * snapshot (which the slicer's key reads).
   */
  spoolIds(): SpoolIds;
  /**
   * What is left on the spools in the slots (the slot assignment's `spoolRemaining`), for the pre-flight's
   * low-filament warning; inside the bridge only.
   */
  spools(): readonly SpoolRemainingInfo[];
};

export type PrinterServiceDeps = {
  source: PrinterStateSource;
  /** The plate as the queue keeps it. */
  plate: () => PlateInfo;
  now?: () => string;
  /** What the printer's codes mean; our own texts alone unless given. */
  hms?: HmsCatalogue;
  /** The language of a snapshot asked for without one. */
  defaultLanguage?: Language;
  /** The slot details of the printer's reports (the slot source), for the spools' tag ids; none without. */
  slots?: () => readonly SpoolIdSlot[] | null | undefined;
  /** The preset names of the spools in the slots now (the slot assignment's `slicerPresets`); none unless given. */
  slicerPresets?: () => SlicerPresetLookup;
  /** What is left on the spools in the slots now (the slot assignment's `spoolRemaining`); none unless given. */
  spoolRemaining?: () => readonly SpoolRemainingInfo[];
};

export function createPrinterService({
  source,
  plate,
  now = isoNow,
  hms = createHmsCatalogue(),
  defaultLanguage = 'en',
  slots = () => null,
  slicerPresets = () => () => null,
  spoolRemaining = () => [],
}: PrinterServiceDeps): PrinterService {
  return {
    spoolIds: () => spoolIdsOfSlots(slots()),
    spools: () => spoolRemaining(),
    snapshot: (language = defaultLanguage) => {
      const reading = source.current();
      const preset = slicerPresets();
      return {
        schema_version: PRINTER_SNAPSHOT_VERSION,
        generated_at: now(),
        source: source.kind,
        ...reading,
        // An empty position never carries a name, whatever the assignment says. The external holder has no sensor:
        // `present` is true only while it feeds, so only a holder known empty is one.
        ams: reading.ams.map((unit) => ({
          ...unit,
          trays: unit.trays.map((tray) => ({
            ...tray,
            slicer_preset: tray.present ? preset(unit.id, tray.slot) : null,
          })),
        })),
        external_spool: reading.external_spool
          ? {
              ...reading.external_spool,
              slicer_preset:
                reading.external_spool.present === false ? null : preset(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID),
            }
          : null,
        plate: plate(),
        hms: (reading.hms ?? []).map((entry) => ({ ...entry, message: hms.hms(entry.code, language) })),
        print_error_message: reading.print_error ? hms.printError(reading.print_error, language) : null,
        stage: reading.stage
          ? (() => {
              const phase = stagePhase(reading.stage, reading.state);
              return {
                ...reading.stage,
                phase,
                phase_label: phaseLabel(phase, language),
                label: stageLabel(reading.stage, language),
              };
            })()
          : null,
        airduct_mode: reading.airduct_mode
          ? { ...reading.airduct_mode, label: airductModeLabel(reading.airduct_mode, language) }
          : null,
      };
    },
  };
}
