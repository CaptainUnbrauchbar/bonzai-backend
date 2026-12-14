// FTPS to the USB stick in the printer with basic-ftp, as planned for the bridge (AP-21).
//
//   node printer/upload.ts list                       root of the stick
//   node printer/upload.ts info                       FEAT, SYST, PWD, and whether AVBL (free space) works
//   node printer/upload.ts put <local file> [--as <name on stick>]
//   node printer/upload.ts rm <name on stick> --yes
//   add --verbose to see the FTP dialogue                                       (run from spikes/)
//
// What this relies on in basic-ftp 6.2 (dist/Client.js, dist/transfer.js; checked in the installed source):
// - `secure: 'implicit'` makes access() call connectImplicitTLS(): tls.connect() on the port straight away,
//   then PBSZ 0 / PROT P, so the data channel is TLS as well.
// - Session reuse: every passive data connection is opened with tls.connect({ session }), using the latest
//   session of the control connection (ftp.tlsSessionStore, updated on the 'session' event, or
//   socket.getSession()). connectImplicitTLS() sets tlsOptions.host to the control host because Node
//   >= 24.17 only resumes a session for the host it was made for.
// - No SNI: basic-ftp never sets `servername`, and Node's tls.connect() sends SNI only when `servername`
//   is set (checked with a local TLS server on Node 26: no SNI for "localhost" or an IP either).
// - `secureOptions.rejectUnauthorized: false` accepts the self-signed certificate.
// FTP errors (basic-ftp FTPError) carry the server's reply, e.g. "553 Could not create file.", which is
// printed verbatim.

import { createReadStream, statSync } from 'node:fs';
import type { TLSSocket } from 'node:tls';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { Client, FTPError } from 'basic-ftp';
import { CliError, describeError, run } from '../lib/cli.ts';
import { loadPrinterEnv } from './env.ts';
import type { PrinterEnv } from './env.ts';

function ftpErrorText(err: unknown, env: PrinterEnv): string {
  if (err instanceof FTPError) {
    // The message is the server's reply line(s), normally starting with the code.
    return err.message.startsWith(String(err.code))
      ? `FTP error: ${err.message}`
      : `FTP error ${err.code}: ${err.message}`;
  }
  const code = (err as { code?: unknown } | null)?.code;
  const where = `${env.host}:${env.ftpsPort}`;
  if (code === 'ECONNREFUSED')
    return `connection refused by ${where}: ${describeError(err)}. Printer on, IP right, LAN Only on?`;
  if (/timeout/i.test(describeError(err))) {
    return `no answer from ${where} (${describeError(err)}). Printer on and in this network?`;
  }
  return `FTPS to ${where} failed: ${describeError(err)}`;
}

async function connect(env: PrinterEnv, verbose: boolean): Promise<Client> {
  const client = new Client(env.connectTimeoutMs);
  client.ftp.verbose = verbose;
  try {
    const welcome = await client.access({
      host: env.host,
      port: env.ftpsPort,
      user: 'bblp',
      password: env.accessCode,
      secure: 'implicit',
      secureOptions: { rejectUnauthorized: false },
    });
    const socket = client.ftp.socket as TLSSocket;
    const tlsInfo =
      typeof socket.getProtocol === 'function'
        ? `${socket.getProtocol() ?? '?'} ${socket.getCipher()?.name ?? ''}`
        : '?';
    console.log(
      `connected to ${env.host}:${env.ftpsPort} (${tlsInfo.trim()}): ${welcome.code} ${welcome.message}`,
    );
    return client;
  } catch (err) {
    client.close();
    throw new CliError(ftpErrorText(err, env));
  }
}

function formatSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${n} B`;
}

async function list(client: Client): Promise<void> {
  const entries = await client.list('/');
  if (entries.length === 0) console.log('(root is empty - is a USB stick inserted?)');
  for (const e of entries) {
    const kind = e.isDirectory ? 'dir ' : e.isSymbolicLink ? 'link' : 'file';
    console.log(`${kind}  ${String(e.size).padStart(10)}  ${e.rawModifiedAt.padEnd(14)}  ${e.name}`);
  }
}

async function info(client: Client): Promise<void> {
  for (const command of ['FEAT', 'SYST', 'PWD', 'AVBL', 'AVBL /']) {
    try {
      const res = await client.send(command);
      console.log(`${command} -> ${res.code} ${res.message}`);
    } catch (err) {
      console.log(`${command} -> ${err instanceof FTPError ? err.message : describeError(err)}`);
    }
  }
}

async function put(client: Client, localPath: string, remoteName: string): Promise<void> {
  let size: number;
  try {
    size = statSync(localPath).size;
  } catch {
    throw new CliError(`local file not found: ${localPath}`);
  }
  console.log(`uploading ${localPath} (${formatSize(size)}) as /${remoteName} ...`);
  let lastPrint = 0;
  let reuseReported = false;
  client.trackProgress((p) => {
    const data = client.ftp.dataSocket as TLSSocket | undefined;
    if (!reuseReported && data && typeof data.isSessionReused === 'function' && data.encrypted) {
      // Only meaningful once the data channel's handshake is done; printed once.
      if (data.getProtocol()) {
        reuseReported = true;
        console.log(
          `data channel: ${data.getProtocol() ?? '?'}, TLS session reused: ${data.isSessionReused()}`,
        );
      }
    }
    if (Date.now() - lastPrint > 1000) {
      lastPrint = Date.now();
      console.log(`  ${formatSize(p.bytes)} / ${formatSize(size)}`);
    }
  });
  const started = Date.now();
  // Streamed from disk; the file is never held in memory as a whole.
  await client.uploadFrom(createReadStream(localPath), remoteName);
  client.trackProgress();
  const seconds = (Date.now() - started) / 1000;
  console.log(`uploaded in ${seconds.toFixed(1)} s (${formatSize(size / Math.max(seconds, 0.001))}/s)`);
  const remoteSize = await client.size(remoteName);
  if (remoteSize === size) console.log(`size check OK: ${remoteSize} bytes on the printer`);
  else throw new CliError(`size check FAILED: local ${size} bytes, printer reports ${remoteSize} bytes`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      as: { type: 'string' },
      yes: { type: 'boolean' },
      verbose: { type: 'boolean' },
    },
    allowPositionals: true,
  });
  const [command, arg] = positionals;
  const usage =
    'usage: node printer/upload.ts list | info | put <local file> [--as <name>] | rm <name> --yes';
  if (command === undefined) throw new CliError(usage);
  if ((command === 'put' || command === 'rm') && arg === undefined) throw new CliError(usage);
  if (command === 'rm' && values.yes !== true) {
    console.log(`DRY RUN - would delete /${arg ?? ''} on the USB stick. Add --yes to delete it.`);
    return;
  }
  if (!['list', 'info', 'put', 'rm'].includes(command))
    throw new CliError(`unknown command "${command}"\n${usage}`);

  const env = loadPrinterEnv();
  const client = await connect(env, values.verbose === true);
  try {
    if (command === 'list') await list(client);
    else if (command === 'info') await info(client);
    else if (command === 'put') await put(client, arg ?? '', values.as ?? basename(arg ?? ''));
    else if (command === 'rm') {
      await client.remove(arg ?? '');
      console.log(`deleted /${arg ?? ''}`);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(ftpErrorText(err, env));
  } finally {
    client.close();
  }
}

run(main);
