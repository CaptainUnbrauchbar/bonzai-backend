// A fake printer for the tests of the MQTT adapter: an MQTT broker (aedes, MIT) behind TLS with a throw-away
// self-signed certificate, on 127.0.0.1 only. It checks the login like the printer (user `bblp`, the access code),
// records what clients publish on the request topic, answers `pushall` with a full report and `get_version` with a
// module list, and can drop every connection or stop listening, to test reconnecting.

import type { AddressInfo, Socket } from 'node:net';
import { createServer, type Server } from 'node:tls';
import { Aedes } from 'aedes';
import { generate } from 'selfsigned';

export const SERIAL = '00X00A000000000';
export const ACCESS_CODE = 'test-code';

let certificate: Promise<{ key: string; cert: string }> | null = null;

/** One certificate per test run; generating takes a moment. */
function testCertificate() {
  certificate ??= generate([{ name: 'commonName', value: 'printer.example' }], {
    keySize: 2048,
    algorithm: 'sha256',
  }).then((pems) => ({ key: pems.private, cert: pems.cert }));
  return certificate;
}

export type FakePrinter = {
  port: number;
  /** Payloads published on `device/<serial>/request`, parsed. */
  requests: unknown[];
  /** Whether each TLS connection carried a server name (SNI). */
  serverNames: (string | false | null)[];
  /** Publishes on the report topic as the printer would. */
  report(payload: unknown): void;
  /** Cuts every client connection; the broker keeps listening. */
  dropClients(): void;
  /** Stops listening (the printer is off); `listen` starts again on the same port. */
  unlisten(): Promise<void>;
  listen(): Promise<void>;
  close(): Promise<void>;
};

export const FULL_REPORT = {
  print: {
    command: 'push_status',
    gcode_state: 'IDLE',
    nozzle_temper: 25,
    nozzle_target_temper: 0,
    bed_temper: 24,
    bed_target_temper: 0,
    sdcard: true,
    stat: '40258000',
  },
};

export async function startFakePrinter(
  options: { accessCode?: string; port?: number } = {},
): Promise<FakePrinter> {
  const accessCode = options.accessCode ?? ACCESS_CODE;
  const { key, cert } = await testCertificate();
  const broker = await Aedes.createBroker({
    authenticate: (_client, username, password, done) => {
      const ok = username === 'bblp' && password?.toString() === accessCode;
      if (ok) return done(null, true);
      // Return code 5: not authorized, as the printer answers a wrong access code.
      done(Object.assign(new Error('not authorized'), { returnCode: 5 }), false);
    },
  });
  const requests: unknown[] = [];
  const serverNames: (string | false | null)[] = [];
  const sockets = new Set<Socket>();

  const report = (payload: unknown) => {
    broker.publish(
      {
        cmd: 'publish',
        topic: `device/${SERIAL}/report`,
        payload: Buffer.from(JSON.stringify(payload)),
        qos: 0,
        dup: false,
        retain: false,
      },
      () => undefined,
    );
  };

  broker.on('publish', (packet, client) => {
    if (!client || packet.topic !== `device/${SERIAL}/request`) return;
    let message: Record<string, Record<string, unknown>>;
    try {
      message = JSON.parse(packet.payload.toString()) as Record<string, Record<string, unknown>>;
    } catch {
      return;
    }
    requests.push(message);
    if (message.pushing?.command === 'pushall') report(FULL_REPORT);
    if (message.info?.command === 'get_version') {
      report({
        info: {
          command: 'get_version',
          sequence_id: message.info.sequence_id,
          module: [{ name: 'ota', product_name: 'Fake P2S', sw_ver: '01.03.00.00', sn: 'SN-0' }],
        },
      });
    }
  });

  let server: Server | null = null;
  let port = options.port ?? 0;
  const listen = async () => {
    const tls = createServer({ key, cert }, (socket) => {
      serverNames.push(socket.servername);
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => undefined);
      broker.handle(socket);
    });
    await new Promise<void>((resolve) => tls.listen(port, '127.0.0.1', resolve));
    port = (tls.address() as AddressInfo).port;
    server = tls;
  };
  const dropClients = () => {
    for (const socket of sockets) socket.destroy();
  };
  const unlisten = async () => {
    const current = server;
    server = null;
    dropClients();
    if (current) await new Promise<void>((resolve) => current.close(() => resolve()));
  };

  await listen();
  return {
    get port() {
      return port;
    },
    requests,
    serverNames,
    report,
    dropClients,
    unlisten,
    listen,
    close: async () => {
      await unlisten();
      await new Promise<void>((resolve) => broker.close(() => resolve()));
    },
  };
}
