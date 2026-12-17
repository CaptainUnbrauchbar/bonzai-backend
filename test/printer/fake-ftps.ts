// A fake implicit-FTPS server on 127.0.0.1 for testing the `basic-ftp` adapter (AP-21) without touching a real
// printer. Mimics the P2S vsFTPd 3.0.5 behaviour seen in spike B, with one difference: both channels use TLS 1.2
// with shared ticket keys, so that the tests can see the adapter offer the session on the data channel (the P2S
// used TLS 1.3 there and worked without reuse).
//   - Implicit TLS with a throw-away self-signed certificate
//   - Records SNI (`servername`) on control and data connections and whether the data channel reused the session
//   - Enforces user `bblp` + access code, root-only writes (553 for paths with `/`), no `AVBL` (500)
//   - Supports fault injection: 553 (no stick), 552 (disk full), size mismatch, a mid-upload drop of the data
//     connection or of both connections (each leaves the partial file on the stick, as vsFTPd does), bad auth

import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createServer, type Server, type TLSSocket } from 'node:tls';
import { generate } from 'selfsigned';

export const FTPS_TEST_ACCESS_CODE = 'test-ftps-secret-code';

let cachedCert: Promise<{ key: string; cert: string }> | null = null;

function testCertificate() {
  cachedCert ??= generate([{ name: 'commonName', value: 'printer.example' }], {
    keySize: 2048,
    algorithm: 'sha256',
  }).then((pems) => ({ key: pems.private, cert: pems.cert }));
  return cachedCert;
}

export type FakeStickEntry = {
  data: Buffer;
  isDirectory?: boolean;
  modifiedAt: Date;
};

export type FakeFtpsFault =
  'refuse_553' | 'refuse_552' | 'drop_mid_upload' | 'drop_control_mid_upload' | 'wrong_size' | null;

export type FakeFtpsServer = {
  port: number;
  files: Map<string, FakeStickEntry>;
  commands: string[];
  controlServerNames: (string | false | null)[];
  dataServerNames: (string | false | null)[];
  dataSessionReused: boolean[];
  /** The most control connections open at the same time since the start. */
  readonly maxConcurrentControl: number;
  setFault(fault: FakeFtpsFault): void;
  close(): Promise<void>;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatLsLine(name: string, entry: FakeStickEntry): string {
  const mode = entry.isDirectory ? 'drwxr-xr-x' : '-rw-r--r--';
  const size = entry.isDirectory ? 0 : entry.data.length;
  const d = entry.modifiedAt;
  const mon = MONTHS[d.getUTCMonth()] ?? 'Jan';
  const day = String(d.getUTCDate()).padStart(2, ' ');
  const year = String(d.getUTCFullYear());
  return `${mode} 1 root root ${size} ${mon} ${day} ${year} ${name}`;
}

export async function startFakeFtpsServer(
  options: {
    accessCode?: string;
    initialFiles?: Record<string, FakeStickEntry>;
  } = {},
): Promise<FakeFtpsServer> {
  const accessCode = options.accessCode ?? FTPS_TEST_ACCESS_CODE;
  const { key, cert } = await testCertificate();
  // Shared ticket keys let Node resume the control connection's TLS 1.2 session on passive data sockets.
  const ticketKeys = randomBytes(48);

  const files = new Map<string, FakeStickEntry>(Object.entries(options.initialFiles ?? {}));
  const commands: string[] = [];
  const controlServerNames: (string | false | null)[] = [];
  const dataServerNames: (string | false | null)[] = [];
  const dataSessionReused: boolean[] = [];
  const activeSockets = new Set<TLSSocket>();
  const dataServers = new Set<Server>();
  let fault: FakeFtpsFault = null;
  let openControl = 0;
  let maxConcurrentControl = 0;

  const server = createServer(
    { key, cert, ticketKeys, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' },
    (ctrl) => {
      activeSockets.add(ctrl);
      controlServerNames.push(ctrl.servername);
      openControl += 1;
      maxConcurrentControl = Math.max(maxConcurrentControl, openControl);
      ctrl.once('close', () => {
        openControl -= 1;
      });

      let user = '';
      let authed = false;
      let buffer = '';
      let pendingDataServer: Server | null = null;
      let pendingDataSocket: Promise<TLSSocket> | null = null;

      const send = (line: string) => {
        if (!ctrl.destroyed) ctrl.write(`${line}\r\n`);
      };

      const closePendingData = () => {
        if (pendingDataServer) {
          const s = pendingDataServer;
          pendingDataServer = null;
          dataServers.delete(s);
          s.close();
        }
        pendingDataSocket = null;
      };

      const openPassive = async (): Promise<number> => {
        closePendingData();
        let resolveSocket!: (sock: TLSSocket) => void;
        let rejectSocket!: (err: Error) => void;
        pendingDataSocket = new Promise<TLSSocket>((res, rej) => {
          resolveSocket = res;
          rejectSocket = rej;
        });
        const ds = createServer(
          { key, cert, ticketKeys, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' },
          (dataSock) => {
            activeSockets.add(dataSock);
            dataServerNames.push(dataSock.servername);
            dataSessionReused.push(dataSock.isSessionReused());
            dataSock.on('close', () => activeSockets.delete(dataSock));
            resolveSocket(dataSock);
          },
        );
        ds.on('error', (err) => rejectSocket(err));
        pendingDataServer = ds;
        dataServers.add(ds);
        await new Promise<void>((resolve) => ds.listen(0, '127.0.0.1', resolve));
        return (ds.address() as AddressInfo).port;
      };

      const handleLine = async (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        const space = line.indexOf(' ');
        const verb = (space === -1 ? line : line.slice(0, space)).toUpperCase();
        const arg = space === -1 ? '' : line.slice(space + 1);
        commands.push(verb === 'PASS' ? 'PASS ***' : line);

        if (verb === 'USER') {
          user = arg;
          send('331 Please specify the password.');
          return;
        }
        if (verb === 'PASS') {
          if (user === 'bblp' && arg === accessCode) {
            authed = true;
            send('230 Login successful.');
          } else {
            send('530 Login incorrect.');
          }
          return;
        }
        if (verb === 'QUIT') {
          send('221 Goodbye.');
          closePendingData();
          ctrl.end();
          return;
        }
        if (verb === 'PBSZ') {
          send('200 PBSZ set to 0.');
          return;
        }
        if (verb === 'PROT') {
          send('200 PROT now Private.');
          return;
        }
        if (!authed) {
          send('530 Please login with USER and PASS.');
          return;
        }

        switch (verb) {
          case 'FEAT':
            send('211-Features:\r\n EPSV\r\n PASV\r\n PBSZ\r\n PROT\r\n SIZE\r\n UTF8\r\n211 End');
            break;
          case 'OPTS':
            send('200 Always in UTF8 mode.');
            break;
          case 'SYST':
            send('215 UNIX Type: L8');
            break;
          case 'PWD':
            send('257 "/" is the current directory');
            break;
          case 'TYPE':
            send('200 Switching to Binary mode.');
            break;
          case 'CWD':
            send(
              arg === '/' || arg === ''
                ? '250 Directory successfully changed.'
                : '550 Failed to change directory.',
            );
            break;
          case 'AVBL':
            send('500 Unknown command.');
            break;
          case 'EPSV': {
            const port = await openPassive();
            send(`229 Entering Extended Passive Mode (|||${port}|)`);
            break;
          }
          case 'PASV': {
            const port = await openPassive();
            send(`227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 0xff})`);
            break;
          }
          case 'LIST': {
            const dataPromise = pendingDataSocket;
            if (!dataPromise) {
              send('425 Use PASV or EPSV first.');
              return;
            }
            send('150 Here comes the directory listing.');
            const dataSock = await dataPromise;
            const listing = [...files.entries()]
              .map(([name, entry]) => formatLsLine(name, entry))
              .join('\r\n');
            dataSock.end(listing ? `${listing}\r\n` : '');
            await new Promise<void>((resolve) => dataSock.once('close', resolve));
            closePendingData();
            send('226 Directory send OK.');
            break;
          }
          case 'STOR': {
            const target = arg.startsWith('/') ? arg.slice(1) : arg;
            if (fault === 'refuse_553' || target.includes('/') || target.includes('\\') || target === '') {
              closePendingData();
              send('553 Could not create file.');
              return;
            }
            if (fault === 'refuse_552') {
              closePendingData();
              send('552 Disk full.');
              return;
            }
            const dataPromise = pendingDataSocket;
            if (!dataPromise) {
              send('425 Use PASV or EPSV first.');
              return;
            }
            send('150 Ok to send data.');
            const dataSock = await dataPromise;
            const chunks: Buffer[] = [];
            let dropped = false;
            await new Promise<void>((resolve) => {
              dataSock.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
                if (fault === 'drop_mid_upload' || fault === 'drop_control_mid_upload') {
                  dropped = true;
                  dataSock.destroy();
                }
              });
              dataSock.once('close', resolve);
              dataSock.once('error', () => resolve());
            });
            closePendingData();
            files.set(target, { data: Buffer.concat(chunks), modifiedAt: new Date() });
            if (dropped && fault === 'drop_control_mid_upload') {
              ctrl.destroy();
              return;
            }
            if (dropped) {
              send('426 Failure reading network stream.');
              return;
            }
            send('226 Transfer complete.');
            break;
          }
          case 'SIZE': {
            const target = arg.startsWith('/') ? arg.slice(1) : arg;
            const entry = files.get(target);
            if (!entry || entry.isDirectory) {
              send('550 Could not get file size.');
              return;
            }
            const reported = fault === 'wrong_size' ? Math.max(0, entry.data.length - 17) : entry.data.length;
            send(`213 ${reported}`);
            break;
          }
          case 'DELE': {
            const target = arg.startsWith('/') ? arg.slice(1) : arg;
            if (files.delete(target)) send('250 Delete operation successful.');
            else send('550 Delete operation failed.');
            break;
          }
          default:
            send('500 Unknown command.');
        }
      };

      // Process commands strictly sequentially per control connection.
      let chain = Promise.resolve();
      ctrl.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let nl = buffer.indexOf('\n');
        while (nl !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          chain = chain
            .then(() => handleLine(line))
            .catch(() => {
              send('421 Service not available.');
              ctrl.destroy();
            });
          nl = buffer.indexOf('\n');
        }
      });

      ctrl.on('close', () => {
        activeSockets.delete(ctrl);
        closePendingData();
      });
      ctrl.on('error', () => {
        activeSockets.delete(ctrl);
        closePendingData();
      });

      send('220 Fake P2S FTPS (vsFTPd 3.0.5)');
    },
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    port,
    files,
    commands,
    controlServerNames,
    dataServerNames,
    dataSessionReused,
    get maxConcurrentControl() {
      return maxConcurrentControl;
    },
    setFault: (next) => {
      fault = next;
    },
    close: async () => {
      for (const sock of activeSockets) sock.destroy();
      for (const ds of dataServers) ds.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
