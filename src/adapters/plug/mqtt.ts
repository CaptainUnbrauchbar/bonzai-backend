// The smart plug through the server's local MQTT broker (AP-44): a client that subscribes to the topics of the MQTT
// bridge that owns the plug and publishes `ON` or `OFF` to its `set` topic, not retained (a retained switch would
// switch the plug again whenever that bridge reconnects). QoS 0 throughout: the state follows every switch, and a
// lost one shows as a switch that did not follow.
//
// Reconnecting as for the printer (src/adapters/printer/mqtt.ts): MQTT.js's own reconnect is off and the adapter makes
// a new client per attempt, waiting 1 s, 2 s, 4 s … up to 60 s between attempts; the wait starts again at 1 s once
// a connection has been subscribed. Keepalive 30 s.
//
// Log lines: "Connecting to the plug's MQTT broker", "Plug MQTT broker connected" (info); "Plug MQTT broker
// connection lost" and the first "Plug MQTT broker connection error" of a row of failed attempts (warn, later ones
// debug); "The plug's MQTT broker refused the login" (error, once per row). Never logged: the broker's address, the
// user name, the password, and the message of a network error (it names the address).

import { randomBytes } from 'node:crypto';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import type { Logger } from '../../lib/log.ts';
import { errorCode, reconnectDelay } from '../printer/mqtt.ts';
import { nodeTimers, type Timers } from '../printer/connection.ts';
import {
  subscribedTopics,
  type PlugTopics,
  type PlugTransport,
  type PlugTransportEvent,
} from './transport.ts';

const CONNECT_TIMEOUT_MS = 10_000;
const KEEPALIVE_S = 30;

/** CONNACK return codes 4 and 5 (MQTT 3.1.1): the broker refused user name or password. */
const isRefusedLogin = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 4 || code === 5;
};

export type MqttPlugOptions = {
  /** `mqtt://` or `mqtts://` with host and port. */
  url: string;
  username: string | null;
  /** Secret: never log it. */
  password: string | null;
  topics: PlugTopics;
  log: Logger;
  onEvent: (event: PlugTransportEvent) => void;
  timers?: Timers;
};

export function createMqttPlugTransport({
  url,
  username,
  password,
  topics,
  log,
  onEvent,
  timers = nodeTimers,
}: MqttPlugOptions): PlugTransport {
  const clientId = `bruno_plug_${randomBytes(4).toString('hex')}`;
  const wanted = new Set(subscribedTopics(topics));
  let client: MqttClient | null = null;
  let timer: unknown = null;
  let stopped = true;
  let failures = 0;
  let refusedLogged = false;

  const scheduleNext = () => {
    if (stopped) return;
    failures += 1;
    const delay = reconnectDelay(failures);
    log.debug('Plug MQTT reconnect scheduled', { attempt: failures + 1, delay_ms: delay });
    timer = timers.setTimeout(connect, delay);
  };

  function connect() {
    timer = null;
    if (stopped) return;
    const options: IClientOptions = {
      protocolVersion: 4,
      clean: true,
      keepalive: KEEPALIVE_S,
      clientId,
      connectTimeout: CONNECT_TIMEOUT_MS,
      reconnectPeriod: 0,
      ...(username !== null ? { username } : {}),
      ...(password !== null ? { password } : {}),
    };
    const current = mqtt.connect(url, options);
    client = current;
    let connectedAt: number | null = null;

    current.on('connect', () => {
      connectedAt = Date.now();
      refusedLogged = false;
      current.subscribe([...wanted], { qos: 0 }, (error, granted) => {
        if (error || granted?.some((grant) => grant.qos === 128)) {
          log.error("The plug's MQTT broker refused the subscription", { code: errorCode(error) });
          current.end(true);
          return;
        }
        failures = 0;
        log.info('Plug MQTT broker connected', {});
        onEvent({ type: 'connected' });
      });
    });

    current.on('message', (topic, payload, packet) => {
      if (!wanted.has(topic)) return;
      onEvent({ type: 'message', topic, payload: payload.toString('utf8'), retained: packet.retain });
    });

    current.on('error', (error) => {
      if (isRefusedLogin(error)) {
        if (!refusedLogged)
          log.error(
            "The plug's MQTT broker refused the login; check PLUG_MQTT_USERNAME and PLUG_MQTT_PASSWORD",
            {},
          );
        refusedLogged = true;
      } else {
        const level = failures === 0 ? 'warn' : 'debug';
        log[level]('Plug MQTT broker connection error', { code: errorCode(error), attempt: failures + 1 });
      }
    });

    current.on('close', () => {
      if (client !== current) return;
      client = null;
      current.removeAllListeners();
      current.on('error', () => undefined);
      current.end(true);
      if (connectedAt !== null) {
        log.warn('Plug MQTT broker connection lost', {
          connected_s: Math.round((Date.now() - connectedAt) / 1000),
        });
      }
      onEvent({ type: 'disconnected' });
      scheduleNext();
    });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      failures = 0;
      log.info("Connecting to the plug's MQTT broker", {});
      connect();
    },
    stop() {
      stopped = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      const current = client;
      client = null;
      if (!current) return Promise.resolve();
      current.removeAllListeners();
      current.on('error', () => undefined);
      return new Promise<void>((resolve) => current.end(true, {}, () => resolve()));
    },
    publishSet(value) {
      const current = client;
      if (stopped || !current || !current.connected) {
        return Promise.reject(
          Object.assign(new Error('Plug MQTT client is not connected'), { code: 'NOT_CONNECTED' }),
        );
      }
      return new Promise<void>((resolve, reject) => {
        current.publish(topics.set, value, { qos: 0, retain: false }, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}
