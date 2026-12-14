// MQTT connection to the printer with MQTT.js, as planned for the bridge (AP-11).
//
// What this relies on (MQTT.js 5, build/lib/connect/tls.js): with protocol 'mqtts' it calls
// tls.connect() and sets `servername` only when the host is NOT an IP address. Node's tls.connect()
// sends SNI only when `servername` is set, so with PRINTER_HOST as an IP address no SNI is sent.
// `rejectUnauthorized: false` accepts the printer's self-signed certificate (scope section 4, item 2).

import { randomBytes } from 'node:crypto';
import mqtt from 'mqtt';
import type { IClientOptions, MqttClient } from 'mqtt';
import { CliError, describeError } from '../lib/cli.ts';
import type { PrinterEnv } from './env.ts';

export const reportTopic = (serial: string): string => `device/${serial}/report`;
export const requestTopic = (serial: string): string => `device/${serial}/request`;

/** Commands go out as JSON without whitespace (P2S quirk, scope section 4 item 2). JSON.stringify adds none. */
export function encodeCommand(payload: unknown): string {
  return JSON.stringify(payload);
}

export function connectPrinter(env: PrinterEnv, options: { reconnect: boolean }): MqttClient {
  const opts: IClientOptions = {
    protocol: 'mqtts',
    host: env.host,
    port: env.mqttPort,
    username: 'bblp',
    password: env.accessCode,
    rejectUnauthorized: false,
    protocolVersion: 4,
    clean: true,
    keepalive: 30,
    clientId: `bbb_spike_${randomBytes(4).toString('hex')}`,
    connectTimeout: env.connectTimeoutMs,
    reconnectPeriod: options.reconnect ? 5_000 : 0,
  };
  return mqtt.connect(opts);
}

/** Adds a hint for the errors one typically meets at the printer. */
export function explainMqttError(err: unknown, env: PrinterEnv): string {
  const text = describeError(err);
  const code = (err as { code?: unknown } | null)?.code;
  const where = `${env.host}:${env.mqttPort}`;
  if (code === 4 || code === 5 || /not authori[sz]ed|bad user ?name or password/i.test(text)) {
    return `the printer refused the MQTT login at ${where}: ${text}. Check PRINTER_ACCESS_CODE (it changes when LAN Only is switched off and on).`;
  }
  if (code === 'ECONNREFUSED') {
    return `connection refused by ${where}: ${text}. Is the printer on, is the IP right, is LAN Only mode on?`;
  }
  if (code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return `cannot reach ${where}: ${text}. Check PRINTER_HOST and that this machine is in the printer's network.`;
  }
  return `MQTT connection to ${where} failed: ${text}`;
}

/**
 * Resolves on the first successful connect. Rejects with a CliError on the first error, on a close
 * before any connect, or when nothing happened within the connect timeout.
 */
export function waitForFirstConnect(client: MqttClient, env: PrinterEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const limitMs = env.connectTimeoutMs + 2_000;
    const cleanup = (): void => {
      clearTimeout(timer);
      client.removeListener('connect', onConnect);
      client.removeListener('error', onError);
      client.removeListener('close', onClose);
    };
    const onConnect = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(new CliError(explainMqttError(err, env)));
    };
    let closes = 0;
    const onClose = (): void => {
      closes += 1;
      // MQTT.js closes the stream itself when the CONNACK does not arrive in time.
      if (closes === 1) {
        cleanup();
        reject(
          new CliError(
            `no MQTT connection to ${env.host}:${env.mqttPort}: the connection closed before the printer ` +
              'accepted the login. Is it the printer, is LAN Only mode on, is the port right?',
          ),
        );
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new CliError(
          `no answer from ${env.host}:${env.mqttPort} within ${(limitMs / 1000).toFixed(1)} s. ` +
            'Is the printer on and in this network?',
        ),
      );
    }, limitMs);
    client.on('connect', onConnect);
    client.on('error', onError);
    client.on('close', onClose);
  });
}

/** Subscribes and resolves when the broker acknowledged the subscription. */
export function subscribe(client: MqttClient, topic: string): Promise<void> {
  return new Promise((resolve, reject) => {
    client.subscribe(topic, { qos: 0 }, (err, granted) => {
      if (err) return reject(err);
      const refused = granted?.find((g) => g.qos === 128);
      if (refused) return reject(new CliError(`the printer refused the subscription to ${topic}`));
      resolve();
    });
  });
}

/** Publishes one command (QoS 1, as OpenBambuAPI documents for print control). */
export function publishCommand(client: MqttClient, serial: string, payload: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    client.publish(requestTopic(serial), encodeCommand(payload), { qos: 1 }, (err) =>
      err ? reject(err) : resolve(),
    );
  });
}
