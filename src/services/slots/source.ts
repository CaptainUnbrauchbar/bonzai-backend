// Where the slot assignment learns what is in the slots: the slot details of the printer's reports (the state
// store, fed by MQTT or the replay) or of the simulation. The service does not know which one stands behind it.
//
// Fresh, for the store: the printer is reachable, its last report is recent enough for a command, and the slot
// values are those of this connection. The store merges reports and keeps the last values across an outage, so after
// a (re)connect the slot list is the one of before until the reports of the new connection have carried everything
// it is decoded from (`slotPartsMissing` of ../printer/state.ts; in practice the answer to `pushall`). Until then
// the observation is not fresh, as without a connection, and no listener hears of it: a first report that is partial
// would otherwise pass a slot that was empty before the outage off as empty now, and the next full report as an
// insertion.

import { reportIsFresh, type ObservablePrinterState } from '../printer/control.ts';
import type { SlotDetail } from '../printer/model.ts';
import { slotPartsMissing, type PrinterState } from '../printer/state.ts';
import type { SlotStaleReason } from '../../shared/slots.ts';

export type SlotObservation = {
  /** Every AMS slot and the external holder, as the latest report shows them. */
  slots: SlotDetail[];
  /**
   * The slot values are the printer's now: of the current connection, from a report recent enough to act on (as for
   * a printer command). `false`: nobody acts on them.
   */
  fresh: boolean;
  /**
   * With `fresh` `false`, why, for whoever shows the list or refuses on it. A source that does not say (the
   * simulation, whose slots are stale only while it plays an unreachable printer) counts as `printer_unreachable`.
   */
  staleReason?: SlotStaleReason | null;
  /** With `fresh` `false`: the time of the last report that showed the slots as the printer's, if known. */
  staleSince?: string | null;
  /**
   * The AMS loads, unloads or purges filament (`ams_status` high byte 1, `filament_changing` of the printer's
   * status): it moves and no slot may be written. Left out by a source that does not know; counts as `false` then.
   */
  filamentChanging?: boolean;
};

/** Why the slot values of the store are not the printer's now; `null`: they are. */
export function slotStaleReason(state: PrinterState, nowMs: number): SlotStaleReason | null {
  if (!state.status) return 'no_report';
  if (!state.connection.reachable) return 'printer_unreachable';
  if (!reportIsFresh(state.connection, nowMs)) return 'printer_silent';
  return slotPartsMissing(state).length > 0 ? 'awaiting_slots' : null;
}

export interface SlotSource {
  /** What the latest report shows; `null` before the first one. */
  current(): SlotObservation | null;
  /**
   * Calls the listener with every fresh observation: every status report of a reachable printer once the reports of
   * its connection have carried the slot values, or every poll of the simulation while it is reachable. Returns the
   * unsubscribe function.
   */
  subscribe(listener: (observation: SlotObservation) => void): () => void;
}

/** The slots of the state store's reports. */
export function slotSourceFromStore(
  store: ObservablePrinterState,
  nowMs: () => number = () => Date.now(),
): SlotSource {
  return {
    current() {
      const state = store.state();
      if (!state.status) return null;
      const staleReason = slotStaleReason(state, nowMs());
      return {
        slots: state.status.slots,
        fresh: staleReason === null,
        staleReason,
        staleSince: staleReason === null ? null : state.slots_as_of,
        filamentChanging: state.status.filament_changing,
      };
    },
    subscribe(listener) {
      return store.subscribe((update) => {
        if (!update.isStatusReport || !update.state.status || !update.state.connection.reachable) return;
        // Slot values of before the connection was made are no observation (see the header).
        if (slotPartsMissing(update.state).length > 0) return;
        listener({
          slots: update.state.status.slots,
          fresh: true,
          filamentChanging: update.state.status.filament_changing,
        });
      });
    },
  };
}

/** A source that reads every `intervalMs` while someone listens (the simulation, which has no reports). */
export function pollingSlotSource(read: () => SlotObservation | null, intervalMs = 1_000): SlotSource {
  const listeners = new Set<(observation: SlotObservation) => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  const tick = () => {
    const observation = read();
    if (!observation?.fresh) return;
    for (const listener of [...listeners]) listener(observation);
  };
  return {
    current: read,
    subscribe(listener) {
      listeners.add(listener);
      if (!timer) {
        timer = setInterval(tick, intervalMs);
        timer.unref();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && timer) {
          clearInterval(timer);
          timer = null;
        }
      };
    },
  };
}
