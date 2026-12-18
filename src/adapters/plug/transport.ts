// How the bridge talks to the smart plug (AP-44): the topics of the MQTT bridge that owns the plug, and what a
// transport does – connect, hand on every message of those topics, publish a switch. The real one is a client of the
// server's local broker (./mqtt.ts); with mock hardware a simulated plug stands in (./simulation.ts). Neither knows
// what a message means: the plug service (src/services/plug/service.ts) reads them.

/** The topics of the MQTT bridge that owns the plug. */
export type PlugTopics = {
  /** Retained, every 10 s and right after each switch: `{"state":"ON","power_w":…,"voltage_v":…,…}`. */
  state: string;
  /** Retained, every 60 s: `{"today_kwh":…}`, the plug's counter of today. */
  energy: string;
  /** Retained: `online` or `offline`, whether the MQTT bridge reaches the plug. */
  availability: string;
  /** Not retained, published by bruno: `ON` or `OFF`. */
  set: string;
  /** Retained: `online` or `offline`, whether the MQTT bridge runs. */
  bridgeStatus: string;
};

export function plugTopics(prefix: string, bridgeStatus: string): PlugTopics {
  return {
    state: `${prefix}/state`,
    energy: `${prefix}/energy`,
    availability: `${prefix}/availability`,
    set: `${prefix}/set`,
    bridgeStatus,
  };
}

/** The topics a transport subscribes to: all but `set`. */
export const subscribedTopics = (topics: PlugTopics): string[] => [
  topics.state,
  topics.energy,
  topics.availability,
  topics.bridgeStatus,
];

export type PlugTransportEvent =
  /** Connected to the broker and subscribed: the retained messages follow. */
  | { type: 'connected' }
  | { type: 'disconnected' }
  /**
   * A message on one of the subscribed topics, as text. `retained`: the broker kept it from before (sent right after a
   * subscription) – it may be old, and says nothing about now.
   */
  | { type: 'message'; topic: string; payload: string; retained?: boolean };

export interface PlugTransport {
  /** Connects, and reconnects after a loss until stopped. */
  start(): void;
  stop(): Promise<void>;
  /** Publishes `ON` or `OFF` to the `set` topic, not retained; rejects when not connected. */
  publishSet(value: 'ON' | 'OFF'): Promise<void>;
}
