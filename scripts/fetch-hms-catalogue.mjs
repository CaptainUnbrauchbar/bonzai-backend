// Fetches the HMS texts (AP-43) and writes the catalogue the bridge reads at start: ha-bambulab's lists of Bambu
// Lab's HMS texts in English and German at a pinned commit (src/services/hms/build.ts says why they are fetched and
// never committed). Run at setup time – the Ansible role does it at every run – and again to refresh; the bridge reads
// the file at its next start and needs no network for it.
//
//   node scripts/fetch-hms-catalogue.mjs [--out <file>] [--ref <commit of ha-bambulab>]
//
// --out  where to write, default data/hms-catalogue.json (the data folder of `npm run dev`); on the server
//        <DATA_DIR>/hms-catalogue.json
// --ref  another commit of ha-bambulab than the pinned one
//
// Writes the file only when both lists arrived and are valid, through a temporary file, so a failed run keeps the
// texts there were. The same commit gives the same file byte for byte. Exit code 1 on any failure.

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { buildHmsCatalogue, haBambulabListUrl, HA_BAMBULAB } from '../src/services/hms/build.ts';
import { CATALOGUE_LANGUAGES, HMS_CATALOGUE_FILE } from '../src/services/hms/catalogue.ts';

/** A list is about 150 kB packed and 1.7 MB unpacked; anything far beyond is not one. */
const MAX_PACKED_BYTES = 8 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

async function fetchList(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'bruno-bridge' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const tooLarge = () => new Error(`${url} is larger than expected`);
  // Refused before reading when the answer says its size, and cut off while reading when it does not or lies:
  // leaving the loop by the throw cancels the rest of the stream.
  if (Number(response.headers.get('content-length') ?? 0) > MAX_PACKED_BYTES) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_PACKED_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  const packed = Buffer.concat(chunks);
  return JSON.parse(gunzipSync(packed, { maxOutputLength: MAX_UNPACKED_BYTES }).toString('utf8'));
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', default: `data/${HMS_CATALOGUE_FILE}` },
      ref: { type: 'string', default: HA_BAMBULAB.ref },
    },
  });
  if (!/^[0-9a-f]{40}$/.test(values.ref)) throw new Error('--ref must be a full commit id (40 hex digits)');

  const lists = {};
  for (const language of CATALOGUE_LANGUAGES)
    lists[language] = await fetchList(haBambulabListUrl(language, values.ref));
  const catalogue = buildHmsCatalogue(lists, { ref: values.ref });
  const json = JSON.stringify(catalogue);

  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  const temporary = `${out}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, json);
    renameSync(temporary, out);
  } finally {
    rmSync(temporary, { force: true });
  }
  const size = Buffer.byteLength(json);
  console.log(
    `HMS texts written: ${Object.keys(catalogue.hms).length} HMS codes, ` +
      `${Object.keys(catalogue.print_error).length} print_error codes, ${size} bytes ` +
      `(${HA_BAMBULAB.name} ${values.ref.slice(0, 10)}, texts for the ${catalogue.model})`,
  );
}

main().catch((err) => {
  console.error(`The HMS texts could not be fetched: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
});
