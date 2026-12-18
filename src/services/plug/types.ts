// What the routes, the live feed and the print records need of the smart plug (AP-44). No Hono.

import type { PlugState, PlugStatus, PlugSwitchResult } from '../../shared/plug.ts';

/** The plug's energy counter at one moment, for the energy of a print. */
export type PlugEnergyReading = {
  /** The plug's counter of today, in kWh (it starts again at midnight). */
  today_kwh: number;
  /** When the bridge got it, ISO 8601. */
  at: string;
};

export interface PlugService {
  /** The plug as the bridge sees it now, with what a switch would do. */
  status(): PlugStatus;
  /**
   * Switches the plug: refuses an `off` the safety rule forbids (409) and any switch the plug cannot take now (503),
   * publishes it and waits up to `PLUG_SWITCH_WAIT_MS` for the state to follow. `by` says who asked: a person (through
   * a route; resets the automatic off's clock) or the automatic off.
   */
  switchTo(state: PlugState, by: 'person' | 'auto'): Promise<PlugSwitchResult>;
  /** Called when the status may have changed (a message from the broker, a switch, the connection); unthrottled. */
  subscribe(listener: () => void): () => void;
  /** The energy counter as last reported, while it is not stale; `null` otherwise. */
  energy(): PlugEnergyReading | null;
  /** The power as last reported, while it is not stale; `null` otherwise. */
  power(): { power_w: number; at: string } | null;
  /** Stops the automatic off and the connection. */
  close(): Promise<void>;
}
