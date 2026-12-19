// The spools in the AMS slots and the external holder (AP-33): which spool of the app sits where, putting a spool
// into a slot (writing the slot and selecting its K profile through the control service), forgetting one, and the
// watcher that ends assignments the printer's reports contradict and assigns original Bambu spools by their spool
// ID. Kept in SQLite (`slot_assignment`), so it survives a restart. No Hono.
//
// Rules (docs/ARCHITECTURE.md, "AMS slots and spool assignment"):
//   - A spool sits in one slot at most: assigning it elsewhere moves it.
//   - A slot with an original Bambu spool is never written; it takes only the spool of the copy with its spool ID.
//   - Any other slot is written first (`writeSlot`: confirmed by a report) and assigned only once that succeeded;
//     a K profile that could not be selected does not undo it.
//   - Forgetting an assignment sends nothing to the printer.
//   - The load window after an NFC scan (../spool-load/) assigns through `assign` too, with the source `scan`: the
//     same rules, the same write.
//   - The feed check and the re-read of an AMS slot go through the control service (`checkSlotFeed`, `rereadSlot`).
//     A re-read is the way out for an unverified slot: the watcher sees its read states like those of a push, so the
//     slot is verified, an original Bambu spool the copy knows is assigned by its spool ID, and any other slot keeps
//     its assignment (released only by the rules below). A confirmed re-read verifies the slot even if a report of
//     it was missed (the simulation is polled), and the watcher looks at the latest report once more before the
//     answer, so that the answer shows the assignment.
//   - The watcher acts on fresh reports only (`rules.ts`), and keeps in memory which slots the AMS has not read
//     since they were seen empty (`unverified`).
//   - Read-only (the replay of a recording): no watcher, and no assignment changes through the API (503).
//   - Before a print starts, the control service selects the K profiles of the used slots again
//     (`assignedProfiles`): every slot with a spool the bridge wrote, never one with an original Bambu spool.
//   - The spool shown in a slot is the copy's: every assignment refreshes the copy (the spool may have been weighed
//     or changed in the app since the last refresh), and every change of the copy sends the list again (event
//     `null`), so that the panel shows the app's values without waiting for the next assignment.

import { conflict, notFound, unavailable } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import type {
  Slot,
  SlotAssignResult,
  SlotEvent,
  SlotFeedCheckResult,
  SlotFreshness,
  SlotList,
  SlotParam,
  SlotReleaseReason,
  SlotRereadResult,
} from '../../shared/slots.ts';
import type { Spool } from '../../shared/spools.ts';
import type { Database } from '../../db/database.ts';
import { validateAmsSlotAddress, validateSlotAddress } from '../printer/commands.ts';
import { findSlot, slotsAwaitedError, type PrinterControlService } from '../printer/control.ts';
import type { AssignedSlotProfile } from '../printer/kprofile.ts';
import { normalizeMaterial, type SpoolRemainingInfo } from '../preflight/mapping.ts';
import { EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID, type SlotDetail } from '../printer/model.ts';
import type { SlicerPresetLookup } from '../printer/snapshot.ts';
import type { SpoolService } from '../spools/service.ts';
import { bambuSpoolIdOf, releaseReason, verificationOf } from './rules.ts';
import { slotSettingOfSpool } from './setting.ts';
import type { SlotObservation, SlotSource } from './source.ts';
import { createSlotAssignmentStore, type AssignmentRow } from './store.ts';

/** `event` is `null` when only the spools of the copy changed, not an assignment. */
export type SlotListener = (event: SlotEvent | null, list: SlotList) => void;

export interface SlotService {
  /** Every slot the printer reports and the external holder, with its assignment and spool. */
  list(): SlotList;
  /**
   * Puts a spool of the copy into a slot (see the rules above). `source` says how a written slot's assignment is
   * kept: `manual` (the default) or `scan` (the load window after an NFC scan); a slot with an original Bambu spool
   * is always kept as `bambu`.
   */
  assign(
    slot: SlotParam,
    spoolId: number,
    options?: { source?: 'manual' | 'scan' },
  ): Promise<SlotAssignResult>;
  /** Forgets the assignment of a slot; nothing is sent to the printer. */
  release(slot: SlotParam): Slot;
  /** The feed check of an AMS slot (`ams_select_slot`), with the slot afterwards. */
  checkFeed(slot: SlotParam): Promise<SlotFeedCheckResult>;
  /** Reads an AMS slot's spool again (`ams_get_rfid`), with the slot afterwards (see the rules above). */
  reread(slot: SlotParam): Promise<SlotRereadResult>;
  /**
   * The slots holding a spool the bridge wrote – never an original Bambu spool, whose profile the printer manages –
   * with the K profile it chose last and the filament ID it writes for the spool: the start checks those slots.
   * Empty for the replay.
   */
  assignedProfiles(): AssignedSlotProfile[];
  /**
   * Keeps the K profile the start chose again for a slot with a spool the bridge wrote, so that the next start finds
   * it (and sends nothing), with the nozzle diameter (mm) it was chosen for – a later nozzle change is noticed by it.
   * Nothing for another slot or the replay.
   */
  keepKProfile(
    address: { amsId: number; trayId: number },
    caliIdx: number,
    nozzleDiameter: number | null,
  ): void;
  /** Starts the watcher on the printer's reports. */
  start(): void;
  stop(): void;
  /** Every change of an assignment, with the list afterwards; while started, also every change of the copy. */
  subscribe(listener: SlotListener): () => void;
  /**
   * The OrcaSlicer preset names of the spools in the slots now, for the printer snapshot: per slot the
   * `slicer_preset` of the assigned spool's copy. `null` for a slot without an assignment, an AMS slot the latest
   * report does not show occupied (the external holder: one known empty), a spool whose material is not the one
   * the slot reports (or either is unknown), a spool without a name, whenever the slot values are not fresh
   * (`freshness()`: an old name could belong to a spool that left meanwhile), and always in the replay (its slots
   * are no printer's now). Only the name leaves the copy.
   */
  slicerPresets(): SlicerPresetLookup;
  /**
   * What is left on the spools in the slots now, for the pre-flight's low-filament warning: per slot the
   * `quantity_g` of the assigned spool's copy, by the same rules as `slicerPresets` (an occupied slot reporting the
   * spool's material, fresh slot values, never in the replay). A spool with 0 g or less is left out: the app gives a
   * spool entered without any weight 0 g, and an empty spool is not loaded, so on a loaded spool it means unknown.
   */
  spoolRemaining(): SpoolRemainingInfo[];
  /** Whether the slot values are the printer's right now, and if not why and since when; `list()` carries the same. */
  freshness(): SlotFreshness;
}

export type SlotServiceOptions = {
  db: Database;
  source: SlotSource;
  control: PrinterControlService;
  spools: SpoolService;
  log: Logger;
  now?: () => Date;
  /** The replay of a recording: its slots are no printer's now. No watcher; `assign` and `release` answer 503. */
  readOnly?: boolean;
};

/** The filament ID the bridge wrote for a spool (`slotSettingOfSpool`); `null` for one it cannot write or not know. */
function filamentIdOf(spool: Spool | null): string | null {
  if (!spool) return null;
  try {
    return slotSettingOfSpool(spool).tray_info_idx;
  } catch {
    return null;
  }
}

const isExternal = (amsId: number, trayId: number) =>
  amsId === EXTERNAL_AMS_ID && trayId === EXTERNAL_TRAY_ID;
const key = (amsId: number, trayId: number) => `${amsId}/${trayId}`;

export function createSlotService(options: SlotServiceOptions): SlotService {
  const { db, source, control, spools, log } = options;
  const now = options.now ?? (() => new Date());
  const store = createSlotAssignmentStore(db);
  const listeners = new Set<SlotListener>();
  let unsubscribe: (() => void) | null = null;
  let unsubscribeSpools: (() => void) | null = null;
  /** The last watcher run failed: the next failure is not logged again. */
  let failing = false;
  /** Slots seen empty that have not shown a read state since: their values may be the spool's before. */
  const unverified = new Set<string>();

  function requireWritable(): void {
    if (options.readOnly) throw unavailable((m) => m.slots.readOnly);
  }

  function viewOf(
    amsId: number,
    trayId: number,
    slot: SlotDetail | undefined,
    row: AssignmentRow | null,
  ): Slot {
    const uuid = slot?.bambu === true ? slot.tray_uuid : null;
    // A Bambu spool's fill level as the AMS estimates it; -1 while it estimates, meaningless for any other spool.
    const remain =
      slot?.bambu === true && slot.remain !== null && slot.remain >= 0 ? Math.min(100, slot.remain) : null;
    const notRead = unverified.has(key(amsId, trayId));
    return {
      ams_id: amsId,
      tray_id: trayId,
      external: isExternal(amsId, trayId),
      present: slot?.present ?? null,
      state: slot?.state ?? null,
      in_use: slot?.in_use ?? false,
      reported: slot
        ? {
            tray_type: slot.tray_type,
            tray_info_idx: slot.tray_info_idx,
            color_hex: slot.tray_color === null ? null : `#${slot.tray_color}`,
            nozzle_temp_min: slot.nozzle_temp_min,
            nozzle_temp_max: slot.nozzle_temp_max,
            cali_idx: slot.cali_idx,
            bambu: slot.bambu,
            tray_uuid: slot.tray_uuid,
            remain_percent: remain,
          }
        : null,
      assignment: row
        ? {
            spool_id: row.spool_id,
            source: row.source,
            assigned_at: row.assigned_at,
            cali_idx: row.cali_idx,
          }
        : null,
      spool: row ? spools.find(row.spool_id) : null,
      unverified: notRead,
      unknown_bambu_spool:
        uuid !== null &&
        !notRead &&
        slot?.present !== false &&
        row === null &&
        spools.findByTrayUuid(uuid) === null,
    };
  }

  /**
   * The assigned spools whose copy may speak for their slot now (`slicerPresets`, `spoolRemaining`): none in the
   * replay or while the slot values are not fresh (an old value could belong to a spool that left meanwhile).
   */
  function spoolsInSlots(): { row: AssignmentRow; spool: Spool }[] {
    if (options.readOnly) return [];
    const observation = source.current();
    if (!observation || !freshnessOf(observation).fresh) return [];
    const found: { row: AssignmentRow; spool: Spool }[] = [];
    for (const row of store.all()) {
      const slot = findSlot(observation.slots, { amsId: row.ams_id, trayId: row.tray_id });
      // An AMS slot must be reported occupied. The external holder has no sensor (present only while it feeds,
      // else unknown) and its assignment is never released by a report: only a holder known empty has no spool.
      const empty = isExternal(row.ams_id, row.tray_id) ? slot?.present === false : slot?.present !== true;
      if (empty || !slot) continue;
      const spool = spools.find(row.spool_id);
      if (!spool) continue;
      // The slot must report the spool's material, as the pre-flight compares them: a stale assignment (above all
      // the holder's, which no report ends) must not hand on a preset or a weight of another material.
      const material = normalizeMaterial(spool.material);
      if (material === null || material !== normalizeMaterial(slot.tray_type)) continue;
      found.push({ row, spool });
    }
    return found;
  }

  /** Whether the slot values of an observation are the printer's now, as the API says it. */
  function freshnessOf(observation: SlotObservation | null): SlotFreshness {
    if (!observation) return { fresh: false, stale_since: null, stale_reason: 'no_report' };
    if (observation.fresh) return { fresh: true, stale_since: null, stale_reason: null };
    return {
      fresh: false,
      stale_since: observation.staleSince ?? null,
      stale_reason: observation.staleReason ?? 'printer_unreachable',
    };
  }

  function list(): SlotList {
    const observation = source.current();
    const observed = observation?.slots ?? [];
    const rows = new Map(store.all().map((row) => [key(row.ams_id, row.tray_id), row]));
    const addresses = new Map<string, { amsId: number; trayId: number }>();
    for (const slot of observed)
      addresses.set(key(slot.ams_id, slot.tray_id), { amsId: slot.ams_id, trayId: slot.tray_id });
    for (const row of rows.values())
      addresses.set(key(row.ams_id, row.tray_id), { amsId: row.ams_id, trayId: row.tray_id });
    addresses.set(key(EXTERNAL_AMS_ID, EXTERNAL_TRAY_ID), {
      amsId: EXTERNAL_AMS_ID,
      trayId: EXTERNAL_TRAY_ID,
    });
    const ordered = [...addresses.values()].sort((a, b) => a.amsId - b.amsId || a.trayId - b.trayId);
    return {
      slots: ordered.map(({ amsId, trayId }) =>
        viewOf(amsId, trayId, findSlot(observed, { amsId, trayId }), rows.get(key(amsId, trayId)) ?? null),
      ),
      ...freshnessOf(observation),
    };
  }

  function emit(event: SlotEvent | null): void {
    if (listeners.size === 0) return;
    const after = list();
    for (const listener of [...listeners]) {
      try {
        listener(event, after);
      } catch (err) {
        log.error('A listener of the slot assignment failed', { err });
      }
    }
  }

  function noteReleased(row: AssignmentRow, reason: SlotReleaseReason): void {
    log.info('Released the spool of a slot', {
      ams_id: row.ams_id,
      tray_id: row.tray_id,
      spool_id: row.spool_id,
      reason,
    });
    emit({
      kind: 'released',
      ams_id: row.ams_id,
      tray_id: row.tray_id,
      spool_id: row.spool_id,
      source: null,
      reason,
    });
  }

  function put(row: AssignmentRow): void {
    const { moved, replaced } = store.put(row);
    if (moved) noteReleased(moved, 'moved');
    if (replaced) noteReleased(replaced, 'replaced');
    log.info('Assigned a spool to a slot', {
      ams_id: row.ams_id,
      tray_id: row.tray_id,
      spool_id: row.spool_id,
      source: row.source,
    });
    emit({
      kind: 'assigned',
      ams_id: row.ams_id,
      tray_id: row.tray_id,
      spool_id: row.spool_id,
      source: row.source,
      reason: null,
    });
    refreshSpools();
  }

  /**
   * Refreshes the copy after an assignment, in the background: the spool may have been weighed or changed in the app
   * since the last refresh, and the slot would show its old values until the next one (to-do
   * `spool-copy-stale-weight`). The copy's change sends the list again. A refresh under way may have read its list
   * before the change, so one more follows it; a failed one keeps the copy and is logged by the spool service.
   */
  function refreshSpools(): void {
    if (options.readOnly || !spools.state().configured) return;
    spools.refresh({ after: true }).catch(() => undefined);
  }

  function currentView(amsId: number, trayId: number): Slot {
    const observed = source.current()?.slots ?? [];
    return viewOf(amsId, trayId, findSlot(observed, { amsId, trayId }), store.get(amsId, trayId));
  }

  /** The watcher: one fresh report. */
  function observe(observation: SlotObservation): void {
    if (!observation.fresh) return;
    try {
      for (const slot of observation.slots) {
        const verification = verificationOf(slot);
        if (verification === 'emptied') unverified.add(key(slot.ams_id, slot.tray_id));
        if (verification === 'read') unverified.delete(key(slot.ams_id, slot.tray_id));
      }
      for (const row of store.all()) {
        const reason = releaseReason(
          row,
          findSlot(observation.slots, { amsId: row.ams_id, trayId: row.tray_id }),
        );
        if (reason && store.remove(row.ams_id, row.tray_id)) noteReleased(row, reason);
      }
      for (const slot of observation.slots) {
        const uuid = bambuSpoolIdOf(slot);
        if (uuid === null || unverified.has(key(slot.ams_id, slot.tray_id))) continue;
        if (store.get(slot.ams_id, slot.tray_id)) continue;
        const spool = spools.findByTrayUuid(uuid);
        if (!spool) continue;
        // Still shown in the slot it sits in (a report between pulling and pushing): it stays there for now.
        const holder = store.all().find((row) => row.spool_id === spool.id);
        const holderSlot =
          holder && findSlot(observation.slots, { amsId: holder.ams_id, trayId: holder.tray_id });
        if (holderSlot && bambuSpoolIdOf(holderSlot) === uuid) continue;
        put({
          ams_id: slot.ams_id,
          tray_id: slot.tray_id,
          spool_id: spool.id,
          source: 'bambu',
          tray_uuid: uuid,
          assigned_at: isoNow(now()),
          cali_idx: null,
          cali_nozzle: null,
        });
      }
      failing = false;
    } catch (err) {
      if (!failing) log.error('The slot assignment could not take a printer report', { err });
      failing = true;
    }
  }

  return {
    list,

    async assign({ ams_id: amsId, tray_id: trayId }, spoolId, { source: writtenAs = 'manual' } = {}) {
      requireWritable();
      validateSlotAddress({ amsId, trayId });
      const observation = source.current();
      if (!observation?.fresh) {
        // Connected and reporting, but the slots have not been said since the connect: its own text.
        if (observation?.staleReason === 'awaiting_slots') throw slotsAwaitedError();
        throw unavailable((m) => m.slots.printerUnknown);
      }
      const slot = findSlot(observation.slots, { amsId, trayId });
      if (!slot) throw notFound((m) => m.slots.unknownSlot(amsId, trayId));
      if (!spools.state().configured) throw unavailable((m) => m.spools.off);
      const spool = spools.find(spoolId);
      if (!spool) throw notFound((m) => m.spools.notFound(spoolId));

      if (slot.bambu === true) {
        // A slot filled again without a read may still show the spool before it (`unverified`): its spool ID proves
        // nothing until the tag is read again.
        if (unverified.has(key(amsId, trayId))) throw conflict((m) => m.slots.bambuUnverified);
        // An original Bambu spool: never written, only recognised by its spool ID.
        if (slot.tray_uuid === null || spool.bambu_tray_uuid !== slot.tray_uuid) {
          throw conflict((m) => m.slots.bambuMismatch);
        }
        put({
          ams_id: amsId,
          tray_id: trayId,
          spool_id: spool.id,
          source: 'bambu',
          tray_uuid: slot.tray_uuid,
          assigned_at: isoNow(now()),
          cali_idx: null,
          cali_nozzle: null,
        });
        return { slot: currentView(amsId, trayId), k_profile: null };
      }

      // An original Bambu spool in an AMS slot is the AMS's to recognise: assigned by hand there, the watcher would
      // take it back to the slot that shows its spool ID. Only the external holder, which has no reader, takes it.
      if (spool.bambu_tray_uuid !== null && !isExternal(amsId, trayId)) {
        throw conflict((m) => m.slots.bambuSpoolElsewhere);
      }

      const setting = slotSettingOfSpool(spool);
      const written = await control.writeSlot({ amsId, trayId, setting });
      // The choice and the nozzle it was made for are kept together: no choice (a failure), no nozzle.
      const chosen = written.k_profile.status !== 'failed' && written.k_profile.cali_idx !== null;
      put({
        ams_id: amsId,
        tray_id: trayId,
        spool_id: spool.id,
        source: writtenAs,
        tray_uuid: null,
        assigned_at: isoNow(now()),
        cali_idx: written.k_profile.status === 'failed' ? null : written.k_profile.cali_idx,
        cali_nozzle: chosen ? written.nozzle_diameter : null,
      });
      return { slot: currentView(amsId, trayId), k_profile: written.k_profile };
    },

    release({ ams_id: amsId, tray_id: trayId }) {
      requireWritable();
      validateSlotAddress({ amsId, trayId });
      const row = store.remove(amsId, trayId);
      if (row) noteReleased(row, 'released');
      const known =
        row !== null ||
        isExternal(amsId, trayId) ||
        findSlot(source.current()?.slots ?? [], { amsId, trayId }) !== undefined;
      if (!known) throw notFound((m) => m.slots.unknownSlot(amsId, trayId));
      return currentView(amsId, trayId);
    },

    async checkFeed({ ams_id: amsId, tray_id: trayId }) {
      validateAmsSlotAddress({ amsId, trayId });
      const checked = await control.checkSlotFeed({ amsId, trayId });
      return { ...checked, slot: currentView(amsId, trayId) };
    },

    async reread({ ams_id: amsId, tray_id: trayId }) {
      validateAmsSlotAddress({ amsId, trayId });
      const read = await control.rereadSlot({ amsId, trayId });
      if (!options.readOnly) {
        unverified.delete(key(amsId, trayId));
        const latest = source.current();
        if (latest) observe(latest);
      }
      return { started_at: read.started_at, finished_at: read.finished_at, slot: currentView(amsId, trayId) };
    },

    assignedProfiles() {
      if (options.readOnly) return [];
      return store
        .all()
        .filter((row) => row.source !== 'bambu')
        .map((row) => ({
          amsId: row.ams_id,
          trayId: row.tray_id,
          caliIdx: row.cali_idx,
          caliNozzle: row.cali_nozzle,
          filamentId: filamentIdOf(spools.find(row.spool_id)),
        }));
    },

    keepKProfile({ amsId, trayId }, caliIdx, nozzleDiameter) {
      if (options.readOnly) return;
      if (store.setCaliIdx(amsId, trayId, caliIdx, nozzleDiameter)) {
        log.info('Kept the K profile chosen again for a slot', {
          ams_id: amsId,
          tray_id: trayId,
          cali_idx: caliIdx,
          nozzle_diameter: nozzleDiameter,
        });
      }
    },

    slicerPresets() {
      const names = new Map<string, string>();
      for (const { row, spool } of spoolsInSlots()) {
        if (spool.slicer_preset) names.set(key(row.ams_id, row.tray_id), spool.slicer_preset);
      }
      return (amsId, trayId) => names.get(key(amsId, trayId)) ?? null;
    },

    spoolRemaining() {
      return spoolsInSlots()
        .filter(({ spool }) => spool.quantity_g > 0)
        .map(({ row, spool }) => ({
          target: isExternal(row.ams_id, row.tray_id)
            ? ({ kind: 'external' } as const)
            : ({ kind: 'ams', unit: row.ams_id, slot: row.tray_id } as const),
          remaining_grams: spool.quantity_g,
        }));
    },

    start() {
      if (unsubscribe || options.readOnly) return;
      unsubscribe = source.subscribe(observe);
      // Only the spools of the copy changed: worth the list only while a slot shows one.
      unsubscribeSpools = spools.subscribe(() => {
        if (store.all().length > 0) emit(null);
      });
      const first = source.current();
      if (first) observe(first);
    },

    stop() {
      unsubscribe?.();
      unsubscribe = null;
      unsubscribeSpools?.();
      unsubscribeSpools = null;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    freshness: () => freshnessOf(source.current()),
  };
}
