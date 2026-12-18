// Where the slot assignment learns what is in the slots: the slot details of the printer's reports (the state
// store, fed by MQTT or the replay) or of the simulation. The service does not know which one stands behind it.

import { reportIsFresh, type ObservablePrinterState } from '../printer/control.ts';
import type { SlotDetail } from '../printer/model.ts';

export type SlotObservation = {
  /** Every AMS slot and the external holder, as the latest report shows them. */
  slots: SlotDetail[];
  /** From a report of the current connection that is recent enough to act on (as for a printer command). */
  fresh: boolean;
};

export interface SlotSource {
  /** What the latest report shows; `null` before the first one. */
  current(): SlotObservation | null;
  /**
   * Calls the listener with every fresh observation: every status report of a reachable printer, or every poll of
   * the simulation while it is reachable. Returns the unsubscribe function.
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
      return { slots: state.status.slots, fresh: reportIsFresh(state.connection, nowMs()) };
    },
    subscribe(listener) {
      return store.subscribe((update) => {
        if (!update.isStatusReport || !update.state.status || !update.state.connection.reachable) return;
        listener({ slots: update.state.status.slots, fresh: true });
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
