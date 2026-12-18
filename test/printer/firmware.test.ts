import { describe, expect, it } from 'vitest';
import type { Logger } from '../../src/lib/log.ts';
import {
  compareFirmware,
  firmwareCheck,
  firmwareStatus,
  TESTED_FIRMWARE,
  watchFirmware,
} from '../../src/services/printer/firmware.ts';
import { createPrinterStateStore, type PrinterStateStore } from '../../src/services/printer/state.ts';
import { PrinterReadingSchema } from '../../src/shared/printer.ts';
import { replay } from './recordings.ts';

// The firmware guard (scope, section 4 item 1): the bridge says when the printer runs another firmware than the one it
// was tested with – in the snapshot and once per connection in the log – and refuses nothing.

const version = (printer: string) => ({
  info: {
    command: 'get_version',
    module: [
      { name: 'ota', product_name: 'Bambu Lab P2S', sw_ver: printer },
      { name: 'n3f/0', product_name: 'AMS 2 Pro (1)', sw_ver: TESTED_FIRMWARE.ams_2_pro },
    ],
  },
});
const status = { print: { command: 'push_status', gcode_state: 'IDLE', stg_cur: -1 } };

function recordingLog() {
  const warnings: { msg: string; fields?: Record<string, unknown> }[] = [];
  const log: Pick<Logger, 'warn'> = { warn: (msg, fields) => warnings.push({ msg, fields }) };
  return { log, warnings };
}

let clock = 0;
const at = () => new Date(Date.parse('2026-12-18T10:00:00Z') + 1000 * clock++).toISOString();
const connect = (store: PrinterStateStore) => store.handle({ type: 'connected', at: at() });
const send = (store: PrinterStateStore, payload: unknown) =>
  store.handle({ type: 'message', at: at(), payload });

describe('the firmware guard', () => {
  it('names the firmware of the recordings as the tested one', () => {
    expect(TESTED_FIRMWARE).toMatchObject({
      printer: '01.03.00.00',
      ams_2_pro: '05.00.22.22',
      filament_buffer: '01.01.16.19',
    });
    expect(TESTED_FIRMWARE.confirmed_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // The recordings were made on the tested firmware: every reading says so once the printer named its version.
    const steps = replay('print-ams');
    expect(steps.at(-1)?.reading.firmware.check).toEqual({
      status: 'tested',
      tested: '01.03.00.00',
      tested_on: TESTED_FIRMWARE.confirmed_on,
    });
  });

  it.each([
    ['01.03.00.00', 'tested'],
    ['01.02.00.00', 'older'],
    ['01.02.99.99', 'older'],
    ['01.03.00.01', 'newer'],
    ['01.10.00.00', 'newer'],
    ['02.00.00.00', 'newer'],
    // A version of another length compares segment by segment, the missing ones as 0.
    ['01.03', 'tested'],
    [null, 'unknown'],
    ['', 'unknown'],
    ['01.03.00.00-beta', 'unknown'],
  ] as const)('%s is %s', (printer, expected) => {
    expect(firmwareStatus(printer)).toBe(expected);
    expect(firmwareCheck(printer).status).toBe(expected);
  });

  it('compares numerically, not as text', () => {
    expect(compareFirmware('01.10.00.00', '01.09.00.00')).toBe(1);
    expect(compareFirmware('1.3.0.0', '01.03.00.00')).toBe(0);
    expect(compareFirmware('01.03.x', '01.03.00.00')).toBeNull();
  });

  it('carries the check in the reading: unknown until the printer names its version', () => {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: at() });
    expect(store.current().firmware.check?.status).toBe('unknown');

    connect(store);
    send(store, status);
    expect(store.current().firmware.check?.status).toBe('unknown');

    send(store, version('01.04.00.00'));
    expect(store.current().firmware).toMatchObject({
      printer: '01.04.00.00',
      check: { status: 'newer', tested: TESTED_FIRMWARE.printer },
    });
    expect(PrinterReadingSchema.safeParse(store.current()).success).toBe(true);
  });

  it('warns once per connection about another firmware, not per report', () => {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: at() });
    const { log, warnings } = recordingLog();
    watchFirmware(store, log);

    connect(store);
    send(store, version('01.02.00.00'));
    for (let i = 0; i < 5; i++) send(store, status);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.fields).toEqual({ firmware: '01.02.00.00', tested: '01.03.00.00', status: 'older' });

    // A new connection asks for the version again and warns again, once.
    store.handle({ type: 'disconnected', at: at() });
    connect(store);
    send(store, version('01.02.00.00'));
    send(store, status);
    expect(warnings).toHaveLength(2);
  });

  it('never warns by the old version after a reconnect across an update to the tested firmware', () => {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: at() });
    const { log, warnings } = recordingLog();
    watchFirmware(store, log);

    connect(store);
    send(store, version('01.02.00.00'));
    expect(warnings).toHaveLength(1);

    // The printer updates itself while the bridge is away; the state still holds 01.02.00.00 at the reconnect.
    store.handle({ type: 'disconnected', at: at() });
    connect(store);
    send(store, status);
    send(store, status);
    expect(store.state().firmware?.find((module) => module.name === 'ota')?.version).toBe('01.02.00.00');
    expect(warnings).toHaveLength(1);
    send(store, version(TESTED_FIRMWARE.printer));
    send(store, status);
    expect(warnings).toHaveLength(1);
  });

  it('warns after a reconnect once the new answer names another firmware', () => {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: at() });
    const { log, warnings } = recordingLog();
    watchFirmware(store, log);

    connect(store);
    send(store, version(TESTED_FIRMWARE.printer));
    store.handle({ type: 'disconnected', at: at() });
    connect(store);
    send(store, status);
    expect(warnings).toHaveLength(0);
    send(store, version('01.04.00.00'));
    expect(warnings).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ status: 'newer' }) }),
    ]);
  });

  it('stays silent on the tested firmware and while the version is unknown', () => {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: at() });
    const { log, warnings } = recordingLog();
    const stop = watchFirmware(store, log);

    connect(store);
    for (let i = 0; i < 3; i++) send(store, status);
    send(store, version(TESTED_FIRMWARE.printer));
    send(store, status);
    expect(warnings).toHaveLength(0);

    // After it stopped watching, nothing is logged any more.
    stop();
    connect(store);
    send(store, version('09.00.00.00'));
    expect(warnings).toHaveLength(0);
  });

  it('logs nothing while a recording on the tested firmware is replayed', () => {
    const { log, warnings } = recordingLog();
    const store = createPrinterStateStore({ kind: 'replay', startedAt: at() });
    watchFirmware(store, log);
    connect(store);
    for (const step of replay('pause-resume-stop')) send(store, step.line.payload);
    expect(warnings).toHaveLength(0);
  });
});
