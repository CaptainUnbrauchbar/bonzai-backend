// NFC spike (AP-02), Node variant with nfc-pcsc (MIT). UNTESTED: written against the library's documented
// API and source without a reader and without pcsc-lite; whether it builds and works is what the spike finds.
//
//   cd spikes/nfc/node && npm install          (builds @pokusew/pcsclite; needs build-essential, libpcsclite-dev)
//   node openspool.ts readers | uid | read | dump | watch
//   node openspool.ts write --type PLA --color FFAA00 --brand Generic --min-temp 190 --max-temp 220 [--dry-run]
//   options: --reader <index or part of the name> (default: the contactless slot)  --timeout <seconds>
//
// Uses the same pure NDEF code as the tests (../ndef.ts). Pages 0-3 and lock bytes are never written.
// nfc-pcsc's read()/write() send FF B0 / FF D6 (ACR1552U reference manual V1.09, sections 5.3.3.4/5.3.3.5).

import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import {
  assertNoLockBits,
  bytesNeeded,
  dynamicLockPage,
  hex,
  openSpoolJson,
  openSpoolTagBytes,
  pageWrites,
  parseCapabilityContainer,
  parseOpenSpool,
} from '../ndef.ts';
import { chooseReader, formatReaderList, ReaderChoiceError } from '../reader-choice.ts';
import type { Card, NfcPcscModule, NfcReader } from './nfc-pcsc-types.ts';

/** How long to collect the readers nfc-pcsc reports before choosing one. */
const READER_SETTLE_MS = 2000;

// createRequire instead of `import`: nfc-pcsc is CommonJS with a native dependency; a failed build should
// end in one clear message, not in a module-loader stack trace.
function loadNfcPcsc(): NfcPcscModule {
  try {
    return createRequire(import.meta.url)('nfc-pcsc') as NfcPcscModule;
  } catch (err) {
    throw new Error(
      `nfc-pcsc could not be loaded (${(err as Error).message.split('\n')[0]}). Run "npm install" in spikes/nfc/node; ` +
        'on Debian it needs build-essential, python3 and libpcsclite-dev. Note the result in the README table.',
    );
  }
}

const time = (): string => new Date().toISOString().slice(11, 19);

function fail(message: string): never {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
}

async function read4(reader: NfcReader, page: number): Promise<Uint8Array> {
  const data = await reader.read(page, 16, 4, 16);
  if (data.length < 16) throw new Error(`read of page ${page} returned ${data.length} bytes`);
  return Uint8Array.from(data.subarray(0, 16));
}

async function readArea(reader: NfcReader, dataAreaBytes: number): Promise<Uint8Array> {
  let area = await read4(reader, 4);
  const needed = Math.min(bytesNeeded(area), dataAreaBytes);
  while (area.length < needed) {
    const next = await read4(reader, 4 + area.length / 4);
    const joined = new Uint8Array(area.length + next.length);
    joined.set(area);
    joined.set(next, area.length);
    area = joined;
  }
  return area.subarray(0, dataAreaBytes);
}

type Values = Record<string, string | boolean | undefined>;

async function onTag(command: string, reader: NfcReader, card: Card, values: Values): Promise<void> {
  console.log(
    `tag: ATR ${card.atr ? hex(card.atr) : '?'}, standard ${card.standard ?? '?'}, UID ${card.uid ?? '?'}`,
  );
  if (command === 'uid') return;
  const head = await read4(reader, 0);
  const page2 = head.subarray(8, 12);
  const cc = head.subarray(12, 16);
  console.log(`CC (page 3): ${hex(cc)}`);
  if (command === 'dump') {
    for (let page = 0; page < 0x87; page += 4) {
      try {
        const data = await read4(reader, page);
        for (let k = 0; k < 4; k++) console.log(`page ${page + k}: ${hex(data.subarray(4 * k, 4 * k + 4))}`);
      } catch (err) {
        console.log(`page ${page}: ${(err as Error).message}`);
        break;
      }
    }
    return;
  }
  if (command === 'read') {
    const dataArea = cc[0] === 0xe1 ? (cc[2] ?? 0) * 8 : 16;
    const area = await readArea(reader, dataArea);
    console.log(`OpenSpool: ${JSON.stringify(parseOpenSpool(area))}`);
    return;
  }
  // write
  const content = openSpoolTagBytes(tagInput(values));
  const dataArea = parseCapabilityContainer(cc).dataAreaBytes;
  const lockPage = dynamicLockPage(dataArea);
  let dynamic: Uint8Array | undefined;
  if (lockPage !== undefined) {
    try {
      dynamic = (await read4(reader, lockPage)).subarray(0, 4);
      console.log(`dynamic lock bytes (page 0x${lockPage.toString(16)}): ${hex(dynamic)}`);
    } catch (err) {
      console.log(`could not read the dynamic lock bytes (${(err as Error).message}); continuing`);
    }
  }
  assertNoLockBits(page2, dynamic);
  const writes = pageWrites(content, dataArea, await read4(reader, 4));
  // One page after the other (nfc-pcsc's write() would send them in parallel).
  for (const w of writes) {
    await reader.write(w.page, Buffer.from(w.data), 4);
    console.log(`wrote page ${w.page}: ${hex(w.data)}`);
  }
  console.log(`read back: ${JSON.stringify(parseOpenSpool(await readArea(reader, dataArea)))}`);
  console.log('OK - now read the tag with a phone (record type application/json)');
}

function tagInput(values: Values): {
  type: string;
  colorHex: string;
  brand: string;
  minTemp: number;
  maxTemp: number;
} {
  const need = (name: string): string => {
    const v = values[name];
    if (typeof v !== 'string' || v === '') fail(`--${name} is required`);
    return v;
  };
  return {
    type: need('type'),
    colorHex: need('color'),
    brand: need('brand'),
    minTemp: Number(need('min-temp')),
    maxTemp: Number(need('max-temp')),
  };
}

function main(): void {
  const { values, positionals } = parseArgs({
    options: {
      reader: { type: 'string' },
      timeout: { type: 'string' },
      type: { type: 'string' },
      color: { type: 'string' },
      brand: { type: 'string' },
      'min-temp': { type: 'string' },
      'max-temp': { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
    allowPositionals: true,
  });
  const command = positionals[0];
  if (!command || !['readers', 'uid', 'read', 'dump', 'write', 'watch'].includes(command)) {
    fail(
      'usage: node openspool.ts readers | uid | read | dump | watch | write --type .. --color .. --brand .. --min-temp .. --max-temp ..',
    );
  }
  if (command === 'write') {
    const input = tagInput(values);
    console.log(`JSON: ${openSpoolJson(input)}`);
    if (values['dry-run']) {
      for (const w of pageWrites(openSpoolTagBytes(input), 496))
        console.log(`would write page ${w.page}: ${hex(w.data)}`);
      console.log('dry run (planned for a blank NTAG215): nothing written');
      return;
    }
  }

  const { NFC } = loadNfcPcsc();
  const nfc = new NFC();
  const timeoutS = Number(values.timeout ?? '30');
  const wanted = typeof values.reader === 'string' ? values.reader : undefined;
  // nfc-pcsc reports readers one by one. Collect them for a moment, then choose with the same rules as the
  // Python variant (../reader-choice.ts). Indexes are in the order nfc-pcsc reported the readers.
  const readers: NfcReader[] = [];
  const lastCard = new Map<NfcReader, Card>();
  let chosen: NfcReader | undefined;
  let busy = false;

  const start = (reader: NfcReader, card: Card): void => {
    if (busy) return;
    busy = true;
    onTag(command, reader, card, values)
      .then(() => {
        clearTimeout(timer);
        nfc.close();
        process.exit(0);
      })
      .catch((err: unknown) => fail((err as Error).message));
  };

  nfc.on('reader', (reader) => {
    const name = reader.reader.name;
    readers.push(reader);
    console.log(`${time()} reader plugged in: [${readers.length - 1}] ${name}`);
    reader.on('card', (card) => {
      lastCard.set(reader, card);
      if (command === 'watch') {
        console.log(
          `${time()} tag on ${name}: UID ${card.uid ?? '?'}, ATR ${card.atr ? hex(card.atr) : '?'}`,
        );
      } else if (reader === chosen) {
        start(reader, card);
      }
    });
    reader.on('card.off', () => {
      lastCard.delete(reader);
      console.log(`${time()} tag removed from ${name}`);
    });
    reader.on('error', (err) => console.log(`${time()} reader error on ${name}: ${err.message}`));
    reader.on('end', () => console.log(`${time()} reader UNPLUGGED: ${name}`));
  });
  nfc.on('error', (err) =>
    console.log(`${time()} PC/SC error: ${err.message} (pcscd running? in the group pcsc-access over SSH?)`),
  );

  const timer =
    command === 'watch'
      ? undefined
      : setTimeout(
          () => fail(`no tag within ${timeoutS} s (is the reader plugged in? try pcsc_scan)`),
          timeoutS * 1000,
        );

  if (command === 'watch') {
    console.log(
      `${time()} watching all readers - unplug and replug the reader to test hot-plug. Ctrl+C to stop.`,
    );
    return;
  }
  setTimeout(() => {
    const names = readers.map((r) => r.reader.name);
    if (command === 'readers') {
      console.log(`readers:\n${formatReaderList(names)}`);
      try {
        const index = chooseReader(names, wanted);
        console.log(`would use: [${index}] ${names[index] ?? ''}`);
      } catch (err) {
        console.log(`no default choice: ${(err as Error).message.split('\n')[0] ?? ''}`);
      }
      nfc.close();
      process.exit(0);
    }
    let index: number;
    try {
      index = chooseReader(names, wanted);
    } catch (err) {
      if (err instanceof ReaderChoiceError) fail(err.message);
      throw err;
    }
    chosen = readers[index];
    console.log(`using [${index}] ${names[index] ?? ''} - hold a tag on it ...`);
    const waiting = chosen ? lastCard.get(chosen) : undefined;
    if (chosen && waiting) start(chosen, waiting);
  }, READER_SETTLE_MS);
}

try {
  main();
} catch (err) {
  fail((err as Error).message);
}
