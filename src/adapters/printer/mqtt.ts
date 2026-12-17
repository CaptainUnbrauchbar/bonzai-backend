// The connection to the real printer over MQTT (scope section 4, item 2): MQTTS on port 8883, user `bblp`, the access
// code as password, the printer's self-signed certificate not verified. Subscribes to `device/<serial>/report`,
// asks for `pushall` and `get_version` after every connect, and publishes commands to `device/<serial>/request`
// as compact JSON without whitespace when asked through `publish(...)` (AP-24).
//
// It knows MQTT, not the meaning of a report: every message and every change of the connection goes as an event to
// `onEvent`, which feeds the state store (src/services/printer/state.ts).
//
// TLS without SNI: MQTT.js 5 sets `servername` only when the host is not an IP address, and Node sends SNI only with
// a `servername`. With PRINTER_HOST as an IP address – as the printer wants it – no SNI is sent (spike B).
//
// Reconnecting: MQTT.js's own reconnect waits a fixed time, so it is off and the adapter makes a new client per
// attempt, waiting 1 s, 2 s, 4 s … up to 60 s between attempts. The wait starts again at 1 s once a connection has
// brought a report. A connection that dies without closing is found by the MQTT keepalive (30 s).
//
// Log lines: "Connecting to the printer", "Printer connected" (info); "Printer connection lost" and the first
// "Printer connection error" of a row of failed attempts (warn, later ones debug); "The printer refused the login"
// (error, once per row); "Printer reconnect scheduled" with the wait (debug).
//
// Never logged: the host, the serial number (it is part of the topic), the access code, and the message of a network
// error (it names the address). The log has the error code only.

import { randomBytes } from 'node:crypto';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import type { PrinterConfig } from '../../config.ts';
import type { Logger } from '../../lib/log.ts';
import type { PrinterEvent } from '../../services/printer/state.ts';
import {
  nodeTimers,
  type PrinterCommandTransport,
  type PrinterConnection,
  type Timers,
} from './connection.ts';

export type MqttPrinterConnection = PrinterConnection & PrinterCommandTransport;

export const MQTT_PORT = 8883;
export const RECONNECT_POLICY = { firstMs: 1_000, factor: 2, maxMs: 60_000 } as const;
const CONNECT_TIMEOUT_MS = 10_000;
const KEEPALIVE_S = 30;

export const reportTopic = (serial: string) => `device/${serial}/report`;
export const requestTopic = (serial: string) => `device/${serial}/request`;

/** The wait before attempt `failures + 1`, after `failures` attempts in a row that brought no report. */
export function reconnectDelay(failures: number, policy = RECONNECT_POLICY): number {
  return Math.min(policy.maxMs, policy.firstMs * policy.factor ** Math.max(0, failures - 1));
}

/** What may be logged about an error: its code, never its message (that names the address). */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z_0-9]+$/.test(code)) return code;
  if (typeof code === 'number') return `mqtt_${code}`;
  // MQTT.js raises its two timeouts without a code; their fixed messages name no address (seen at the printer).
  const message = (error as { message?: unknown } | null)?.message;
  if (message === 'Keepalive timeout') return 'KEEPALIVE_TIMEOUT';
  if (message === 'connack timeout') return 'CONNACK_TIMEOUT';
  return 'unknown';
}

/** CONNACK return codes 4 and 5 (MQTT 3.1.1): the printer refused user name or password. */
const isRefusedLogin = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 4 || code === 5;
};

export type MqttPrinterOptions = {
  printer: PrinterConfig;
  log: Logger;
  onEvent: (event: PrinterEvent) => void;
  /** 8883 unless given; tests use a broker on a free port. */
  port?: number;
  now?: () => Date;
  /** The timer for the wait between attempts; tests replace it to step through the waits. */
  timers?: Timers;
};

export function createMqttPrinterConnection({
  printer,
  log,
  onEvent,
  port = MQTT_PORT,
  now = () => new Date(),
  timers = nodeTimers,
}: MqttPrinterOptions): MqttPrinterConnection {
  const clientId = `bonzai_${randomBytes(4).toString('hex')}`;
  const report = reportTopic(printer.serial);
  let client: MqttClient | null = null;
  let timer: unknown = null;
  let stopped = true;
  let failures = 0;
  let sequence = 0;
  let refusedLogged = false;

  const at = () => now().toISOString();
  /** Sends one request; `body` gets the next sequence id. JSON without whitespace (scope 4.2): stringify adds none. */
  const send = (target: MqttClient, namespace: 'pushing' | 'info', body: Record<string, unknown>) => {
    sequence += 1;
    const payload = { [namespace]: { sequence_id: String(sequence), ...body } };
    target.publish(requestTopic(printer.serial), JSON.stringify(payload), { qos: 0 });
  };

  const scheduleNext = () => {
    if (stopped) return;
    failures += 1;
    const delay = reconnectDelay(failures);
    log.debug('Printer reconnect scheduled', { attempt: failures + 1, delay_ms: delay });
    timer = timers.setTimeout(connect, delay);
  };

  function connect() {
    timer = null;
    if (stopped) return;
    const options: IClientOptions = {
      protocol: 'mqtts',
      host: printer.host,
      port,
      username: 'bblp',
      password: printer.accessCode,
      rejectUnauthorized: false,
      protocolVersion: 4,
      clean: true,
      keepalive: KEEPALIVE_S,
      clientId,
      connectTimeout: CONNECT_TIMEOUT_MS,
      reconnectPeriod: 0,
    };
    const current = mqtt.connect(options);
    client = current;
    let connectedAt: number | null = null;
    let reported = false;

    current.on('connect', () => {
      connectedAt = Date.now();
      refusedLogged = false;
      log.info('Printer connected', { attempt: failures + 1 });
      onEvent({ type: 'connected', at: at() });
      current.subscribe(report, { qos: 0 }, (error, granted) => {
        if (error || granted?.some((grant) => grant.qos === 128)) {
          log.error('The printer refused the subscription to its reports', { code: errorCode(error) });
          current.end(true);
          return;
        }
        send(current, 'pushing', { command: 'pushall', version: 1, push_target: 1 });
        send(current, 'info', { command: 'get_version' });
      });
    });

    current.on('message', (topic, payload) => {
      if (topic !== report) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload.toString('utf8'));
      } catch {
        log.debug('Printer message is not JSON', { bytes: payload.length });
        return;
      }
      if (!reported) {
        reported = true;
        failures = 0;
      }
      onEvent({ type: 'message', at: at(), payload: parsed });
    });

    current.on('error', (error) => {
      if (isRefusedLogin(error)) {
        // Logged once per streak: the access code is wrong (it changes when LAN-only mode is switched off and on).
        if (!refusedLogged) log.error('The printer refused the login; check PRINTER_ACCESS_CODE', {});
        refusedLogged = true;
      } else {
        // A printer that is switched off fails every attempt: warn at the first failure of a row, then quietly.
        const level = failures === 0 ? 'warn' : 'debug';
        log[level]('Printer connection error', { code: errorCode(error), attempt: failures + 1 });
      }
    });

    current.on('close', () => {
      if (client !== current) return;
      client = null;
      current.removeAllListeners();
      // A late error of a closed client must not become an uncaught exception.
      current.on('error', () => undefined);
      current.end(true);
      if (connectedAt !== null) {
        log.warn('Printer connection lost', { connected_s: Math.round((Date.now() - connectedAt) / 1000) });
      }
      onEvent({ type: 'disconnected', at: at() });
      scheduleNext();
    });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      failures = 0;
      log.info('Connecting to the printer', { port });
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
    publish(payload: Record<string, unknown>) {
      const current = client;
      if (stopped || !current || !current.connected) {
        return Promise.reject(
          Object.assign(new Error('Printer MQTT client is not connected'), { code: 'NOT_CONNECTED' }),
        );
      }
      // Scope section 4 item 2: commands are sent as JSON without whitespace (stringify emits compact JSON).
      const body = JSON.stringify(payload);
      return new Promise<void>((resolve, reject) => {
        current.publish(requestTopic(printer.serial), body, { qos: 0 }, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}
