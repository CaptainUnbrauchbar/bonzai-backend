import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrinterConnection, Timers } from '../../src/adapters/printer/connection.ts';
import { createMqttPrinterConnection, errorCode, reconnectDelay } from '../../src/adapters/printer/mqtt.ts';
import { createLogger } from '../../src/lib/log.ts';
import { createPrinterStateStore, type PrinterStateStore } from '../../src/services/printer/state.ts';
import { ACCESS_CODE, type FakePrinter, SERIAL, startFakePrinter } from './fake-printer.ts';

// The MQTT adapter against a fake printer on 127.0.0.1 (aedes behind TLS); never against the real printer.

/** Timers the test steps through by hand: every wait between two attempts is recorded and run on demand. */
function manualTimers() {
  const pending: { run: () => void; ms: number }[] = [];
  const timers: Timers = {
    setTimeout: (run, ms) => {
      const entry = { run, ms };
      pending.push(entry);
      return entry;
    },
    clearTimeout: (handle) => {
      const index = pending.indexOf(handle as (typeof pending)[number]);
      if (index >= 0) pending.splice(index, 1);
    },
  };
  return {
    timers,
    delays: [] as number[],
    pending,
    /** Runs the next wait at once and remembers how long it would have been. */
    fire() {
      const next = pending.shift();
      if (!next) throw new Error('no reconnect is waiting');
      this.delays.push(next.ms);
      next.run();
    },
  };
}

let printer: FakePrinter | null = null;
let connection: PrinterConnection | null = null;

afterEach(async () => {
  await connection?.stop();
  await printer?.close();
  connection = null;
  printer = null;
});

function setUp(fake: FakePrinter, accessCode = ACCESS_CODE) {
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', write: (line) => lines.push(line) });
  const store: PrinterStateStore = createPrinterStateStore({
    kind: 'printer',
    startedAt: '2026-12-17T09:00:00Z',
  });
  const clock = manualTimers();
  connection = createMqttPrinterConnection({
    printer: { host: '127.0.0.1', serial: SERIAL, accessCode },
    log,
    onEvent: store.handle,
    port: fake.port,
    timers: clock.timers,
  });
  return { lines, store, clock, connection };
}

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 20 });

describe('the wait between attempts', () => {
  it('grows from 1 s by doubling up to 60 s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map((failures) => reconnectDelay(failures))).toEqual([
      1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000,
    ]);
  });

  it('logs the code of an error, never its message', () => {
    const error = Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:8883'), { code: 'ECONNREFUSED' });

    expect(errorCode(error)).toBe('ECONNREFUSED');
    expect(errorCode(Object.assign(new Error('x'), { code: 5 }))).toBe('mqtt_5');
    expect(errorCode(new Error('printer.example'))).toBe('unknown');
    expect(errorCode(new Error('Keepalive timeout'))).toBe('KEEPALIVE_TIMEOUT');
    expect(errorCode(new Error('connack timeout'))).toBe('CONNACK_TIMEOUT');
  });
});

describe('the MQTT adapter', () => {
  it('connects without SNI, asks for everything and the firmware, and sends nothing else', async () => {
    printer = await startFakePrinter();
    const { store, connection } = setUp(printer);

    connection.start();
    await waitFor(() => expect(store.current().firmware.printer).toBe('01.03.00.00'));

    const reading = store.current();
    expect(reading.connection.reachable).toBe(true);
    expect(reading.connection.since).not.toBe('2026-12-17T09:00:00Z');
    expect(reading.connection.last_report_at).not.toBeNull();
    expect(reading).toMatchObject({ state: 'idle', usb_stick: true, door_open: false });
    expect(printer.requests).toEqual([
      { pushing: { sequence_id: '1', command: 'pushall', version: 1, push_target: 1 } },
      { info: { sequence_id: '2', command: 'get_version' } },
    ]);
    expect(printer.serverNames).toEqual([false]);
  });

  it('passes every report on and drops what is not JSON', async () => {
    printer = await startFakePrinter();
    const { store, connection, lines } = setUp(printer);
    connection.start();
    await waitFor(() => expect(store.current().state).toBe('idle'));

    printer.report({ print: { command: 'push_status', gcode_state: 'RUNNING', mc_percent: 12 } });
    await waitFor(() => expect(store.current().job?.progress_percent).toBe(12));
    expect(lines.some((line) => line.includes('not JSON'))).toBe(false);
  });

  it('reports a dropped connection, reconnects after 1 s and asks for everything again', async () => {
    printer = await startFakePrinter();
    const { store, connection, clock, lines } = setUp(printer);
    connection.start();
    await waitFor(() => expect(store.current().state).toBe('idle'));
    const firstSince = store.current().connection.since;

    printer.dropClients();
    await waitFor(() => expect(store.current().connection.reachable).toBe(false));
    expect(store.current().state).toBe('unknown');
    expect(store.current().temperatures.nozzle.current).toBe(25);
    expect(lines.some((line) => line.includes('Printer connection lost'))).toBe(true);

    await waitFor(() => expect(clock.pending).toHaveLength(1));
    clock.fire();
    await waitFor(() => expect(store.current().connection.reachable).toBe(true));
    await waitFor(() => expect(printer?.requests).toHaveLength(4));

    expect(clock.delays).toEqual([1000]);
    expect(store.current().connection.since).not.toBe(firstSince);
    expect(store.current().state).toBe('idle');
  });

  it('waits longer after every attempt that fails, and starts again at 1 s after a report', async () => {
    printer = await startFakePrinter();
    const { store, connection, clock } = setUp(printer);
    connection.start();
    await waitFor(() => expect(store.current().state).toBe('idle'));

    await printer.unlisten();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await waitFor(() => expect(clock.pending).toHaveLength(1));
      clock.fire();
    }
    await waitFor(() => expect(clock.pending).toHaveLength(1));
    expect(clock.delays).toEqual([1000, 2000, 4000, 8000]);
    expect(clock.pending[0]?.ms).toBe(16000);
    expect(store.current().connection.reachable).toBe(false);

    const reportBefore = store.current().connection.last_report_at;
    await printer.listen();
    clock.fire();
    await waitFor(() => expect(store.current().connection.reachable).toBe(true));
    // A report after the reconnect, not the state kept from before it: only a report starts the waits at 1 s again.
    await waitFor(() => expect(store.current().connection.last_report_at).not.toBe(reportBefore));
    printer.dropClients();
    await waitFor(() => expect(clock.pending).toHaveLength(1));
    expect(clock.pending[0]?.ms).toBe(1000);
  });

  it('says once that the printer refused the login and keeps trying', async () => {
    printer = await startFakePrinter({ accessCode: 'the-right-code' });
    const { store, connection, clock, lines } = setUp(printer, 'a-wrong-code');
    connection.start();
    await waitFor(() => expect(clock.pending).toHaveLength(1));
    clock.fire();
    await waitFor(() => expect(clock.pending).toHaveLength(1));

    expect(lines.filter((line) => line.includes('refused the login'))).toHaveLength(1);
    expect(store.current().connection).toMatchObject({ reachable: false, since: '2026-12-17T09:00:00Z' });
  });

  it('never logs the host, the serial number or the access code', async () => {
    printer = await startFakePrinter();
    const { store, connection, clock, lines } = setUp(printer);
    connection.start();
    await waitFor(() => expect(store.current().state).toBe('idle'));
    await printer.unlisten();
    await waitFor(() => expect(clock.pending).toHaveLength(1));
    clock.fire();
    await waitFor(() => expect(clock.pending).toHaveLength(1));

    const text = lines.join('\n');
    expect(lines.length).toBeGreaterThan(3);
    for (const secret of ['127.0.0.1', SERIAL, ACCESS_CODE]) expect(text).not.toContain(secret);
  });

  it('stops reconnecting when stopped', async () => {
    printer = await startFakePrinter();
    const { store, connection, clock } = setUp(printer);
    connection.start();
    await waitFor(() => expect(store.current().state).toBe('idle'));

    await connection.stop();
    printer.dropClients();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(clock.pending).toHaveLength(0);
  });
});
