// What the bridge holds of a printer adapter that runs on its own – the MQTT connection or the replay of a
// recording: start it once, stop it at shutdown. What it learns goes to the state store as events.

export interface PrinterConnection {
  /** Starts and keeps going (reconnecting, looping) until `stop`. */
  start(): void;
  /** Stops for good: closes what is open, cancels what is waiting. */
  stop(): Promise<void>;
}

/** Transport for sending one compact JSON command to `device/<serial>/request`. */
export interface PrinterCommandTransport {
  /** Publishes one command payload; rejects if the printer is not connected or publishing fails. */
  publish(payload: Record<string, unknown>): Promise<void>;
}

/** The timer an adapter waits with; tests replace it to step through the waits. */
export type Timers = {
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export const nodeTimers: Timers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};
