// The firmware update of the printer or an AMS (`upgrade_state`, AP-44 safety of the smart plug): which values mean "an
// update is running", that a partial report keeps the last value, and that every recording reads as "no update".
// Every recording has the same resting object (status IDLE, dis_state 0, module ""); the running values come from
// ha-bambulab (MIT) and are the conservative reading (src/services/printer/model.ts, `decodeUpdate`).

import { describe, expect, it } from 'vitest';
import { decodeUpdate } from '../../src/services/printer/model.ts';
import type { JsonObject } from '../../src/services/printer/report.ts';
import { initialPrinterState, readingOf, reducePrinterState } from '../../src/services/printer/state.ts';
import { PrinterReadingSchema } from '../../src/shared/printer.ts';
import { recordingFiles, replay } from './recordings.ts';

const upgrade = (values: JsonObject): JsonObject => ({ upgrade_state: { sequence_id: 0, ...values } });

describe('what upgrade_state says about an update', () => {
  it.each([
    ['the idle object of the recordings', { status: 'IDLE', dis_state: 0, module: '', progress: '0' }],
    [
      'a finished update whose result stays (P1 sample)',
      { status: 'UPGRADE_SUCCESS', dis_state: 1, progress: '100' },
    ],
    ['a finished update (X1 sample)', { status: 'UPGRADE_SUCCESS', dis_state: 3, progress: '100' }],
    ['a failed one', { status: 'UPGRADE_FAIL', dis_state: 1, progress: '40' }],
    ['a failed download', { status: 'DOWNLOAD_FAIL', dis_state: 0 }],
    ['a new version offered only', { status: 'IDLE', dis_state: 1, new_version_state: 1 }],
    ['a lower-case idle', { status: 'idle' }],
  ])('%s: not updating', (_name, values) => {
    expect(decodeUpdate(upgrade(values)).updating).toBe(false);
  });

  it.each([
    ['downloading', { status: 'DOWNLOADING', progress: '12', module: 'ota' }],
    ['flashing', { status: 'FLASHING', progress: '80', module: 'ota' }],
    ['a request just made', { status: 'UPGRADE_REQUEST' }],
    ['a status the bridge has not seen (unsure counts as running)', { status: 'PRE_FLASH_VERIFY' }],
    ['the display state "in progress" whatever the status says', { status: 'IDLE', dis_state: 2 }],
    ['the display state alone', { dis_state: 2 }],
  ])('%s: updating', (_name, values) => {
    expect(decodeUpdate(upgrade(values)).updating).toBe(true);
  });

  it('names the module of a running update, and none when it is not named or nothing runs', () => {
    expect(decodeUpdate(upgrade({ status: 'FLASHING', module: 'ams/0' }))).toEqual({
      updating: true,
      update_module: 'ams/0',
    });
    expect(decodeUpdate(upgrade({ status: 'FLASHING', module: '' }))).toEqual({
      updating: true,
      update_module: null,
    });
    expect(decodeUpdate(upgrade({ status: 'UPGRADE_SUCCESS', module: 'ota' }))).toEqual({
      updating: false,
      update_module: null,
    });
  });

  it('knows nothing without upgrade_state, or with one that names neither status nor dis_state', () => {
    expect(decodeUpdate({})).toEqual({ updating: null, update_module: null });
    expect(decodeUpdate({ upgrade_state: 'FLASHING' })).toEqual({ updating: null, update_module: null });
    expect(decodeUpdate(upgrade({ progress: '50', module: 'ota' }))).toEqual({
      updating: null,
      update_module: null,
    });
  });
});

describe('the update in the merged state', () => {
  const at = (n: number) => `2026-12-19T10:00:${String(n).padStart(2, '0')}Z`;
  const status = (print: JsonObject) => ({
    print: { command: 'push_status', gcode_state: 'IDLE', ...print },
  });

  it('keeps the last value across partial reports, an outage and a report without upgrade_state', () => {
    let state = reducePrinterState(initialPrinterState(null), { type: 'connected', at: at(0) });
    state = reducePrinterState(state, {
      type: 'message',
      at: at(1),
      payload: status(upgrade({ status: 'FLASHING', progress: '30', module: 'ota' })),
    });
    expect(readingOf(state).update).toEqual({ running: true, module: 'ota' });

    // A partial report of something else, and a partial one of the update that leaves status out.
    state = reducePrinterState(state, { type: 'message', at: at(2), payload: status({ mc_percent: 0 }) });
    expect(readingOf(state).update).toEqual({ running: true, module: 'ota' });
    state = reducePrinterState(state, {
      type: 'message',
      at: at(3),
      payload: status(upgrade({ progress: '55' })),
    });
    expect(readingOf(state).update).toEqual({ running: true, module: 'ota' });

    // The printer goes away (it restarts during the update): the last value stays.
    state = reducePrinterState(state, { type: 'disconnected', at: at(4) });
    expect(readingOf(state).update).toEqual({ running: true, module: 'ota' });

    // Only the printer's own word ends it.
    state = reducePrinterState(state, { type: 'connected', at: at(5) });
    state = reducePrinterState(state, {
      type: 'message',
      at: at(6),
      payload: status(upgrade({ status: 'UPGRADE_SUCCESS', progress: '100' })),
    });
    expect(readingOf(state).update).toEqual({ running: false, module: null });
  });

  it('is unknown before any report and while the reports have no upgrade_state', () => {
    const empty = readingOf(initialPrinterState(null));
    expect(empty.update).toBeUndefined();
    const state = reducePrinterState(initialPrinterState(null), {
      type: 'message',
      at: at(1),
      payload: status({}),
    });
    expect(readingOf(state).update).toEqual({ running: null, module: null });
    expect(PrinterReadingSchema.parse(readingOf(state)).update).toEqual({ running: null, module: null });
  });
});

describe('the recordings', () => {
  it.each(recordingFiles())('%s: no update runs in any report', (file) => {
    const steps = replay(file);
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) expect(step.reading.update).toEqual({ running: false, module: null });
  });
});
