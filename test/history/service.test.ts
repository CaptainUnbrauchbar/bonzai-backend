// The print records (AP-27): a record for every way a job can end, the spools at the start, the outcome given with
// the plate confirmation, progress, a restart in the middle of a print, prints from the printer's screen.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import { createPrintHistory, type PrintHistory } from '../../src/services/history/service.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { createSlotAssignmentStore } from '../../src/services/slots/store.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';
import { PRINT_ERROR_CODES, type PrinterJob, type PrinterReading } from '../../src/shared/printer.ts';
import type { ParsedFilament } from '../../src/shared/threemf.ts';
import { capturingLogger } from '../helpers.ts';

let db: Database;
let history: PrintHistory;
let queue: QueueService;
let clock: number;
let seconds: number;
let reading: PrinterReading;
let unwatch: (() => void) | null;

/** A wall clock that moves a second with every reading. */
const now = () =>
  new Date(Date.UTC(2026, 11, 18, 10, 0, 0) + 1000 * seconds++).toISOString().replace('.000', '');

/** A start of the bridge: the print records first, then the queue with their hook, as `src/index.ts` does it. */
function open(log: Logger = silentLogger, foreignPrints = true): void {
  unwatch?.();
  history = createPrintHistory({ db, log, now });
  queue = createQueueService({ db, log, now, onJobSaved: history.jobSaved });
  unwatch = history.watch({ queue, reading: () => reading, foreignPrints });
}

const FILAMENTS: ParsedFilament[] = [
  { id: 1, type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'GFA00', used_grams: 12.5, used_meters: 4.1 },
  { id: 2, type: 'PETG', color_hex: '#1A1A1A', tray_info_idx: null, used_grams: 3.25, used_meters: 1 },
];
/** Filament 1 from AMS 0 slot 2, filament 2 from AMS 0 slot 0. */
const MAPPING: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [2, 0],
  ams_mapping2: [
    { ams_id: 0, slot_id: 2 },
    { ams_id: 0, slot_id: 0 },
  ],
};

function putSpool(amsId: number, trayId: number, spoolId: number, name: string): void {
  db.run(
    'INSERT OR REPLACE INTO spool_copy (app_id, name, quantity_g, updated_at, synced_at) VALUES (?, ?, 800, ?, ?)',
    spoolId,
    name,
    '2026-12-18T09:00:00Z',
    '2026-12-18T09:00:00Z',
  );
  createSlotAssignmentStore(db).put({
    ams_id: amsId,
    tray_id: trayId,
    spool_id: spoolId,
    source: 'manual',
    tray_uuid: null,
    assigned_at: '2026-12-18T09:00:00Z',
    cali_idx: null,
    cali_nozzle: null,
  });
}

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  clock = 0;
  seconds = 0;
  reading = emptyReading(null);
  unwatch = null;
  open();
});

afterEach(() => {
  unwatch?.();
  db.close();
});

/** The printer reports a state, one second after the last report. */
function report(
  gcodeState: string,
  printRef: string | null = 'ref',
  job: Partial<PrinterJob> | null = null,
): void {
  clock += 1000;
  if (job) reading = { ...reading, job: { ...jobReading(), ...job } };
  queue.printerObserved({ at: clock, connected: true, gcodeState, printRef });
}

const jobReading = (): PrinterJob => ({
  name: null,
  plate: null,
  progress_percent: null,
  layer_current: null,
  layer_total: null,
  remaining_minutes: null,
  started_at: null,
});

/** A job that may start, with the plate confirmed clear: added with its file's filaments, passed, released. */
function readyJob(name = 'bracket', requestId: number | null = 17) {
  report('IDLE', null);
  queue.confirmPlate();
  const job = queue.add({
    filename: `${name}.gcode.3mf`,
    filePath: `files/${name}.gcode.3mf`,
    plate: 2,
    requestId,
    metadata: { filaments: FILAMENTS, estimatedTimeSeconds: 3600, weightGrams: 15.75 },
  });
  queue.setPreflight(job.id, 'passed', MAPPING);
  return queue.release(job.id);
}

function beginStart(): number {
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error(`nothing started: ${begun.waiting.reason}`);
  return begun.started.id;
}

function sendStart(): number {
  const id = beginStart();
  queue.startSent(id, 'ref');
  return id;
}

const records = () => history.page(200).records;

describe('a record for every way a job can end', () => {
  const endings: [string, () => number, Record<string, unknown>][] = [
    [
      'a cancelled upload',
      () => {
        const id = beginStart();
        queue.cancel(id);
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: false, started: false },
    ],
    [
      'a restart of the bridge during the upload',
      () => {
        const id = beginStart();
        open();
        return id;
      },
      { result: 'failed', failure_reason: 'bridge_restarted', sent: false, started: false },
    ],
    [
      'a starting print that the printer finished',
      () => {
        const id = sendStart();
        report('FINISH');
        return id;
      },
      { result: 'completed', failure_reason: null, sent: true, started: false },
    ],
    [
      'a starting print that the printer ended as failed',
      () => {
        const id = sendStart();
        report('FAILED');
        return id;
      },
      { result: 'failed', failure_reason: 'print_failed', sent: true, started: false },
    ],
    [
      'a starting print cancelled and then ended by the printer',
      () => {
        const id = sendStart();
        queue.cancel(id);
        report('FAILED');
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: false },
    ],
    [
      'a start that no report showed in time',
      () => {
        const id = sendStart();
        queue.startTimedOut(id);
        return id;
      },
      { result: 'failed', failure_reason: 'start_timeout', sent: true, started: false },
    ],
    [
      'a start cancelled and then timed out',
      () => {
        const id = sendStart();
        queue.cancel(id);
        queue.startTimedOut(id);
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: false },
    ],
    [
      'a print that the printer finished',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('FINISH');
        return id;
      },
      { result: 'completed', failure_reason: null, sent: true, started: true },
    ],
    [
      'a paused print that the printer ended as failed',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('PAUSE');
        report('FAILED');
        return id;
      },
      { result: 'failed', failure_reason: 'print_failed', sent: true, started: true },
    ],
    [
      'a print cancelled by a person',
      () => {
        const id = sendStart();
        report('RUNNING');
        queue.cancel(id);
        report('FAILED');
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: true },
    ],
    [
      'a print the printer lost',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('IDLE');
        return id;
      },
      { result: 'failed', failure_reason: 'printer_lost_print', sent: true, started: true },
    ],
    [
      'a paused print cancelled and then gone from the printer',
      () => {
        const id = sendStart();
        report('RUNNING');
        report('PAUSE');
        queue.cancel(id);
        report('IDLE');
        return id;
      },
      { result: 'cancelled', failure_reason: null, sent: true, started: true },
    ],
  ];

  it.each(endings)('%s', (_name, run, expected) => {
    readyJob();
    const id = run();

    const job = queue.job(id);
    expect(records()).toHaveLength(1);
    const [record] = records();
    expect(record).toMatchObject({
      source: 'queue',
      job_id: id,
      request_id: 17,
      file_name: 'bracket.gcode.3mf',
      plate: 2,
      result: expected.result,
      failure_reason: expected.failure_reason,
      finished_at: job.finishedAt,
      estimated_time_s: 3600,
      weight_grams: 15.75,
    });
    expect(record?.sent_at !== null).toBe(expected.sent);
    expect(record?.started_at !== null).toBe(expected.started);
    expect(record?.started_at).toBe(job.startedAt);
    expect(record?.duration_s !== null).toBe(expected.started);
  });
});

describe('the record of a queue job', () => {
  it('keeps the grams per filament and the spools in the slots as they were at the start', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    // A spool changes slots during the print: the record keeps the start.
    putSpool(0, 2, 9, 'PLA Matte Grey');
    putSpool(0, 0, 8, 'PETG Black');
    report('RUNNING');
    report('FINISH');

    expect(history.byJob(id)?.filaments).toEqual([
      {
        filament_id: 1,
        type: 'PLA',
        color_hex: '#FFFFFF',
        grams: 12.5,
        meters: 4.1,
        slot: { ams_id: 0, tray_id: 2 },
        spool_id: 7,
        spool_name: 'PLA Basic White',
      },
      {
        filament_id: 2,
        type: 'PETG',
        color_hex: '#1A1A1A',
        grams: 3.25,
        meters: 1,
        slot: { ams_id: 0, tray_id: 0 },
        spool_id: null,
        spool_name: null,
      },
    ]);
  });

  it('names the external holder for a print without the AMS', () => {
    putSpool(255, 254, 5, 'TPU Red');
    report('IDLE', null);
    queue.confirmPlate();
    const job = queue.add({
      filename: 'tpu.gcode.3mf',
      filePath: 'files/tpu.gcode.3mf',
      plate: 1,
      metadata: { filaments: [FILAMENTS[0] as ParsedFilament] },
    });
    queue.setPreflight(job.id, 'passed', {
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    });
    queue.release(job.id);
    const id = sendStart();

    expect(history.byJob(id)?.filaments[0]).toMatchObject({
      slot: { ams_id: 255, tray_id: 254 },
      spool_id: 5,
      spool_name: 'TPU Red',
    });
  });

  it('runs from the sent start command, open until the print ends', () => {
    readyJob();
    const id = sendStart();

    expect(history.byJob(id)).toMatchObject({ result: null, finished_at: null, started_at: null });
    report('RUNNING');
    const started = queue.job(id).startedAt;
    expect(history.byJob(id)).toMatchObject({ result: null, started_at: started });
  });

  it('is not begun by a start that failed before the send; the start afterwards begins one', () => {
    readyJob();
    const first = beginStart();
    queue.startAborted(first, 'upload_failed');

    expect(records()).toEqual([]);
    queue.release(first);
    expect(sendStart()).toBe(first);
    expect(records()).toHaveLength(1);
  });

  it('takes the outcome a person gives with the plate confirmation, later than the end', () => {
    readyJob();
    const id = sendStart();
    report('RUNNING');
    report('FINISH');
    expect(history.byJob(id)).toMatchObject({ result: 'completed', outcome: null, outcome_at: null });

    queue.confirmPlate('bad');

    expect(history.byJob(id)).toMatchObject({ result: 'completed', outcome: 'bad' });
    expect(history.byJob(id)?.outcome_at).not.toBeNull();
  });

  it('keeps how far a cancelled print got, and a completed one at 100 %', () => {
    readyJob('a');
    const cancelled = sendStart();
    report('RUNNING', 'ref', { progress_percent: 12, layer_current: 5, layer_total: 120 });
    report('RUNNING', 'ref', { progress_percent: 40, layer_current: 48, layer_total: 120 });
    queue.cancel(cancelled);
    // The printer's report after the stop says nothing about how far it got.
    report('FAILED', 'ref', { progress_percent: 0, layer_current: 0 });

    expect(history.byJob(cancelled)).toMatchObject({
      result: 'cancelled',
      progress_percent: 40,
      layer_current: 48,
      layer_total: 120,
    });

    report('FAILED', null);
    queue.confirmPlate();
    readyJob('b');
    const completed = sendStart();
    report('RUNNING', 'ref', { progress_percent: 97, layer_current: 118, layer_total: 120 });
    report('FINISH');
    expect(history.byJob(completed)).toMatchObject({
      result: 'completed',
      progress_percent: 100,
      layer_current: 120,
      layer_total: 120,
    });
  });

  it('keeps the highest progress and layer reported, also when a stop reports lower ones', () => {
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 40, layer_current: 48, layer_total: 120 });
    report('PAUSE', 'ref', { progress_percent: 10, layer_current: 5 });

    expect(history.byJob(id)).toMatchObject({ progress_percent: 40, layer_current: 48, layer_total: 120 });
    report('RUNNING', 'ref', { progress_percent: 60, layer_current: 70 });
    expect(history.byJob(id)).toMatchObject({ progress_percent: 60, layer_current: 70 });
  });

  it('survives a restart of the bridge in the middle of a print', () => {
    readyJob();
    const id = sendStart();
    report('RUNNING', 'ref', { progress_percent: 30, layer_current: 20, layer_total: 100 });
    const startedAt = queue.job(id).startedAt;

    open();
    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({ result: null, started_at: startedAt, progress_percent: 30 });

    report('RUNNING', 'ref', { progress_percent: 55, layer_current: 60 });
    report('FINISH');

    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: 'completed',
      started_at: startedAt,
      progress_percent: 100,
      layer_current: 100,
    });
    expect(history.byJob(id)?.duration_s).toBeGreaterThan(0);
  });

  it('stays when its job is deleted', () => {
    readyJob();
    const id = sendStart();
    report('RUNNING');
    report('FINISH');
    queue.remove(id);

    expect(history.byJob(id)).toMatchObject({ job_id: id, result: 'completed' });
  });

  it('never stands in the way of the queue: a record that cannot be written is logged and left out', () => {
    const { log, lines } = capturingLogger();
    open(log);
    readyJob();
    db.exec('DROP TABLE print_records');

    const id = sendStart();
    report('RUNNING');

    expect(queue.job(id).status).toBe('PRINTING');
    expect(queue.plate().state).toBe('occupied');
    expect(lines.some((line) => line.msg === 'A print record could not be written')).toBe(true);
  });
});

describe('a start that timed out', () => {
  const printer = { started_at: '2026-12-18T10:05:00Z' };

  it('and never printed: one closed record, failed with start_timeout', () => {
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    report('IDLE', null);

    const job = queue.job(id);
    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: 'failed',
      failure_reason: 'start_timeout',
      start_timed_out_at: job.finishedAt,
      finished_at: job.finishedAt,
      started_at: null,
    });
  });

  it('and then printed to its end: the job’s record goes on, through a restart, and says how it ended', () => {
    putSpool(0, 2, 7, 'PLA Basic White');
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    const timedOutAt = queue.job(id).finishedAt;
    report('RUNNING', 'ref', { ...printer, progress_percent: 20, layer_current: 10, layer_total: 100 });

    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: null,
      finished_at: null,
      failure_reason: null,
      start_timed_out_at: timedOutAt,
      started_at: '2026-12-18T10:05:00Z',
      progress_percent: 20,
    });
    expect(history.byJob(id)?.filaments[0]).toMatchObject({ spool_id: 7, grams: 12.5 });

    open();
    report('RUNNING', 'ref', { progress_percent: 80, layer_current: 85 });
    report('FINISH', 'ref');

    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: 'completed',
      failure_reason: null,
      start_timed_out_at: timedOutAt,
      progress_percent: 100,
      layer_current: 100,
    });
    // The queue's rules stand: the job stays as the time limit ended it.
    expect(queue.job(id)).toMatchObject({ status: 'FAILED', failureReason: 'start_timeout' });
  });

  it('and then printed and failed', () => {
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    report('RUNNING', 'ref', { ...printer, progress_percent: 35 });
    report('FAILED', 'ref');

    expect(records()).toHaveLength(1);
    expect(history.byJob(id)).toMatchObject({
      result: 'failed',
      failure_reason: 'print_failed',
      progress_percent: 35,
    });
    expect(history.byJob(id)?.start_timed_out_at).not.toBeNull();
  });

  it.each([
    ['another task_id', 'other'],
    ['no task_id', null],
  ])('leaves a print from the screen right after it its own record (%s)', (_name, printRef) => {
    readyJob();
    const id = sendStart();
    queue.startTimedOut(id);
    report('RUNNING', printRef, { name: 'benchy', progress_percent: 5 });

    expect(records()).toEqual([
      expect.objectContaining({ job_id: null, file_name: 'benchy', result: null, progress_percent: 5 }),
      expect.objectContaining({ job_id: id, result: 'failed', failure_reason: 'start_timeout' }),
    ]);
  });
});

describe('a savepoint of the watch that can neither be released nor undone', () => {
  it('is rolled back where it was opened, logged once, and the queue goes on', () => {
    const { log, lines } = capturingLogger();
    let refuseRelease = false;
    // The connection as the print records see it: RELEASE of their savepoint fails, both times.
    const stubborn: Database = {
      ...db,
      exec: (sql) => {
        if (refuseRelease && sql === 'RELEASE print_record') throw new Error('disk I/O error');
        db.exec(sql);
      },
    };
    unwatch?.();
    history = createPrintHistory({ db: stubborn, log, now });
    queue = createQueueService({ db, log, now, onJobSaved: history.jobSaved });
    unwatch = history.watch({ queue, reading: () => reading, foreignPrints: true });

    const benchy = { name: 'benchy', plate: 1, started_at: '2026-12-18T09:59:00Z' };
    refuseRelease = true;
    report('RUNNING', null, { ...benchy, progress_percent: 10 });
    report('RUNNING', null, { ...benchy, progress_percent: 20 });

    // Nothing is left open: the queue's next change goes through, and so do later records.
    expect(db.inTransaction()).toBe(false);
    expect(
      lines.filter((line) => line.msg === 'A print record left its transaction open; it was rolled back'),
    ).toEqual([expect.objectContaining({ level: 'error', what: 'watch' })]);
    queue.setPlateType('textured_plate');
    expect(queue.plate().type).toBe('textured_plate');
    refuseRelease = false;
    report('RUNNING', null, { ...benchy, progress_percent: 30 });
    expect(records()).toEqual([expect.objectContaining({ file_name: 'benchy', progress_percent: 30 })]);
  });
});

describe('logging', () => {
  it('logs a run of failures of the watch once, and again after one write succeeded', () => {
    const { log, lines } = capturingLogger();
    let broken = true;
    unwatch?.();
    history = createPrintHistory({ db, log, now });
    queue = createQueueService({ db, log, now, onJobSaved: history.jobSaved });
    unwatch = history.watch({
      queue,
      reading: () => {
        if (broken) throw new Error('no reading');
        return reading;
      },
      foreignPrints: true,
    });
    const errors = () => lines.filter((line) => line.msg === 'A print record could not be written');

    for (let i = 0; i < 5; i += 1) report('RUNNING', null);
    expect(errors()).toHaveLength(1);
    broken = false;
    report('RUNNING', null);
    broken = true;
    for (let i = 0; i < 5; i += 1) report('RUNNING', null);
    expect(errors()).toHaveLength(2);
    expect(errors().every((line) => line.what === 'watch')).toBe(true);
  });
});

describe('a print started at the printer’s screen', () => {
  const screenJob = { name: 'benchy', plate: 1, started_at: '2026-12-18T09:59:00Z' };

  it('gets a record without a job, which follows the printer to its end', () => {
    report('RUNNING', null, { ...screenJob, progress_percent: 10, layer_current: 3, layer_total: 50 });

    expect(records()).toEqual([
      expect.objectContaining({
        source: 'printer',
        job_id: null,
        file_name: 'benchy',
        plate: 1,
        started_at: '2026-12-18T09:59:00Z',
        sent_at: null,
        result: null,
        progress_percent: 10,
        filaments: [],
      }),
    ]);

    report('RUNNING', null, { progress_percent: 60, layer_current: 30 });
    report('FINISH', null);

    expect(records()).toEqual([
      expect.objectContaining({
        job_id: null,
        result: 'completed',
        progress_percent: 100,
        layer_current: 50,
      }),
    ]);
  });

  it.each([
    ['stopped at the screen', 'FAILED', PRINT_ERROR_CODES.STOPPED, 'cancelled', null],
    ['failed', 'FAILED', null, 'failed', 'print_failed'],
    ['gone from the printer', 'IDLE', null, 'failed', 'printer_lost_print'],
  ])('ends as %s', (_name, state, printError, result, reason) => {
    report('RUNNING', null, screenJob);
    reading = { ...reading, print_error: printError };
    report(state, null);

    expect(records()[0]).toMatchObject({ result, failure_reason: reason });
  });

  it('is followed across a restart of the bridge', () => {
    report('RUNNING', null, screenJob);
    open();
    report('RUNNING', null, { progress_percent: 70 });
    report('FINISH', null);

    expect(records()).toEqual([expect.objectContaining({ job_id: null, result: 'completed' })]);
  });

  it('is not recorded from the replay of a recording', () => {
    open(silentLogger, false);
    report('RUNNING', null, screenJob);

    expect(records()).toEqual([]);
  });

  it('ends unseen when the queue starts a job before its end was seen', () => {
    report('RUNNING', null, screenJob);
    // The watcher misses the end (here: it is gone), and a person confirms the plate (inside `readyJob`).
    unwatch?.();
    readyJob();
    const id = sendStart();

    expect(records()).toEqual([
      expect.objectContaining({ job_id: id, result: null }),
      expect.objectContaining({ job_id: null, result: 'failed', failure_reason: 'printer_lost_print' }),
    ]);
  });
});

describe('the list', () => {
  it('pages newest first with a cursor', () => {
    for (const name of ['a', 'b', 'c']) {
      readyJob(name);
      queue.cancel(beginStart());
    }

    const first = history.page(2);
    expect(first.records.map((record) => record.file_name)).toEqual(['c.gcode.3mf', 'b.gcode.3mf']);
    expect(first.next_before).toBe(first.records[1]?.id);

    const second = history.page(2, first.next_before ?? undefined);
    expect(second.records.map((record) => record.file_name)).toEqual(['a.gcode.3mf']);
    expect(second.next_before).toBeNull();
  });
});
