import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { MAX_UNSEEN_MS } from '../../src/services/queue/machine.ts';
import {
  createQueueService,
  type PreflightCheck,
  type QueueService,
} from '../../src/services/queue/service.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { capturingLogger } from '../helpers.ts';

let db: Database;
let queue: QueueService;
let clock: number;
let seconds: number;

/** A wall clock that moves a second with every reading, so that the order of times can be seen. */
const now = () => `2026-12-14T10:00:${String(seconds++).padStart(2, '0')}Z`;

function open(): QueueService {
  return createQueueService({ db, log: silentLogger, now });
}

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  clock = 0;
  seconds = 0;
  queue = open();
});

afterEach(() => {
  db.close();
});

const file = (name: string) => ({
  filename: `${name}.gcode.3mf`,
  filePath: `files/${name}.gcode.3mf`,
  plate: 1,
});

/** The printer reports a state, one second after the last report. */
function report(gcodeState: string, printRef: string | null = null): void {
  clock += 1000;
  queue.printerObserved({ at: clock, connected: true, gcodeState, printRef });
}

/** A job that may start: added, pre-flight passed, released. */
function ready(name: string) {
  const job = queue.add(file(name));
  queue.setPreflight(job.id, 'passed');
  return queue.release(job.id);
}

/** Starts the next job up to the sent start command and returns it. */
function start(printRef: string | null = 'ref') {
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error(`nothing started: ${begun.waiting.reason}`);
  return queue.startSent(begun.started.id, printRef);
}

function refusalOf(action: () => unknown): { status: number; code: string; message: string } {
  try {
    action();
  } catch (error) {
    if (error instanceof AppError) {
      return { status: error.status, code: error.code, message: error.toBody(API_MESSAGES.en).error.message };
    }
    throw error;
  }
  throw new Error('the action was not refused');
}

const statuses = () => queue.jobs().map((job) => `${job.filename.replace('.gcode.3mf', '')}:${job.status}`);
const order = () =>
  queue
    .jobs()
    .filter((job) => job.status === 'QUEUED')
    .map((job) => `${job.queuePosition}:${job.filename.replace('.gcode.3mf', '')}`);

// ---------------------------------------------------------------------------------------------------------

describe('adding a job', () => {
  it('puts it at the end of the queue, on hold, with its pre-flight pending', () => {
    const first = queue.add(file('a'));
    const second = queue.add({ ...file('b'), plate: 2, requestId: 17 });

    expect(first).toMatchObject({
      id: 1,
      filename: 'a.gcode.3mf',
      filePath: 'files/a.gcode.3mf',
      plate: 1,
      requestId: null,
      status: 'QUEUED',
      queuePosition: 1,
      onHold: true,
      preflight: 'pending',
      outcome: null,
      requeuedFrom: null,
      startedAt: null,
      finishedAt: null,
    });
    expect(second).toMatchObject({ id: 2, plate: 2, requestId: 17, queuePosition: 2 });
    expect(first.createdAt).toBe(first.updatedAt);
  });

  it('does not let it start: nobody has released it', () => {
    report('IDLE');
    queue.confirmPlate();
    queue.add(file('a'));

    expect(queue.decision()).toEqual({ action: 'wait', reason: 'nothing_released' });
    expect(queue.beginStart()).toEqual({ waiting: { action: 'wait', reason: 'nothing_released' } });
  });
});

describe('what a person may do', () => {
  it('releases a job only after its pre-flight passed', () => {
    const job = queue.add(file('a'));

    expect(refusalOf(() => queue.release(job.id))).toEqual({
      status: 409,
      code: 'conflict',
      message: 'A job can only be released once its pre-flight check has passed.',
    });

    queue.setPreflight(job.id, 'passed');
    expect(queue.release(job.id)).toMatchObject({ onHold: false, preflight: 'passed' });
    expect(queue.hold(job.id)).toMatchObject({ onHold: true });
  });

  it('puts a released job back on hold when its pre-flight no longer passes', () => {
    const job = ready('a');

    expect(queue.setPreflight(job.id, 'blocked')).toMatchObject({
      onHold: true,
      preflight: 'blocked',
      holdReason: 'preflight_blocked',
    });
  });

  it('keeps the filament mapping of the release pre-flight, and holds a job whose mapping changed', () => {
    const slot0 = { use_ams: true, ams_mapping: [0], ams_mapping2: [{ ams_id: 0, slot_id: 0 }] };
    const slot1 = { use_ams: true, ams_mapping: [1], ams_mapping2: [{ ams_id: 0, slot_id: 1 }] };
    const job = queue.add(file('a'));
    expect(job.printMapping).toBeNull();

    queue.setPreflight(job.id, 'passed', slot0);
    expect(queue.release(job.id)).toMatchObject({ onHold: false, printMapping: slot0 });
    // The same mapping again: still released.
    expect(queue.setPreflight(job.id, 'passed', { ...slot0 })).toMatchObject({
      onHold: false,
      printMapping: slot0,
    });
    // The spool moved: the person released another mapping than this one.
    expect(queue.setPreflight(job.id, 'passed', slot1)).toMatchObject({
      onHold: true,
      preflight: 'passed',
      printMapping: slot1,
      holdReason: 'mapping_changed',
    });
    // Released again, the new mapping is the one released, and the reason is gone.
    expect(queue.release(job.id)).toMatchObject({ onHold: false, printMapping: slot1, holdReason: null });
  });

  it('answers 404 for a job that does not exist', () => {
    for (const action of [
      () => queue.job(99),
      () => queue.release(99),
      () => queue.hold(99),
      () => queue.move(99, 'top'),
      () => queue.remove(99),
      () => queue.requeue(99),
      () => queue.cancel(99),
    ]) {
      expect(refusalOf(action)).toEqual({ status: 404, code: 'not_found', message: 'There is no job 99.' });
    }
  });

  it('moves a job within the queue and keeps the places without gaps', () => {
    for (const name of ['a', 'b', 'c', 'd']) queue.add(file(name));
    expect(order()).toEqual(['1:a', '2:b', '3:c', '4:d']);

    queue.move(4, 'top');
    expect(order()).toEqual(['1:d', '2:a', '3:b', '4:c']);
    queue.move(4, 'down');
    expect(order()).toEqual(['1:a', '2:d', '3:b', '4:c']);
    queue.move(3, 'up');
    expect(order()).toEqual(['1:a', '2:d', '3:c', '4:b']);
    queue.move(1, 'bottom');
    expect(order()).toEqual(['1:d', '2:c', '3:b', '4:a']);
    queue.move(4, 'up');
    queue.move(1, 'down');
    expect(order()).toEqual(['1:d', '2:c', '3:b', '4:a']);
  });

  it('closes the gap when a queued job is deleted or starts', () => {
    for (const name of ['a', 'b', 'c']) ready(name);
    report('IDLE');
    queue.confirmPlate();

    queue.remove(2);
    expect(order()).toEqual(['1:a', '2:c']);
    start();
    expect(order()).toEqual(['1:c']);
    expect(queue.job(1).queuePosition).toBeNull();
  });

  it('does not move, hold or release a job that is no longer waiting', () => {
    ready('a');
    report('IDLE');
    queue.confirmPlate();
    start();

    for (const action of [() => queue.move(1, 'top'), () => queue.hold(1), () => queue.release(1)]) {
      expect(refusalOf(action).message).toBe('This job is no longer waiting in the queue.');
    }
  });

  it('deletes a waiting or an ended job, but not the active one', () => {
    ready('a');
    queue.add(file('b'));
    report('IDLE');
    queue.confirmPlate();
    start();

    expect(refusalOf(() => queue.remove(1)).message).toBe(
      'This job is being started or printed. Cancel it first.',
    );
    queue.remove(2);
    report('RUNNING', 'ref');
    report('FINISH', 'ref');
    queue.remove(1);

    expect(queue.jobs()).toEqual([]);
  });

  it('cancels only the active job', () => {
    ready('a');

    expect(refusalOf(() => queue.cancel(1)).message).toBe(
      'Only a job that is being started or printed can be cancelled.',
    );
  });

  it('queues an ended job again as a new job on hold, and leaves the old one alone', () => {
    const first = queue.add({ ...file('a'), plate: 3, requestId: 5 });
    queue.setPreflight(first.id, 'passed');
    queue.release(first.id);
    report('IDLE');
    queue.confirmPlate();
    start();
    report('RUNNING', 'ref');
    report('FAILED', 'ref');

    const again = queue.requeue(first.id);

    expect(again).toMatchObject({
      id: 2,
      filename: 'a.gcode.3mf',
      filePath: 'files/a.gcode.3mf',
      plate: 3,
      requestId: 5,
      requeuedFrom: 1,
      status: 'QUEUED',
      queuePosition: 1,
      onHold: true,
      preflight: 'pending',
      printRef: null,
      failureReason: null,
    });
    expect(queue.job(1)).toMatchObject({ status: 'FAILED', failureReason: 'print_failed' });
    expect(refusalOf(() => queue.requeue(2)).message).toBe('Only a job that has ended can be queued again.');
  });

  it('re-checks the pre-flight of every queued job in one go, or only of the pending ones', () => {
    ready('active');
    report('IDLE');
    queue.confirmPlate();
    start();
    const checked: number[] = [];
    const check: PreflightCheck = (job) => {
      checked.push(job.id);
      return {
        phase: 'release',
        status: 'passed',
        blockers: [],
        warnings: [],
        filaments: [],
        print_mapping: null,
      };
    };
    let calls = 0;
    queue.subscribe(() => {
      calls += 1;
    });

    // Nothing queued: nothing checked, no listener told.
    expect(queue.recheckQueued(check)).toEqual([]);
    expect(calls).toBe(0);

    const released = ready('released');
    const pending = queue.add(file('pending'));
    calls = 0;
    expect(queue.recheckQueued(check, { onlyPending: true }).map((job) => job.id)).toEqual([pending.id]);
    expect(calls).toBe(1);
    expect(queue.recheckQueued(check, { onlyPending: true })).toEqual([]);
    expect(calls).toBe(1);

    expect(queue.recheckQueued(check).map((job) => job.id)).toEqual([released.id, pending.id]);
    expect(checked).toEqual([pending.id, released.id, pending.id]);
    expect(calls).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('the plate', () => {
  it('is unknown when the queue opens, and the queue is locked', () => {
    ready('a');

    expect(queue.plate()).toMatchObject({ state: 'unknown', lastJobId: null });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });
    report('IDLE');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_unknown' });
  });

  it('cannot be confirmed before the printer was seen', () => {
    expect(refusalOf(() => queue.confirmPlate())).toEqual({
      status: 409,
      code: 'conflict',
      message: 'The bridge does not see the state of the printer, so the plate cannot be confirmed now.',
    });
  });

  it('becomes clear by a confirmation and keeps the time of the change', () => {
    report('IDLE');

    const confirmed = queue.confirmPlate();
    const again = queue.confirmPlate();

    expect(confirmed.state).toBe('clear');
    expect(again).toEqual(confirmed);
  });

  it('cannot be confirmed while the printer prints or a job is on its way', () => {
    ready('a');
    report('IDLE');
    queue.confirmPlate();
    queue.beginStart();

    expect(refusalOf(() => queue.confirmPlate()).message).toBe(
      'A job is being started or printed. The plate cannot be confirmed now.',
    );
  });

  it('is occupied by a print that was started at the printer', () => {
    report('IDLE');
    queue.confirmPlate();

    report('RUNNING', 'from-the-touchscreen');

    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: null });
    expect(refusalOf(() => queue.confirmPlate()).message).toBe(
      'The printer is printing. The plate cannot be confirmed now.',
    );
    report('FINISH', 'from-the-touchscreen');
    expect(queue.plate().state).toBe('occupied');
  });

  it('is unknown again after the printer was out of sight for long', () => {
    report('IDLE');
    queue.confirmPlate();

    queue.printerObserved({ at: clock + 1, connected: false, gcodeState: null, printRef: null });
    expect(queue.plate().state).toBe('clear');
    clock += MAX_UNSEEN_MS + 5000;
    queue.printerObserved({ at: clock, connected: true, gcodeState: 'IDLE', printRef: null });

    expect(queue.plate().state).toBe('unknown');
  });

  it('takes the outcome for the job whose print was on it, once', () => {
    ready('a');
    ready('b');
    report('IDLE');
    queue.confirmPlate();
    start('ref-a');
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: 1 });
    report('RUNNING', 'ref-a');
    report('FINISH', 'ref-a');

    queue.confirmPlate('bad');

    expect(queue.job(1)).toMatchObject({ status: 'COMPLETED', outcome: 'bad' });
    expect(queue.plate()).toMatchObject({ state: 'clear', lastJobId: null });
    queue.confirmPlate('good');
    expect(queue.job(1).outcome).toBe('bad');
    expect(queue.job(2).outcome).toBeNull();
  });

  it('sets the build plate type without touching plate state and keeps it across restarts (B16)', () => {
    expect(queue.plate().type).toBeNull();

    // Setting the plate type while unknown must NEVER confirm the plate.
    const setWhileUnknown = queue.setPlateType('textured_plate');
    expect(setWhileUnknown).toMatchObject({ state: 'unknown', type: 'textured_plate' });

    // Confirming the plate keeps the plate type.
    report('IDLE');
    const clear = queue.confirmPlate();
    expect(clear).toMatchObject({ state: 'clear', type: 'textured_plate' });

    // Changing the plate type on a clear plate keeps it clear and preserves `since` (owner decision 2026-12-14).
    const swapped = queue.setPlateType('supertack_plate');
    expect(swapped).toEqual({ ...clear, type: 'supertack_plate' });

    // Changing the plate type on an occupied plate keeps it occupied.
    report('RUNNING', 'foreign');
    expect(queue.setPlateType('cool_plate')).toMatchObject({ state: 'occupied', type: 'cool_plate' });

    // Survives a restart of the bridge while `state` becomes `unknown`.
    queue = open();
    expect(queue.plate()).toMatchObject({ state: 'unknown', type: 'cool_plate' });

    // Clearing the plate type back to null.
    expect(queue.setPlateType(null)).toMatchObject({ state: 'unknown', type: null });
  });

  it('keeps parsed job metadata and copies it on requeue', () => {
    const first = queue.add({
      ...file('part'),
      plate: 2,
      requestId: 12,
      metadata: {
        thumbnailPath: 'thumbnails/abc.png',
        estimatedTimeSeconds: 1800,
        weightGrams: 24.5,
        plateType: 'textured_plate',
        nozzleDiameter: 0.4,
        printerModelId: 'N7',
        printerModel: 'Bambu Lab P2S',
        md5: '6C196557369032C6C4DD846594A41BD5',
        filaments: [
          {
            id: 1,
            type: 'PETG',
            color_hex: '#FFFFFF',
            tray_info_idx: 'OFu1evlr',
            used_grams: 24.5,
            used_meters: 8.1,
          },
        ],
        objects: [{ id: 42, name: 'Bracket', skipped: false, bbox: [1, 2, 3, 4] }],
      },
    });
    expect(first).toMatchObject({
      thumbnailPath: 'thumbnails/abc.png',
      estimatedTimeSeconds: 1800,
      weightGrams: 24.5,
      plateType: 'textured_plate',
      nozzleDiameter: 0.4,
      printerModelId: 'N7',
      printerModel: 'Bambu Lab P2S',
      md5: '6C196557369032C6C4DD846594A41BD5',
    });
    expect(first.filaments).toHaveLength(1);
    expect(first.objects).toHaveLength(1);

    queue.setPreflight(first.id, 'passed');
    queue.release(first.id);
    report('IDLE');
    queue.confirmPlate();
    start('ref-meta');
    report('RUNNING', 'ref-meta');
    report('FINISH', 'ref-meta');

    const copy = queue.requeue(first.id);
    expect(copy).toMatchObject({
      requeuedFrom: first.id,
      thumbnailPath: 'thumbnails/abc.png',
      estimatedTimeSeconds: 1800,
      weightGrams: 24.5,
      plateType: 'textured_plate',
      nozzleDiameter: 0.4,
      printerModelId: 'N7',
      printerModel: 'Bambu Lab P2S',
      md5: '6C196557369032C6C4DD846594A41BD5',
      filaments: first.filaments,
      objects: first.objects,
    });
  });

  it('does not pin a print that was started at the printer on the last job of the queue', () => {
    ready('a');
    report('IDLE');
    queue.confirmPlate();
    start('ref-a');
    report('RUNNING', 'ref-a');
    report('FINISH', 'ref-a');
    expect(queue.plate().lastJobId).toBe(1);

    // Somebody takes the part off and starts another print at the printer without confirming in between.
    report('RUNNING', 'from-the-touchscreen');
    report('FINISH', 'from-the-touchscreen');
    queue.confirmPlate('good');

    expect(queue.plate().lastJobId).toBeNull();
    expect(queue.job(1).outcome).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('a job on its way', () => {
  beforeEach(() => {
    ready('a');
    ready('b');
    report('IDLE');
    queue.confirmPlate();
  });

  it('goes from the queue through the upload and the start to the print, with its times', () => {
    const begun = queue.beginStart();
    expect(begun).toMatchObject({ started: { id: 1, status: 'UPLOADING', queuePosition: null } });
    expect(queue.plate().state).toBe('clear');

    const sent = queue.startSent(1, 'task-1');
    expect(sent).toMatchObject({ status: 'STARTING', printRef: 'task-1', startedAt: null });
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: 1 });

    report('PREPARE', 'task-1');
    const printing = queue.job(1);
    expect(printing).toMatchObject({ status: 'PRINTING', finishedAt: null });
    expect(printing.startedAt).not.toBeNull();

    report('PAUSE', 'task-1');
    expect(queue.job(1).status).toBe('PAUSED');
    report('RUNNING', 'task-1');
    report('FINISH', 'task-1');

    const done = queue.job(1);
    expect(done).toMatchObject({ status: 'COMPLETED', failureReason: null, startedAt: printing.startedAt });
    expect(done.finishedAt).not.toBeNull();
    expect((done.finishedAt as string) > (done.startedAt as string)).toBe(true);
  });

  it('blocks every other start while it is active', () => {
    queue.beginStart();

    expect(queue.beginStart()).toEqual({ waiting: { action: 'wait', reason: 'job_active' } });
    expect(statuses()).toEqual(['a:UPLOADING', 'b:QUEUED']);
  });

  it('puts the job back on hold in front when its start fails before the send; the plate stays clear', () => {
    queue.beginStart();

    expect(queue.startAborted(1, 'upload_failed')).toMatchObject({
      status: 'QUEUED',
      onHold: true,
      holdReason: 'upload_failed',
      queuePosition: 1,
      failureReason: null,
      printRef: null,
    });
    expect(queue.job(2).queuePosition).toBe(2);
    expect(queue.plate().state).toBe('clear');
    // The job is not tried again by itself; the next released one may start.
    expect(queue.decision()).toEqual({ action: 'start', jobId: 2 });

    // A person releases it again: the reason is gone, and it is the next one.
    expect(queue.release(1)).toMatchObject({ onHold: false, holdReason: null });
    expect(queue.decision()).toEqual({ action: 'start', jobId: 1 });
  });

  it('keeps the file name on the stick and the start pre-flight that refused the start', () => {
    queue.beginStart();
    const preflight = {
      phase: 'start' as const,
      status: 'blocked' as const,
      blockers: [{ code: 'usb_stick_missing' as const, scope: 'moment' as const }],
      warnings: [],
      filaments: [],
      print_mapping: null,
    };

    const back = queue.startAborted(1, 'preflight_blocked', {
      remoteName: 'bonzai-1-a.gcode.3mf',
      preflight,
    });

    expect(back).toMatchObject({
      status: 'QUEUED',
      holdReason: 'preflight_blocked',
      remoteName: 'bonzai-1-a.gcode.3mf',
      preflight: 'blocked',
      preflightResult: { phase: 'start', status: 'blocked', blockers: preflight.blockers },
    });
    // The released mapping stays: a release compares the next pre-flight with it.
    expect(back.printMapping).toEqual(queue.job(2).printMapping);
  });

  it('keeps the file name on the stick from the send on', () => {
    queue.beginStart();

    expect(queue.startSent(1, 'ref-a', 'bonzai-1-a.gcode.3mf')).toMatchObject({
      status: 'STARTING',
      printRef: 'ref-a',
      remoteName: 'bonzai-1-a.gcode.3mf',
    });
  });

  it('keeps the warnings of the start after those of the pre-flight, in place of an earlier start’s', () => {
    const warned = {
      code: 'k_profile_not_selected',
      scope: 'moment',
      target: { kind: 'ams', unit: 0, slot: 2 },
    } as const;
    const earlier = { ...warned, target: { kind: 'external' } } as const;
    const lowFilament = {
      code: 'low_filament',
      scope: 'job',
      required_grams: 40,
      remaining_grams: 12,
    } as const;
    // The job kept its release pre-flight with a warning of its own and one of an earlier start.
    db.run(
      'UPDATE jobs SET preflight_result_json = ? WHERE id = 1',
      JSON.stringify({
        phase: 'release',
        status: 'passed',
        checked_at: '2026-12-14T09:00:00Z',
        blockers: [],
        warnings: [lowFilament, earlier],
        print_mapping: null,
      }),
    );

    queue.beginStart();
    expect(queue.startSent(1, 'ref-a', null, [warned]).preflightResult).toEqual({
      phase: 'release',
      status: 'passed',
      checked_at: '2026-12-14T09:00:00Z',
      blockers: [],
      warnings: [lowFilament, warned],
      print_mapping: null,
    });
  });

  it('gives a job without a kept result one of the start that carries only its warnings', () => {
    const warned = { code: 'k_profile_not_selected', scope: 'moment', target: { kind: 'external' } } as const;
    expect(queue.job(1).preflightResult).toBeNull();
    queue.beginStart();
    expect(queue.startSent(1, 'ref-a', null, [warned]).preflightResult).toMatchObject({
      phase: 'start',
      status: 'passed',
      blockers: [],
      warnings: [warned],
      print_mapping: queue.job(1).printMapping,
    });
  });

  it('keeps the pre-flight result as it is when the start has nothing to note', () => {
    queue.beginStart();
    const before = queue.job(1).preflightResult;
    expect(queue.startSent(1, 'ref-a', null, []).preflightResult).toEqual(before);
  });

  it('ends a start that timed out after a cancel as cancelled; the plate stays occupied', () => {
    start();
    queue.cancel(1);

    expect(queue.startTimedOut(1)).toMatchObject({ status: 'CANCELLED', failureReason: null });
    expect(queue.plate().state).toBe('occupied');
  });

  it('tells its listeners after every change, and not after a read', () => {
    let calls = 0;
    const unsubscribe = queue.subscribe(() => {
      calls += 1;
    });

    queue.decision();
    queue.jobs();
    expect(calls).toBe(0);
    queue.hold(2);
    expect(calls).toBe(1);
    // Also after a refused change: the listener looks itself.
    expect(() => queue.move(99, 'top')).toThrow();
    expect(calls).toBe(2);
    report('IDLE');
    expect(calls).toBe(3);
    unsubscribe();
    queue.hold(1);
    expect(calls).toBe(3);
  });

  it('fails when the start is not seen in time, and the plate stays occupied: it may have begun', () => {
    start();

    expect(queue.startTimedOut(1)).toMatchObject({ status: 'FAILED', failureReason: 'start_timeout' });
    expect(queue.plate().state).toBe('occupied');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_occupied' });
  });

  it('is cancelled at once during the upload, and only noted once the start is out', () => {
    queue.beginStart();
    expect(queue.cancel(1)).toMatchObject({ status: 'CANCELLED', cancelRequested: false });

    start('ref-b');
    report('RUNNING', 'ref-b');
    expect(queue.cancel(2)).toMatchObject({ status: 'PRINTING', cancelRequested: true });
    report('FAILED', 'ref-b');

    expect(queue.job(2)).toMatchObject({ status: 'CANCELLED', failureReason: null });
    expect(queue.job(2).finishedAt).not.toBeNull();
  });

  it('refuses an event of the bridge that does not fit, as a mistake in the caller', () => {
    expect(() => queue.startSent(1, 'ref')).toThrow('Job 1 is QUEUED and cannot take the event start_sent');
    expect(() => queue.startAborted(2, 'upload_failed')).toThrow(/cannot take the event start_aborted/);
    queue.beginStart();
    expect(() => queue.setPreflight(1, 'passed')).toThrow(/a pre-flight result is for a queued job/);
    expect(statuses()).toEqual(['a:UPLOADING', 'b:QUEUED']);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('a start of the bridge', () => {
  beforeEach(() => {
    ready('a');
    ready('b');
    report('IDLE');
    queue.confirmPlate();
  });

  it('keeps the queue and makes the plate unknown', () => {
    queue = open();

    expect(order()).toEqual(['1:a', '2:b']);
    expect(queue.job(1)).toMatchObject({ onHold: false, preflight: 'passed' });
    expect(queue.plate().state).toBe('unknown');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });
    report('IDLE');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_unknown' });
  });

  it('fails a job whose upload was cut off, and does not try it again', () => {
    queue.beginStart();

    queue = open();

    expect(queue.job(1)).toMatchObject({ status: 'FAILED', failureReason: 'bridge_restarted' });
    report('IDLE');
    queue.confirmPlate();
    expect(queue.decision()).toEqual({ action: 'start', jobId: 2 });
  });

  it('keeps a job that is printing and follows it again', () => {
    start('ref-a');
    report('RUNNING', 'ref-a');

    queue = open();
    expect(queue.job(1).status).toBe('PRINTING');
    expect(queue.plate().state).toBe('unknown');

    report('RUNNING', 'ref-a');
    expect(queue.plate()).toMatchObject({ state: 'occupied', lastJobId: 1 });
    report('FINISH', 'ref-a');
    expect(queue.job(1).status).toBe('COMPLETED');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_occupied' });

    queue.confirmPlate('good');
    expect(queue.job(1).outcome).toBe('good');
    expect(queue.decision()).toEqual({ action: 'start', jobId: 2 });
  });

  it('learns from the first report what became of a job that was printing', () => {
    start('ref-a');
    report('RUNNING', 'ref-a');

    queue = open();
    report('IDLE');

    expect(queue.job(1)).toMatchObject({ status: 'FAILED', failureReason: 'printer_lost_print' });
    expect(queue.plate().state).toBe('unknown');
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'plate_unknown' });
  });

  it('says in the log what it found', () => {
    queue.beginStart();
    const { log, lines } = capturingLogger();

    createQueueService({ db, log, now });

    expect(lines.map((line) => [line.msg, line.from, line.to])).toEqual([
      ['Plate changed', 'clear', 'unknown'],
      ['Job changed', 'UPLOADING', 'FAILED'],
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('the database', () => {
  it('refuses a second active job even if the code asked for one', () => {
    ready('a');
    ready('b');
    report('IDLE');
    queue.confirmPlate();
    queue.beginStart();

    expect(() => db.run("UPDATE jobs SET status = 'PRINTING', queue_position = NULL WHERE id = 2")).toThrow(
      /UNIQUE constraint failed/,
    );
  });

  it.each([
    ["UPDATE jobs SET status = 'COMPLETED' WHERE id = 1", 'an ended job with a place in the queue'],
    [
      "UPDATE jobs SET status = 'FAILED', queue_position = NULL WHERE id = 1",
      'a failed job without a reason',
    ],
    ['UPDATE jobs SET queue_position = 2 WHERE id = 1', 'two jobs at the same place'],
    ["UPDATE jobs SET status = 'DONE' WHERE id = 1", 'a status that does not exist'],
    ["UPDATE jobs SET outcome = 'fine' WHERE id = 1", 'an outcome that does not exist'],
    ["UPDATE plate SET state = 'empty'", 'a plate state that does not exist'],
    ["UPDATE plate SET plate_type = 'wood_plate'", 'a plate type that does not exist'],
    ['UPDATE jobs SET estimated_time_s = -1 WHERE id = 1', 'negative estimated print time'],
    ['UPDATE jobs SET weight_grams = -0.1 WHERE id = 1', 'negative weight'],
    ['UPDATE jobs SET nozzle_diameter = 0 WHERE id = 1', 'non-positive nozzle diameter'],
    ["INSERT INTO plate (id, state, since) VALUES (2, 'clear', 'x')", 'a second plate'],
    ["UPDATE jobs SET hold_reason = 'tired' WHERE id = 1", 'a hold reason that does not exist'],
    [
      "UPDATE jobs SET status = 'CANCELLED', queue_position = NULL, hold_reason = 'upload_failed' WHERE id = 1",
      'a hold reason on a job that is not queued',
    ],
  ])('refuses %s (%s)', (sql) => {
    queue.add(file('a'));
    queue.add(file('b'));

    expect(() => db.run(sql)).toThrow(/constraint failed/);
  });

  it('rolls a change back as a whole when a part of it fails', () => {
    ready('a');
    report('IDLE');
    queue.confirmPlate();
    queue.beginStart();
    // Make the second step of `startSent` fail: the plate row is gone.
    db.exec('DELETE FROM plate');

    expect(() => queue.startSent(1, 'ref')).toThrow(/plate row is missing/);
    expect(queue.job(1).status).toBe('UPLOADING');
  });

  it('keeps a job with an unreadable stored list visible and logs it once', () => {
    const { log, lines } = capturingLogger();
    queue = createQueueService({ db, log, now });
    queue.add({ ...file('a'), metadata: { md5: 'ABC' } });
    queue.add(file('b'));
    db.run('UPDATE jobs SET filaments_json = ?, objects_json = ? WHERE id = 1', '[{"id":1', '{"id":42}');

    expect(queue.jobs()).toHaveLength(2);
    expect(queue.job(1)).toMatchObject({ md5: 'ABC', filaments: [], objects: [] });
    expect(queue.decision()).toEqual({ action: 'wait', reason: 'printer_offline' });

    const warnings = lines.filter((line) => line.level === 'warn');
    expect(warnings).toEqual([
      expect.objectContaining({ job: 1, column: 'filaments_json' }),
      expect.objectContaining({ job: 1, column: 'objects_json' }),
    ]);
    expect(JSON.stringify(warnings)).not.toContain('[{"id":1');
  });

  it('reads an unreadable stored mapping as none, so a start finds it different', () => {
    const { log, lines } = capturingLogger();
    queue = createQueueService({ db, log, now });
    queue.add(file('a'));
    db.run('UPDATE jobs SET print_mapping_json = ? WHERE id = 1', '{"use_ams":');

    expect(queue.job(1).printMapping).toBeNull();
    expect(lines.filter((line) => line.level === 'warn')).toEqual([
      expect.objectContaining({ job: 1, column: 'print_mapping_json' }),
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('two jobs in a row', () => {
  it('the second starts only after the plate is confirmed clear – the acceptance case of phase 2', () => {
    ready('a');
    ready('b');
    report('IDLE');
    expect(queue.beginStart()).toEqual({ waiting: { action: 'wait', reason: 'plate_unknown' } });

    queue.confirmPlate();
    start('ref-a');
    report('PREPARE', 'ref-a');
    report('RUNNING', 'ref-a');
    report('FINISH', 'ref-a');
    expect(statuses()).toEqual(['b:QUEUED', 'a:COMPLETED']);

    for (let i = 0; i < 5; i++) {
      report('FINISH', 'ref-a');
      expect(queue.beginStart()).toEqual({ waiting: { action: 'wait', reason: 'plate_occupied' } });
    }

    queue.confirmPlate('good');
    expect(start('ref-b')).toMatchObject({ id: 2, status: 'STARTING' });
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('a hook for saved jobs that throws (onJobSaved)', () => {
  const throwing = () => {
    throw new Error('the hook failed');
  };

  /** The queue with a hook (or none) on a database of its own; each run with the same clock from zero. */
  function openWith(onJobSaved?: (before: unknown, after: unknown) => void, log = silentLogger) {
    db.close();
    db = openDatabase(':memory:');
    migrate(db);
    clock = 0;
    seconds = 0;
    queue = createQueueService({ db, log, now, onJobSaved });
    return queue;
  }

  /** Three jobs through starts, a print to its end, an outcome, a time-out and a start aborted before the send. */
  function scenario(): void {
    ready('a');
    ready('b');
    queue.add(file('c'));
    report('IDLE');
    queue.confirmPlate();
    start('ref-a');
    report('RUNNING', 'ref-a');
    report('PAUSE', 'ref-a');
    report('RUNNING', 'ref-a');
    report('FINISH', 'ref-a');
    queue.confirmPlate('bad');
    const b = start('ref-b');
    queue.startTimedOut(b.id);
    report('IDLE');
    queue.confirmPlate();
    queue.setPreflight(3, 'passed');
    queue.release(3);
    const begun = queue.beginStart();
    if (!('started' in begun)) throw new Error('nothing started');
    queue.startAborted(begun.started.id, 'upload_failed');
  }

  it('still lets a job go PRINTING → COMPLETED', () => {
    openWith(throwing);
    ready('a');
    report('IDLE');
    queue.confirmPlate();
    const job = start();
    report('RUNNING', 'ref');
    expect(queue.job(job.id).status).toBe('PRINTING');

    report('FINISH', 'ref');

    expect(queue.job(job.id)).toMatchObject({ status: 'COMPLETED' });
    expect(queue.job(job.id).finishedAt).not.toBeNull();
    expect(queue.plate().state).toBe('occupied');
  });

  it('still takes a plate confirmation with an outcome: clear, and the outcome kept', () => {
    openWith(throwing);
    ready('a');
    report('IDLE');
    queue.confirmPlate();
    const job = start();
    report('RUNNING', 'ref');
    report('FINISH', 'ref');

    queue.confirmPlate('good');

    expect(queue.plate()).toMatchObject({ state: 'clear', lastJobId: null });
    expect(queue.job(job.id).outcome).toBe('good');
  });

  it('leaves the queue exactly as a queue without a hook', () => {
    openWith();
    scenario();
    const without = { jobs: queue.jobs(), plate: queue.plate() };

    openWith(throwing);
    scenario();

    expect({ jobs: queue.jobs(), plate: queue.plate() }).toEqual(without);
    // The places in the queue closed ranks after the hook, and the aborted start went back in front.
    expect(order()).toEqual(['1:c']);
  });

  it('undoes what the hook wrote before it failed, also a statement SQLite refused', () => {
    let calls = 0;
    openWith(() => {
      calls += 1;
      db.run('INSERT INTO hook_writes (n) VALUES (?)', calls);
      // A statement that SQLite refuses: `jobs.filename` must not be NULL.
      if (calls % 2 === 0) db.run('INSERT INTO jobs (id) VALUES (1000)');
      throw new Error('the hook failed');
    });
    db.exec('CREATE TABLE hook_writes (n INTEGER NOT NULL) STRICT');

    scenario();

    expect(calls).toBeGreaterThan(5);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM hook_writes')?.n).toBe(0);
    expect(statuses()).toEqual(['c:QUEUED', 'b:FAILED', 'a:COMPLETED']);
  });

  it('logs a row of failures once, with the job and without its data', () => {
    const { log, lines } = capturingLogger();
    openWith(throwing, log);

    scenario();

    const errors = lines.filter((line) => line.level === 'error');
    expect(errors).toEqual([
      expect.objectContaining({ msg: 'The hook for a saved job failed; the queue goes on', job: 1 }),
    ]);
    expect(JSON.stringify(errors)).not.toContain('gcode.3mf');
  });
});

describe('a hook for deleted jobs (onJobDeleted)', () => {
  it('hears of a deleted job inside the delete’s transaction, before the queue closes ranks', () => {
    db.close();
    db = openDatabase(':memory:');
    migrate(db);
    const heard: { id: number; status: string; stillThere: boolean }[] = [];
    queue = createQueueService({
      db,
      log: silentLogger,
      now,
      onJobDeleted: (job) => {
        const row = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs WHERE id = ?', job.id);
        heard.push({ id: job.id, status: job.status, stillThere: (row?.n ?? 0) > 0 });
      },
    });
    const a = ready('a');
    ready('b');

    queue.remove(a.id);

    expect(heard).toEqual([{ id: a.id, status: 'QUEUED', stillThere: false }]);
    expect(order()).toEqual(['1:b']);
  });

  it('deletes the job also when the hook throws, and logs it once', () => {
    db.close();
    db = openDatabase(':memory:');
    migrate(db);
    const { log, lines } = capturingLogger();
    queue = createQueueService({
      db,
      log,
      now,
      onJobDeleted: () => {
        db.run('INSERT INTO jobs (id) VALUES (1000)');
        throw new Error('the hook failed');
      },
    });
    const a = ready('a');
    const b = ready('b');

    queue.remove(a.id);
    queue.remove(b.id);

    expect(queue.jobs()).toEqual([]);
    expect(lines.filter((line) => line.level === 'error')).toHaveLength(1);
  });
});
