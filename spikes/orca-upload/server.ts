// OrcaSlicer upload spike (AP-03): an OctoPrint look-alike that logs and stores what the slicer sends.
//
//   node orca-upload/server.ts [--port 5000] [--api-key <key>] [--host 0.0.0.0]     (run from spikes/)
//
// Files land in orca-upload/received/ (git-ignored). Nothing is ever printed.

import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CliError, intFlag, run } from '../lib/cli.ts';
import { createUploadServer } from './upload-server.ts';

const DEFAULT_OUT_DIR = fileURLToPath(new URL('./received/', import.meta.url));

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      'api-key': { type: 'string' },
      'out-dir': { type: 'string' },
    },
  });
  const port = intFlag('port', values.port, 5000);
  const host = values.host ?? '0.0.0.0';
  const outDir = values['out-dir'] ?? DEFAULT_OUT_DIR;
  const log = (line: string): void => console.log(line);
  const server = createUploadServer({
    outDir,
    log,
    ...(values['api-key'] === undefined ? {} : { apiKey: values['api-key'] }),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) =>
      reject(
        err.code === 'EADDRINUSE'
          ? new CliError(`port ${port} is already in use; try --port 5001`)
          : new CliError(`cannot listen on ${host}:${port}: ${err.message}`),
      ),
    );
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`listening on ${host}:${actualPort}; files go to ${outDir}`);
  console.log(values['api-key'] ? 'API key check: on' : 'API key check: off (any key is accepted)');
  console.log('Type one of these into OrcaSlicer as "Hostname, IP or URL":');
  console.log(`  http://127.0.0.1:${actualPort}   (slicer on this machine)`);
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) console.log(`  http://${ni.address}:${actualPort}`);
    }
  }
  console.log('Stop with Ctrl+C.');
}

run(main);
