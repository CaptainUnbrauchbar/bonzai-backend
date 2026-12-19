import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrinterSimulation, SIMULATION_TIMELINE } from '../../src/adapters/printer/simulation.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { REPORT_STALE_MS } from '../../src/services/printer/control.ts';
import type { PrinterEvent } from '../../src/services/printer/state.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import { MAX_UNSEEN_MS } from '../../src/services/queue/machine.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import {
  observationFromPrinterEvent,
  observationFromReading,
  type PrinterWiring,
  watchSourceForQueue,
  wirePrinterStoreToQueue,
} from '../../src/services/queue/wiring.ts';
import { capturingLogger } from '../helpers.ts';
import { readRecording, recordingFile } from '../printer/recordings.ts';

let db: Database;
let queue: QueueService;
/** The wirings of a test, whose watch for silence ends with it. */
let wirings: PrinterWiring[] = [];

/** `wirePrinterStoreToQueue`, with the wiring stopped after the test: every test stops what it starts. */
function wire(...args: Parameters<typeof wirePrinterStoreToQueue>): PrinterWiring {
  const wiring = wirePrinterStoreToQueue(...args);
  wirings.push(wiring);
  return wiring;
}

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  queue = createQueueService({ db, log: silentLogger });
});

afterEach(() => {
  for (const wiring of wirings) wiring.stop();
  wirings = [];
  vi.useRealTimers();
  db.close();
});

function readyJob(name: string) {
  const job = queue.add({ filename: `${name}.gcode.3mf`, filePath: `files/${name}.gcode.3mf`, plate: 1 });
  queue.setPreflight(job.id, 'passed');
  return queue.release(job.id);
}

describe('wiring real P2S recordings into the queue', () => {
  it('follows a full print (print-ams recording) through STARTING → PRINTING → COMPLETED and keeps plate occupied', () => {
    const lines = readRecording(recordingFile('print-ams'));
    const store = createPrinterStateStore({ kind: 'replay', startedAt: lines[0]?.t ?? null });
    let clock = 0;
    const handle = wire(store, queue, { log: silentLogger, monotonicMs: () => clock });

    const job1 = readyJob('a');
    readyJob('b');

    handle({ type: 'connected', at: lines[0]?.t ?? '' });
    // Before the first status report arrives, the printer state is still unknown and plate cannot be confirmed.
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });

    const firstStartMs = Date.parse(lines[0]?.t ?? '0');
    let started = false;

    for (const line of lines) {
      if (!line.topic.endsWith('/report')) continue;
      clock = Date.parse(line.t) - firstStartMs + 1000;
      handle({ type: 'message', at: line.t, payload: line.payload });

      // Once the initial FINISH (ID-1) report arrived, confirm the plate and send the start for ID-4.
      if (!started && store.state().status?.gcode_state === 'FINISH') {
        expect(queue.plate().state).toBe('unknown');
        queue.confirmPlate();
        expect(queue.plate().state).toBe('clear');
        const begun = queue.beginStart();
        expect(begun).toMatchObject({ started: { id: job1.id, status: 'UPLOADING' } });
        queue.startSent(job1.id, 'ID-4');
        expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: job1.id });
        started = true;
      }
    }

    expect(started).toBe(true);
    expect(queue.job(job1.id)).toMatchObject({ status: 'COMPLETED', failureReason: null });
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: job1.id });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_occupied' });

    queue.confirmPlate('good');
    expect(queue.job(job1.id).outcome).toBe('good');
    expect(queue.decision()).toEqual({ action: 'start', jobId: 2 });
  });

  it('tracks pause, resume and a cancelled print ending as FAILED in the real pause-resume-stop recording', () => {
    const lines = readRecording(recordingFile('pause-resume-stop'));
    const store = createPrinterStateStore({ kind: 'replay', startedAt: lines[0]?.t ?? null });
    let clock = 0;
    const handle = wire(store, queue, { log: silentLogger, monotonicMs: () => clock });

    const job = readyJob('stop-test');
    handle({ type: 'connected', at: lines[0]?.t ?? '' });

    const firstMs = Date.parse(lines[0]?.t ?? '0');
    let started = false;
    let sawPaused = false;
    let cancelSent = false;

    for (const line of lines) {
      if (!line.topic.endsWith('/report')) continue;
      clock = Date.parse(line.t) - firstMs + 1000;
      handle({ type: 'message', at: line.t, payload: line.payload });

      const status = store.state().status;
      if (!started && status?.gcode_state === 'FINISH') {
        queue.confirmPlate();
        queue.beginStart();
        queue.startSent(job.id, 'ID-5');
        started = true;
      }
      if (started && queue.job(job.id).status === 'PAUSED') {
        sawPaused = true;
      }
      // Request cancel once the print resumed (before the real stop report arrives).
      if (sawPaused && !cancelSent && queue.job(job.id).status === 'PRINTING') {
        queue.cancel(job.id);
        expect(queue.job(job.id)).toMatchObject({ status: 'PRINTING', cancelRequested: true });
        cancelSent = true;
      }
    }

    expect(sawPaused).toBe(true);
    expect(cancelSent).toBe(true);
    expect(queue.job(job.id)).toMatchObject({ status: 'CANCELLED', failureReason: null });
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: job.id });
  });

  it('marks the plate occupied with no lastJobId when a foreign print runs while the queue is idle', () => {
    const lines = readRecording(recordingFile('print-ams'));
    const store = createPrinterStateStore({ kind: 'replay', startedAt: lines[0]?.t ?? null });
    let clock = 0;
    const handle = wire(store, queue, { log: silentLogger, monotonicMs: () => clock });

    handle({ type: 'connected', at: lines[0]?.t ?? '' });
    const firstMs = Date.parse(lines[0]?.t ?? '0');
    let confirmed = false;

    for (const line of lines) {
      if (!line.topic.endsWith('/report')) continue;
      clock = Date.parse(line.t) - firstMs + 1000;
      handle({ type: 'message', at: line.t, payload: line.payload });

      if (!confirmed && store.state().status?.gcode_state === 'FINISH') {
        queue.confirmPlate();
        confirmed = true;
      }
    }

    expect(confirmed).toBe(true);
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: null });
  });
});

describe('connection drops and non-status events', () => {
  it('ignores connected events until the first status report, preserving a clear plate on brief reconnects', () => {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
    let clock = 1000;
    const handle = wire(store, queue, { log: silentLogger, monotonicMs: () => clock });

    const idleReport = { print: { command: 'push_status', gcode_state: 'IDLE' } };
    const versionReply = {
      info: { command: 'get_version', module: [{ name: 'ota', sw_ver: '01.03.00.00' }] },
    };

    handle({ type: 'connected', at: '2026-12-17T10:00:01Z' });
    handle({ type: 'message', at: '2026-12-17T10:00:01Z', payload: idleReport });
    queue.confirmPlate();
    expect(queue.plate().state).toBe('clear');

    // Non-status messages do not produce duplicate observations.
    expect(
      observationFromPrinterEvent(
        { type: 'message', at: '2026-12-17T10:00:02Z', payload: versionReply },
        store.state(),
        2000,
      ),
    ).toBeNull();

    // Brief disconnect (< MAX_UNSEEN_MS) followed by reconnect + status report keeps the plate clear.
    clock = 5000;
    handle({ type: 'disconnected', at: '2026-12-17T10:00:05Z' });
    clock = 10_000;
    handle({ type: 'connected', at: '2026-12-17T10:00:10Z' });
    expect(queue.plate().state).toBe('clear');
    handle({ type: 'message', at: '2026-12-17T10:00:10Z', payload: idleReport });
    expect(queue.plate().state).toBe('clear');

    // Long disconnect (> MAX_UNSEEN_MS) without matching printRef drops a clear plate to unknown.
    clock = 11_000;
    handle({ type: 'disconnected', at: '2026-12-17T10:00:11Z' });
    clock = 11_000 + MAX_UNSEEN_MS + 5_000;
    handle({ type: 'connected', at: '2026-12-17T10:00:46Z' });
    handle({ type: 'message', at: '2026-12-17T10:00:46Z', payload: idleReport });
    expect(queue.plate().state).toBe('unknown');
  });
});

/** A full status report as the printer answers `pushall`: it names `gcode_state` itself. */
function fullReport(gcodeState: string, taskId?: string, name = 'bracket') {
  const job = taskId === undefined ? {} : { task_id: taskId, subtask_name: name };
  return { print: { command: 'push_status', gcode_state: gcodeState, ...job } };
}

/** The printer, the store and the wiring, with a clock the test moves. */
function wiredPrinter(q: QueueService = queue) {
  const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
  const clock = { ms: 1_000 };
  const handle = wire(store, q, { log: silentLogger, monotonicMs: () => clock.ms });
  const at = '2026-12-17T10:00:00Z';
  return {
    store,
    clock,
    handle,
    connect: () => handle({ type: 'connected', at }),
    report: (payload: unknown) => handle({ type: 'message', at, payload }),
    /** The connection drops and comes back after `gapMs`. */
    outage: (gapMs: number) => {
      handle({ type: 'disconnected', at });
      clock.ms += gapMs;
      handle({ type: 'connected', at });
    },
    /** The printer sends nothing for `gapMs` while the connection stays up (fake timers). */
    silence: (gapMs: number) => {
      clock.ms += gapMs;
      vi.advanceTimersByTime(gapMs);
    },
  };
}

describe('a printer that has gone quiet (a half-open connection)', () => {
  const LONG = MAX_UNSEEN_MS + 60_000;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('is out of sight after REPORT_STALE_MS without a report: no start, no confirmation of the plate', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('IDLE'));
    queue.confirmPlate();
    expect(queue.decision()).toEqual({ action: 'start', jobId: 1 });

    printer.silence(REPORT_STALE_MS - 1);
    expect(queue.printerView()?.connected).toBe(true);
    expect(queue.decision()).toEqual({ action: 'start', jobId: 1 });

    printer.silence(1);
    expect(queue.printerView()?.connected).toBe(false);
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });
    expect(queue.beginStart()).toEqual({ waiting: { action: 'wait', reason: 'printer_offline' } });
    expect(() => queue.confirmPlate()).toThrow(/does not see the state of the printer/);
    // Going quiet by itself changes nothing on the plate.
    expect(queue.plate().state).toBe('clear');
  });

  it('tells the queue again when it could not take the silence, until it does', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('IDLE'));
    queue.confirmPlate();

    // The queue refuses the first time (a locked database, say), then takes it.
    const observe = queue.printerObserved.bind(queue);
    const refuse = vi.spyOn(queue, 'printerObserved').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    printer.silence(REPORT_STALE_MS);
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(queue.printerView()?.connected).toBe(true);

    refuse.mockImplementation(observe);
    printer.silence(REPORT_STALE_MS);
    expect(queue.printerView()?.connected).toBe(false);
    expect(() => queue.confirmPlate()).toThrow(/does not see the state of the printer/);
    refuse.mockRestore();
  });

  it('keeps a clear plate when the printer reports again within MAX_UNSEEN_MS, as after a short outage', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('IDLE'));
    queue.confirmPlate();

    printer.silence(REPORT_STALE_MS + 5_000);
    printer.report(fullReport('IDLE'));

    expect(queue.plate().state).toBe('clear');
    expect(queue.decision()).toEqual({ action: 'start', jobId: 1 });
  });

  it('applies the rule for coming back in sight to a long silent gap exactly as to a disconnect', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('FINISH', '4242'));
    queue.confirmPlate();

    // The same print named by its task_id: proof that nothing was printed meanwhile.
    printer.silence(LONG);
    printer.report(fullReport('FINISH', '4242'));
    expect(queue.plate().state).toBe('clear');

    // No proof after another long gap: a screen print (task_id "0") names nothing.
    printer.silence(LONG);
    printer.report(fullReport('FINISH', '0', 'Benchy'));
    expect(queue.plate().state).toBe('unknown');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_unknown' });
  });

  it('never makes the plate clear, and takes a print it did not see as occupying it', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('FINISH', '4242'));
    expect(queue.plate().state).toBe('unknown');

    printer.silence(LONG);
    printer.report(fullReport('FINISH', '4242'));
    expect(queue.plate().state).toBe('unknown');

    queue.confirmPlate();
    printer.silence(REPORT_STALE_MS + 1_000);
    printer.report(fullReport('RUNNING', '5555'));
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: null });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_busy' });
  });

  it('hears of the printer again only from a report that names gcode_state, as after a reconnect', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('FINISH', '4242'));
    queue.confirmPlate();

    printer.silence(LONG);
    // The merged state still says FINISH 4242 from before the gap; this report does not.
    printer.report({ print: { command: 'push_status', nozzle_temper: 25 } });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });

    printer.report(fullReport('FINISH', '4243'));
    expect(queue.plate().state).toBe('unknown');
  });

  it('watches only while the printer is in sight, and no longer after stop', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('IDLE'));
    queue.confirmPlate();
    expect(vi.getTimerCount()).toBe(1);

    // A lost connection ends the watch; the next connection's first full report starts it again.
    printer.handle({ type: 'disconnected', at: '2026-12-17T10:00:00Z' });
    expect(vi.getTimerCount()).toBe(0);
    printer.connect();
    printer.report(fullReport('IDLE'));
    expect(vi.getTimerCount()).toBe(1);

    printer.handle.stop();
    expect(vi.getTimerCount()).toBe(0);
    printer.report(fullReport('IDLE'));
    printer.silence(LONG);
    expect(queue.decision()).toEqual({ action: 'start', jobId: 1 });
  });
});

describe('the plate after an outage', () => {
  const LONG = MAX_UNSEEN_MS + 60_000;

  it('keeps the plate clear after a long gap when the printer names the same print (same task_id)', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('FINISH', '4242'));
    queue.confirmPlate();

    printer.outage(LONG);
    printer.report(fullReport('FINISH', '4242'));

    expect(queue.plate().state).toBe('clear');
    expect(queue.decision()).toEqual({ action: 'start', jobId: 1 });
  });

  it('drops a clear plate to unknown after a long gap when the printer names another print', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('FINISH', '4242'));
    queue.confirmPlate();

    printer.outage(LONG);
    printer.report(fullReport('FINISH', '4243'));

    expect(queue.plate().state).toBe('unknown');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_unknown' });
  });

  it('takes no proof from a screen print (task_id "0"): the same file printed again during a long gap', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('FINISH', '0', 'Benchy'));
    queue.confirmPlate();
    expect(queue.plate().state).toBe('clear');

    // Ten minutes out of sight; somebody printed Benchy again at the screen and took nothing off.
    printer.outage(10 * 60_000);
    printer.report(fullReport('FINISH', '0', 'Benchy'));

    expect(queue.plate().state).toBe('unknown');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_unknown' });
  });

  it('keeps the clear plate of a screen print over a short gap', () => {
    const printer = wiredPrinter();
    printer.connect();
    printer.report(fullReport('FINISH', '0', 'Benchy'));
    queue.confirmPlate();

    printer.outage(5_000);
    printer.report(fullReport('FINISH', '0', 'Benchy'));

    expect(queue.plate().state).toBe('clear');
  });

  it('does not take a partial first report after a reconnect for the state of the printer', () => {
    const printer = wiredPrinter();
    readyJob('next');
    printer.connect();
    printer.report(fullReport('FINISH', '4242'));
    queue.confirmPlate();

    printer.outage(LONG);
    // The merged state still says FINISH 4242 from before the outage; this report does not.
    printer.report({ print: { command: 'push_status', nozzle_temper: 25 } });
    expect(printer.store.state().status?.gcode_state).toBe('FINISH');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });
    expect(() => queue.confirmPlate()).toThrow();

    // The answer to pushall tells what really happened: another print.
    printer.report(fullReport('FINISH', '4243'));
    expect(queue.plate().state).toBe('unknown');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_unknown' });
  });

  it('waits for a full report again after every reconnect, also a short one', () => {
    const printer = wiredPrinter();
    printer.connect();
    printer.report(fullReport('IDLE'));
    queue.confirmPlate();

    printer.outage(1_000);
    printer.report({ print: { command: 'push_status', bed_temper: 30 } });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });

    printer.report(fullReport('IDLE'));
    expect(queue.plate().state).toBe('clear');
    // Later partial reports of the same connection count again.
    printer.report({ print: { command: 'push_status', bed_temper: 31 } });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'queue_empty' });
  });
});

describe('the active job across outages and restarts', () => {
  function printingJob(printer: ReturnType<typeof wiredPrinter>, taskId: string) {
    const job = readyJob('part');
    printer.connect();
    printer.report(fullReport('IDLE'));
    queue.confirmPlate();
    queue.beginStart();
    queue.startSent(job.id, taskId);
    printer.report(fullReport('RUNNING', taskId));
    expect(queue.job(job.id).status).toBe('PRINTING');
    return job;
  }

  it('fails a printing job (printer_lost_print) when the printer is idle after a reconnect', () => {
    const printer = wiredPrinter();
    const job = printingJob(printer, '777');

    printer.outage(MAX_UNSEEN_MS + 1_000);
    printer.report(fullReport('IDLE'));

    expect(queue.job(job.id)).toMatchObject({ status: 'FAILED', failureReason: 'printer_lost_print' });
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: job.id });
  });

  it('follows a printing job through a restart of the bridge to COMPLETED', () => {
    const job = printingJob(wiredPrinter(), '777');

    // The bridge restarts: a new queue on the same database, a new store, a new connection.
    const restarted = createQueueService({ db, log: silentLogger });
    expect(restarted.job(job.id).status).toBe('PRINTING');
    expect(restarted.plate().state).toBe('unknown');
    const printer = wiredPrinter(restarted);
    printer.connect();
    expect(restarted.decision()).toEqual({ action: 'wait', reason: 'job_active' });

    printer.report(fullReport('RUNNING', '777'));
    expect(restarted.job(job.id).status).toBe('PRINTING');
    expect(restarted.plate().state).toBe('occupied');

    printer.report(fullReport('FINISH', '777'));
    expect(restarted.job(job.id)).toMatchObject({ status: 'COMPLETED', failureReason: null });
    expect(restarted.plate()).toMatchObject({ state: 'occupied' });
  });
});

describe('an error of the queue', () => {
  it('is logged once and does not reach the printer connection', () => {
    const { log, lines } = capturingLogger();
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-17T10:00:00Z' });
    let failing = true;
    const observed: unknown[] = [];
    const broken = {
      ...queue,
      printerObserved: (observation: unknown) => {
        if (failing) throw new Error('database is locked');
        observed.push(observation);
      },
    } as QueueService;
    const handle = wire(store, broken, { log, monotonicMs: () => 1_000 });
    const report: PrinterEvent = {
      type: 'message',
      at: '2026-12-17T10:00:01Z',
      payload: fullReport('IDLE'),
    };

    handle({ type: 'connected', at: '2026-12-17T10:00:01Z' });
    expect(() => handle(report)).not.toThrow();
    expect(() => handle(report)).not.toThrow();
    const errors = lines.filter((line) => line.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ msg: 'The queue could not take a printer report' });
    expect(JSON.stringify(errors[0])).not.toContain('push_status');

    failing = false;
    handle(report);
    expect(observed).toHaveLength(1);
    expect(store.state().status?.gcode_state).toBe('IDLE');
  });
});

describe('watching the simulated printer for the queue', () => {
  it('feeds initial state immediately and marks plate occupied once the simulation starts printing', () => {
    vi.useFakeTimers();
    let simMs = Date.parse('2026-12-17T12:00:00Z');
    const source = createPrinterSimulation({ now: () => new Date(simMs) });
    let mono = 0;

    const watcher = watchSourceForQueue(source, queue, {
      intervalMs: 1_000,
      monotonicMs: () => mono,
    });
    try {
      // Simulation starts idle → plate can be confirmed right away.
      expect(queue.confirmPlate().state).toBe('clear');

      // Advance simulation into the preparing phase.
      simMs += SIMULATION_TIMELINE.preparing + 1_000;
      mono += SIMULATION_TIMELINE.preparing + 1_000;
      vi.advanceTimersByTime(1_000);

      expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: null });

      // Disconnected reading maps to connected: false.
      const offline = observationFromReading(
        { ...source.current(), connection: { reachable: false, since: null, last_report_at: null } },
        mono + 1000,
      );
      expect(offline).toEqual({ at: mono + 1000, connected: false, gcodeState: null, printRef: null });
    } finally {
      watcher.stop();
    }
  });
});

/** A full status report that names the build plate the printer's camera saw last (`device.plate.cur_id`). */
function plateReport(curId: string, gcodeState = 'IDLE', extra: Record<string, unknown> = {}) {
  return {
    print: {
      command: 'push_status',
      gcode_state: gcodeState,
      ...extra,
      device: { plate: { cur_id: curId } },
    },
  };
}

describe('automatic build plate type sync from printer detections', () => {
  it('keeps an unset plate type at a bridge start: the first cur_id may be the plate of an earlier print', () => {
    const printer = wiredPrinter();
    expect(queue.plate()).toMatchObject({ state: 'unknown', type: null });

    printer.connect();
    printer.report(plateReport('P0101'));

    expect(queue.plate()).toMatchObject({ state: 'unknown', type: null });
  });

  it('fills an unset plate type when cur_id changes later on the same connection, without confirming the plate', () => {
    const printer = wiredPrinter();
    printer.connect();
    printer.report(plateReport('P0101'));
    expect(queue.plate().type).toBeNull();

    printer.report(plateReport('P0501'));

    expect(queue.plate()).toMatchObject({ state: 'unknown', type: 'eng_plate' });
  });

  it('does not take the cur_id of the bridge start in stage 11 either, only one that changes there', () => {
    const printer = wiredPrinter();
    printer.connect();
    printer.report(plateReport('P0101'));
    expect(queue.plate().type).toBeNull();

    // Stage 11 before the camera answered: the cur_id may still be the one of an earlier print.
    printer.report(plateReport('P0101', 'RUNNING', { stg_cur: 11 }));
    printer.report(plateReport('P0101', 'RUNNING', { stg_cur: 11 }));
    expect(queue.plate().type).toBeNull();

    printer.report(plateReport('P0501', 'RUNNING', { stg_cur: 11 }));
    expect(queue.plate().type).toBe('eng_plate');
  });

  it("does not take the previous print's cur_id during stage 11: a manual SuperTack stays when its marker is unread", () => {
    queue.setPlateType('supertack_plate');
    const printer = wiredPrinter();
    printer.connect();
    // Idle after a print on the Textured PEI Plate: the camera saw P0101 last.
    printer.report(plateReport('P0101', 'FINISH', { stg_cur: -1 }));
    queue.confirmPlate();

    // The SuperTack plate goes on the bed (in idle `device.plate` stays) and a print starts. Stage 11 begins
    // before the camera has answered: `cur_id` still names the previous plate.
    printer.report(plateReport('P0101', 'RUNNING', { stg_cur: 13 }));
    printer.report(plateReport('P0101', 'RUNNING', { stg_cur: 11 }));
    printer.report(plateReport('P0101', 'RUNNING', { stg_cur: 11 }));
    expect(queue.plate()).toMatchObject({ state: 'occupied', type: 'supertack_plate' });

    // The camera cannot read the marker: the printer pauses (0500-8062), and a person ignores it.
    printer.report(plateReport('00000', 'PAUSE', { stg_cur: 11, print_error: 83_918_946 }));
    printer.report(plateReport('00000', 'RUNNING', { stg_cur: 4 }));
    expect(queue.plate()).toMatchObject({ state: 'occupied', type: 'supertack_plate' });
  });

  it('takes a cur_id that changes during stage 11 once, and does not take the same detection again', () => {
    queue.setPlateType('textured_plate');
    const printer = wiredPrinter();
    printer.connect();
    printer.report(plateReport('P0101', 'FINISH', { stg_cur: -1 }));
    printer.report(plateReport('P0101', 'RUNNING', { stg_cur: 11 }));
    expect(queue.plate().type).toBe('textured_plate');

    // The camera reads the Engineering Plate, which the file does not want: the printer pauses (0500-8051).
    printer.report(plateReport('P0501', 'PAUSE', { stg_cur: 11, print_error: 83_918_929 }));
    expect(queue.plate().type).toBe('eng_plate');

    // A person's own choice during the pause is not overwritten by the reports that repeat the detection.
    queue.setPlateType('textured_plate');
    printer.report(plateReport('P0501', 'PAUSE', { stg_cur: 11, print_error: 83_918_929 }));
    printer.report(plateReport('P0501', 'FAILED', { stg_cur: -1 }));
    expect(queue.plate()).toMatchObject({ state: 'occupied', type: 'textured_plate' });
  });

  it('keeps a manual plate type through the stage 11 of a recorded print, whose cur_id never changes (print-ams)', () => {
    queue.setPlateType('cool_plate');
    const lines = readRecording(recordingFile('print-ams'));
    const store = createPrinterStateStore({ kind: 'replay', startedAt: lines[0]?.t ?? null });
    const firstMs = Date.parse(lines[0]?.t ?? '0');
    let clock = 0;
    const handle = wire(store, queue, { log: silentLogger, monotonicMs: () => clock });
    handle({ type: 'connected', at: lines[0]?.t ?? '' });

    const plateIdsInStage11 = new Set<string | null>();
    for (const line of lines) {
      if (!line.topic.endsWith('/report')) continue;
      clock = Date.parse(line.t) - firstMs + 1000;
      handle({ type: 'message', at: line.t, payload: line.payload });
      const status = store.state().status;
      if (status?.stage === 11) plateIdsInStage11.add(status.detected_plate_id);
    }

    // The recording shows stage 11 with the cur_id of before the start: a confirmation of the same plate and a
    // stale value look alike, so neither sets the plate type.
    expect([...plateIdsInStage11]).toEqual(['P0101']);
    expect(queue.plate().type).toBe('cool_plate');
  });

  it('keeps the baseline across a reconnect: only a cur_id that changed during the outage updates', () => {
    queue.setPlateType('supertack_plate');
    const printer = wiredPrinter();
    printer.connect();
    printer.report(plateReport('P0101'));

    printer.outage(5_000);
    printer.report(plateReport('P0101'));
    expect(queue.plate().type).toBe('supertack_plate');

    // A print started at the printer's screen during the outage checked the plate meanwhile.
    printer.outage(10 * 60_000);
    printer.report(plateReport('P0501'));
    expect(queue.plate().type).toBe('eng_plate');
  });

  it('never overwrites a manual plate type with a stale startup cur_id, but updates on a fresh change', () => {
    queue.setPlateType('supertack_plate');
    const printer = wiredPrinter();
    printer.connect();

    // Initial stale cur_id from previous print does NOT overwrite manual SuperTack.
    printer.report({
      print: { command: 'push_status', gcode_state: 'IDLE', device: { plate: { cur_id: 'P0101' } } },
    });
    expect(queue.plate()).toMatchObject({ state: 'unknown', type: 'supertack_plate' });

    queue.confirmPlate();
    expect(queue.plate().state).toBe('clear');

    // A fresh cur_id change (e.g. idle scan or print check detecting Engineering Plate) updates plate.type
    // and never alters plate.state.
    printer.report({
      print: { command: 'push_status', gcode_state: 'IDLE', device: { plate: { cur_id: 'P0501' } } },
    });
    expect(queue.plate()).toMatchObject({ state: 'clear', type: 'eng_plate' });

    // Unreadable marker ("00000", e.g. SuperTack) NEVER overwrites manual plate type.
    queue.setPlateType('supertack_plate');
    printer.report({
      print: { command: 'push_status', gcode_state: 'IDLE', device: { plate: { cur_id: '00000' } } },
    });
    expect(queue.plate()).toMatchObject({ state: 'clear', type: 'supertack_plate' });

    // A cur_id that changes in stage 11 (identifying build plate type at print start) updates plate.type.
    printer.report({
      print: {
        command: 'push_status',
        gcode_state: 'RUNNING',
        stg_cur: 11,
        device: { plate: { cur_id: 'P0101' } },
      },
    });
    expect(queue.plate().type).toBe('textured_plate');

    // Stage 11 with unreadable "00000" leaves a manual plate type untouched.
    queue.setPlateType('supertack_plate');
    printer.report({
      print: {
        command: 'push_status',
        gcode_state: 'PAUSE',
        stg_cur: 11,
        print_error: 83_918_946,
        device: { plate: { cur_id: '00000' } },
      },
    });
    expect(queue.plate().type).toBe('supertack_plate');
  });
});

describe('the printer code of a failing print reaches the job', () => {
  it('keeps print_error and the HMS entries of a pause on the job that fails afterwards', () => {
    const printer = wiredPrinter();
    printer.connect();
    printer.report({ print: { command: 'push_status', gcode_state: 'IDLE' } });
    queue.confirmPlate();
    const job = readyJob('clog');
    queue.beginStart();
    queue.startSent(job.id, '777');
    const running = { command: 'push_status', task_id: '777', subtask_name: 'clog' };
    printer.report({ print: { ...running, gcode_state: 'RUNNING' } });
    printer.report({
      print: {
        ...running,
        gcode_state: 'PAUSE',
        print_error: 50_364_446,
        hms: [{ attr: 50_370_048, code: 196_609 }],
      },
    });
    // The failure report no longer carries either.
    printer.report({
      print: { ...running, gcode_state: 'FAILED', print_error: 0, hms: [] },
    });
    expect(queue.job(job.id)).toMatchObject({
      status: 'FAILED',
      printError: 50_364_446,
      printErrorHms: ['0300-9600-0003-0001'],
    });
  });
});
