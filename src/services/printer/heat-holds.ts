// The heater holds of the extended control (the 30-minute limit, ./extended-control.ts) in a small JSON file in
// `DATA_DIR`, so that a restart – every deploy is one – does not forget a heater the bridge switched on. Not the
// database: the holds are a few bytes of state of the control, written whenever one begins or ends.
//
// The file is an array of `{ heater, expected, off_at }`. It is written to a temporary file and renamed, so that a
// crash leaves the old file or the new one, never half of one. A file that cannot be read or holds anything else
// counts as empty (logged); a write that fails is logged, and the holds go on in memory.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { Logger } from '../../lib/log.ts';
import { HEATERS } from '../../shared/control.ts';
import type { HeatHoldStore, StoredHeatHold } from './extended-control.ts';

export const HEAT_HOLDS_FILE = 'heat-holds.json';

const StoredHoldsSchema = z.array(
  z.object({
    heater: z.enum(HEATERS),
    expected: z.number().int().min(0).nullable(),
    off_at: z.iso.datetime(),
  }),
);

export function createHeatHoldFile(path: string, log: Logger): HeatHoldStore {
  return {
    load(): StoredHeatHold[] {
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (err) {
        if ((err as { code?: unknown }).code !== 'ENOENT') {
          log.warn('The heater holds could not be read: none are armed again', { err_code: errCode(err) });
        }
        return [];
      }
      try {
        const parsed = StoredHoldsSchema.safeParse(JSON.parse(text));
        if (parsed.success) return parsed.data;
      } catch {
        // Not JSON: as below.
      }
      log.warn('The heater holds file holds something else: none are armed again');
      return [];
    },

    save(holds) {
      const temporary = `${path}.tmp`;
      try {
        writeFileSync(temporary, `${JSON.stringify(holds)}\n`, 'utf8');
        renameSync(temporary, path);
      } catch (err) {
        log.warn('The heater holds could not be written: they go on in memory only', {
          err_code: errCode(err),
        });
      }
    },
  };
}

function errCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}
