// Writes a small fake .gcode.3mf for testing the upload endpoint without a slicer:
//
//   node orca-upload/make-test-3mf.ts [out file] [--plates 2]

import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { intFlag, run } from '../lib/cli.ts';
import { buildTest3mf } from './test-3mf.ts';

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { plates: { type: 'string' } },
    allowPositionals: true,
  });
  const out = positionals[0] ?? 'test-upload.gcode.3mf';
  const zip = buildTest3mf(intFlag('plates', values.plates, 1));
  writeFileSync(out, zip);
  console.log(`wrote ${out} (${zip.length} bytes)`);
}

run(main);
