// Test helpers for the smoke test: a throw-away self-signed certificate, a fake printer MQTT broker (aedes,
// MIT) and a fake implicit-FTPS server that insists on TLS session reuse for the data channel, as the P2S
// does. Only for tests on 127.0.0.1; never imported by the spike scripts.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createTlsServer } from 'node:tls';
import type { Server as TlsServer, TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Aedes } from 'aedes';

export interface TestCert {
  key: Buffer;
  cert: Buffer;
}

/** Self-signed certificate made with the openssl CLI; undefined if openssl is not available. */
export function makeTestCert(): TestCert | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'spike-cert-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  const res = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=spike-test',
    ],
    { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } },
  );
  if (res.status !== 0) return undefined;
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

function port(server: { address(): AddressInfo | string | null }): number {
  return (server.address() as AddressInfo).port;
}

export interface FakeMqtt {
  port: number;
  requests: unknown[];
  /** Publishes a report as the printer would (used by the slots server test). */
  publish(payload: unknown): void;
  close(): Promise<void>;
}

/** A broker that behaves like the printer for the commands of send.ts and record.ts. */
export async function startFakeMqtt(cert: TestCert, serial: string, accessCode: string): Promise<FakeMqtt> {
  const broker = await Aedes.createBroker({
    authenticate: (_client, username, password, done) => {
      done(null, username === 'bblp' && password?.toString() === accessCode);
    },
  });
  const requests: unknown[] = [];
  const report = `device/${serial}/report`;
  const publish = (payload: unknown): void => {
    broker.publish(
      {
        cmd: 'publish',
        topic: report,
        payload: Buffer.from(JSON.stringify(payload)),
        qos: 0,
        dup: false,
        retain: false,
      },
      () => undefined,
    );
  };
  let layer = 0;
  const ticker = setInterval(() => {
    layer += 1;
    publish({
      print: {
        command: 'push_status',
        gcode_state: 'RUNNING',
        mc_percent: layer,
        layer_num: layer,
        total_layer_num: 100,
      },
    });
  }, 300);
  broker.on('publish', (packet, client) => {
    if (!client || packet.topic !== `device/${serial}/request`) return;
    let msg: Record<string, Record<string, unknown>>;
    try {
      msg = JSON.parse(packet.payload.toString()) as Record<string, Record<string, unknown>>;
    } catch {
      return;
    }
    requests.push(msg);
    const [ns, body] = Object.entries(msg)[0] ?? [];
    if (!ns || !body) return;
    const seq = body.sequence_id;
    if (body.command === 'pushall') {
      const full: Record<string, unknown> = {
        command: 'push_status',
        sequence_id: seq,
        gcode_state: 'IDLE',
        nozzle_temper: 25,
      };
      for (let i = 0; i < 60; i++) full[`field_${i}`] = i;
      publish({ print: full });
    } else if (body.command === 'get_version') {
      publish({
        info: {
          command: 'get_version',
          sequence_id: seq,
          module: [
            { name: 'ota', product_name: 'Fake P2S', sw_ver: '01.03.00.00', hw_ver: 'N/A', sn: serial },
          ],
        },
      });
    } else {
      publish({ [ns]: { command: body.command, sequence_id: seq, result: 'success' } });
    }
  });
  const server: TlsServer = createTlsServer({ key: cert.key, cert: cert.cert }, (socket) =>
    broker.handle(socket),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: port(server),
    requests,
    publish,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(ticker);
        server.close();
        broker.close(() => resolve());
      }),
  };
}

export interface FakeFtps {
  port: number;
  files: Map<string, Buffer>;
  /** isSessionReused() of every data connection. */
  dataReuse: boolean[];
  close(): Promise<void>;
}

/** Implicit FTPS like the printer: TLS 1.2, PROT P, data channel must resume the control session. */
export async function startFakeFtps(cert: TestCert, accessCode: string): Promise<FakeFtps> {
  const files = new Map<string, Buffer>();
  const dataReuse: boolean[] = [];
  const ticketKeys = randomBytes(48);
  const tlsOptions = { key: cert.key, cert: cert.cert, maxVersion: 'TLSv1.2' as const, ticketKeys };
  const dataServers = new Set<TlsServer>();

  const control = createTlsServer(tlsOptions, (socket: TLSSocket) => {
    const reply = (text: string): void => {
      socket.write(`${text}\r\n`);
    };
    let pendingData: Promise<TLSSocket | undefined> | undefined;
    let loggedIn = false;
    let buffer = '';
    reply('220 fake printer FTPS ready');

    const openPassive = async (): Promise<void> => {
      const server = createTlsServer(tlsOptions);
      dataServers.add(server);
      pendingData = new Promise((resolve) => {
        server.once('secureConnection', (data: TLSSocket) => {
          const reused = data.isSessionReused();
          dataReuse.push(reused);
          server.close();
          if (!reused) {
            data.destroy();
            resolve(undefined);
          } else resolve(data);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      reply(`229 Entering Extended Passive Mode (|||${port(server)}|)`);
    };

    const handle = async (line: string): Promise<void> => {
      const [rawCmd = '', ...rest] = line.split(' ');
      const cmd = rawCmd.toUpperCase();
      const arg = rest.join(' ');
      if (cmd === 'USER') return reply('331 password please');
      if (cmd === 'PASS') {
        loggedIn = arg === accessCode;
        return reply(loggedIn ? '230 logged in' : '530 Login incorrect.');
      }
      if (!loggedIn) return reply('530 Please login with USER and PASS.');
      if (cmd === 'FEAT') return reply('211-Features:\r\n PBSZ\r\n PROT\r\n UTF8\r\n211 End');
      if (['OPTS', 'TYPE', 'STRU', 'PBSZ', 'PROT'].includes(cmd)) return reply('200 OK');
      if (cmd === 'PWD') return reply('257 "/"');
      if (cmd === 'SYST') return reply('215 UNIX Type: L8');
      if (cmd === 'EPSV') return openPassive();
      if (cmd === 'SIZE') {
        const f = files.get(arg.replace(/^\//, ''));
        return reply(f ? `213 ${f.length}` : '550 No such file');
      }
      if (cmd === 'DELE')
        return reply(files.delete(arg.replace(/^\//, '')) ? '250 Deleted' : '550 No such file');
      if (cmd === 'QUIT') {
        reply('221 Bye');
        socket.end();
        return;
      }
      if (cmd === 'LIST' || cmd === 'STOR') {
        if (cmd === 'STOR' && arg.startsWith('cache/')) return reply('553 Could not create file.');
        reply(cmd === 'LIST' ? '150 Here comes the listing' : '150 Ok to send data');
        const data = await pendingData;
        pendingData = undefined;
        if (!data) return reply('522 SSL connection failed: session reuse required');
        if (cmd === 'LIST') {
          for (const [name, content] of files)
            data.write(`-rw-r--r-- 1 root root ${content.length} Dec 14 10:00 ${name}\r\n`);
          data.end(() => reply('226 Directory send OK'));
          return;
        }
        const chunks: Buffer[] = [];
        data.on('data', (c: Buffer) => chunks.push(c));
        data.on('end', () => {
          files.set(arg.replace(/^\//, ''), Buffer.concat(chunks));
          reply('226 Transfer complete');
        });
        return;
      }
      reply('502 Command not implemented');
    };

    let queue = Promise.resolve();
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let i: number;
      while ((i = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        queue = queue.then(() => handle(line)).catch(() => undefined);
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
  return {
    port: port(control),
    files,
    dataReuse,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of dataServers) s.close();
        control.close(() => resolve());
      }),
  };
}
