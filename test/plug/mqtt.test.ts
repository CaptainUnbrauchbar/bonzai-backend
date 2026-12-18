// The plug's MQTT adapter against a real broker (aedes, MIT) on a free port of this machine: never the server's.
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { Aedes } from 'aedes';
import { afterEach, describe, expect, it } from 'vitest';
import { createMqttPlugTransport } from '../../src/adapters/plug/mqtt.ts';
import type { PlugTransport, PlugTransportEvent } from '../../src/adapters/plug/transport.ts';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { capturingLogger } from '../helpers.ts';
import { TOPICS } from './fixtures.ts';

type Broker = {
  port: number;
  published: { topic: string; payload: string; retain: boolean }[];
  retain(topic: string, payload: string): Promise<void>;
  dropClients(): void;
  close(): Promise<void>;
};

async function startBroker(login?: { username: string; password: string }): Promise<Broker> {
  const broker = await Aedes.createBroker({
    authenticate: (_client, username, password, done) => {
      if (!login || (username === login.username && password?.toString() === login.password))
        return done(null, true);
      done(Object.assign(new Error('not authorized'), { returnCode: 5 }), false);
    },
  });
  const published: Broker['published'] = [];
  broker.on('publish', (packet, client) => {
    if (client)
      published.push({ topic: packet.topic, payload: packet.payload.toString(), retain: packet.retain });
  });
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    broker.handle(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    published,
    retain: (topic, payload) =>
      new Promise((resolve) =>
        broker.publish(
          { cmd: 'publish', topic, payload: Buffer.from(payload), qos: 0, dup: false, retain: true },
          () => resolve(),
        ),
      ),
    dropClients: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    },
  };
}

/** Timers that wait no time: a reconnect follows at once. */
const instant: Timers = {
  setTimeout: (run) => setTimeout(run, 10),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

let broker: Broker | null = null;
let transport: PlugTransport | null = null;

afterEach(async () => {
  await transport?.stop();
  transport = null;
  await broker?.close();
  broker = null;
});

function until(events: PlugTransportEvent[], test: (events: PlugTransportEvent[]) => boolean, ms = 5000) {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const look = () => {
      if (test(events)) return resolve();
      if (Date.now() - started > ms) return reject(new Error('timed out'));
      setTimeout(look, 10);
    };
    look();
  });
}

const messages = (events: PlugTransportEvent[]) =>
  events.flatMap((event) => (event.type === 'message' ? [[event.topic, event.payload]] : []));

describe('the plug through the MQTT broker', () => {
  it('subscribes to the four topics, gets their retained messages, and publishes a switch not retained', async () => {
    broker = await startBroker();
    await broker.retain(TOPICS.state, '{"state":"ON","power_w":13.22}');
    await broker.retain(TOPICS.energy, '{"today_kwh":0.483}');
    await broker.retain(TOPICS.availability, 'online');
    await broker.retain(TOPICS.bridgeStatus, 'online');
    await broker.retain('sem6000/other/state', '{"state":"OFF"}');
    const events: PlugTransportEvent[] = [];
    const log = capturingLogger();
    transport = createMqttPlugTransport({
      url: `mqtt://127.0.0.1:${broker.port}`,
      username: null,
      password: null,
      topics: TOPICS,
      log: log.log,
      onEvent: (event) => events.push(event),
    });
    transport.start();
    await until(events, (seen) => messages(seen).length === 4);

    expect(events[0]).toEqual({ type: 'connected' });
    expect(messages(events).sort()).toEqual(
      [
        [TOPICS.state, '{"state":"ON","power_w":13.22}'],
        [TOPICS.energy, '{"today_kwh":0.483}'],
        [TOPICS.availability, 'online'],
        [TOPICS.bridgeStatus, 'online'],
      ].sort(),
    );

    // The broker's kept copies say so: the service treats them as stale until a live one comes.
    expect(events.filter((event) => event.type === 'message').every((event) => event.retained === true)).toBe(
      true,
    );
    await broker.retain(TOPICS.state, '{"state":"ON","power_w":14}');
    await until(events, (seen) => messages(seen).length === 5);
    expect(events.at(-1)).toMatchObject({ type: 'message', topic: TOPICS.state, retained: false });

    await transport.publishSet('OFF');
    await until(events, () => broker?.published.some((entry) => entry.topic === TOPICS.set) ?? false);
    expect(broker.published.filter((entry) => entry.topic === TOPICS.set)).toEqual([
      { topic: TOPICS.set, payload: 'OFF', retain: false },
    ]);
    expect(JSON.stringify(log.lines)).not.toContain('127.0.0.1');
  });

  it('logs in with the user name and password, and never logs them', async () => {
    broker = await startBroker({ username: 'bruno', password: 'very-secret' });
    const events: PlugTransportEvent[] = [];
    const log = capturingLogger();
    transport = createMqttPlugTransport({
      url: `mqtt://127.0.0.1:${broker.port}`,
      username: 'bruno',
      password: 'very-secret',
      topics: TOPICS,
      log: log.log,
      onEvent: (event) => events.push(event),
    });
    transport.start();
    await until(events, (seen) => seen.some((event) => event.type === 'connected'));
    expect(JSON.stringify(log.lines)).not.toMatch(/very-secret|bruno/);
  });

  it('says that the broker refused the login, once for a row of attempts', async () => {
    broker = await startBroker({ username: 'bruno', password: 'right' });
    const events: PlugTransportEvent[] = [];
    const log = capturingLogger();
    transport = createMqttPlugTransport({
      url: `mqtt://127.0.0.1:${broker.port}`,
      username: 'bruno',
      password: 'wrong',
      topics: TOPICS,
      log: log.log,
      onEvent: (event) => events.push(event),
      timers: instant,
    });
    transport.start();
    await until(events, (seen) => seen.filter((event) => event.type === 'disconnected').length >= 3);
    expect(events.some((event) => event.type === 'connected')).toBe(false);
    expect(
      log.lines.filter((line) => line.msg.startsWith("The plug's MQTT broker refused the login")),
    ).toHaveLength(1);
    await expect(transport.publishSet('ON')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('tells of a lost connection and connects again', async () => {
    broker = await startBroker();
    const events: PlugTransportEvent[] = [];
    transport = createMqttPlugTransport({
      url: `mqtt://127.0.0.1:${broker.port}`,
      username: null,
      password: null,
      topics: TOPICS,
      log: capturingLogger().log,
      onEvent: (event) => events.push(event),
      timers: instant,
    });
    transport.start();
    await until(events, (seen) => seen.some((event) => event.type === 'connected'));
    broker.dropClients();
    await until(events, (seen) => seen.filter((event) => event.type === 'connected').length === 2);
    expect(events.map((event) => event.type)).toEqual(['connected', 'disconnected', 'connected']);
  });
});
