import { describe, expect, it } from 'vitest';
import {
  activityOf,
  canDelete,
  canMove,
  confirmPlate,
  decide,
  hold,
  isActive,
  isFinal,
  JOB_EVENT_TYPES,
  JOB_STATUSES,
  JOB_TRANSITIONS,
  MAX_UNSEEN_MS,
  newJob,
  observe,
  PLATE_AFTER_BRIDGE_START,
  PLATE_AFTER_START_SENT,
  PLATE_STATES,
  release,
  requeue,
  setPreflight,
  transition,
  type FailureReason,
  type JobEvent,
  type JobEventType,
  type JobStatus,
  type PlateState,
  type PrinterView,
  type QueueJob,
} from '../../src/services/queue/machine.ts';

const GCODE_STATES = ['IDLE', 'PREPARE', 'RUNNING', 'PAUSE', 'FINISH', 'FAILED'] as const;

function job(overrides: Partial<QueueJob> = {}): QueueJob {
  return { ...newJob(), ...overrides };
}

function event(type: JobEventType): JobEvent {
  if (type === 'start_sent') return { type, printRef: 'ref-1' };
  if (type === 'start_aborted') return { type, reason: 'upload_failed' };
  return { type } as JobEvent;
}

function view(overrides: Partial<PrinterView> = {}): PrinterView {
  const gcodeState = overrides.gcodeState === undefined ? 'IDLE' : overrides.gcodeState;
  return {
    connected: true,
    seenAt: 0,
    gcodeState,
    activity: activityOf(gcodeState),
    printRef: null,
    ...overrides,
  };
}

/** One look at a connected printer. */
function look(gcodeState: string | null, printRef: string | null = null, at = 1000) {
  return { at, connected: true, gcodeState, printRef };
}

// ---------------------------------------------------------------------------------------------------------

describe('a new job', () => {
  it('waits on hold with its pre-flight still to come', () => {
    expect(newJob()).toEqual({
      status: 'QUEUED',
      onHold: true,
      preflight: 'pending',
      printRef: null,
      cancelRequested: false,
      failureReason: null,
      holdReason: null,
    });
  });
});

describe('job transitions', () => {
  // Written out here on purpose, independently of the table in the source: status → event → status after it.
  // A pair that is missing must be refused.
  const EXPECTED: Record<JobStatus, Partial<Record<JobEventType, JobStatus>>> = {
    QUEUED: { begin_start: 'UPLOADING' },
    UPLOADING: {
      start_aborted: 'QUEUED',
      start_sent: 'STARTING',
      cancel: 'CANCELLED',
      bridge_restarted: 'FAILED',
    },
    STARTING: {
      printer_printing: 'PRINTING',
      printer_paused: 'PAUSED',
      printer_finished: 'COMPLETED',
      printer_failed: 'FAILED',
      start_timed_out: 'FAILED',
      cancel: 'STARTING',
      bridge_restarted: 'STARTING',
    },
    PRINTING: {
      printer_printing: 'PRINTING',
      printer_paused: 'PAUSED',
      printer_finished: 'COMPLETED',
      printer_failed: 'FAILED',
      printer_lost: 'FAILED',
      cancel: 'PRINTING',
      bridge_restarted: 'PRINTING',
    },
    PAUSED: {
      printer_printing: 'PRINTING',
      printer_paused: 'PAUSED',
      printer_finished: 'COMPLETED',
      printer_failed: 'FAILED',
      printer_lost: 'FAILED',
      cancel: 'PAUSED',
      bridge_restarted: 'PAUSED',
    },
    COMPLETED: {},
    FAILED: {},
    CANCELLED: {},
  };

  const pairs = JOB_STATUSES.flatMap((status) => JOB_EVENT_TYPES.map((type) => [status, type] as const));

  it.each(pairs)('%s + %s', (status, type) => {
    const after = transition(job({ status }), event(type));
    const expected = EXPECTED[status][type];

    if (expected === undefined) expect(after).toBeNull();
    else expect(after?.status).toBe(expected);
  });

  it('knows every event', () => {
    const inTable = new Set(Object.values(JOB_TRANSITIONS).flatMap((events) => Object.keys(events)));

    expect([...inTable].sort()).toEqual([...JOB_EVENT_TYPES].sort());
  });

  it('leads nowhere from a job that has ended', () => {
    for (const status of JOB_STATUSES.filter(isFinal)) {
      for (const type of JOB_EVENT_TYPES) {
        expect(transition(job({ status }), event(type)), `${status} + ${type}`).toBeNull();
      }
    }
  });

  it('starts a job only from the queue', () => {
    for (const status of JOB_STATUSES) {
      const after = transition(job({ status }), { type: 'begin_start' });
      expect(after?.status ?? null, status).toBe(status === 'QUEUED' ? 'UPLOADING' : null);
    }
  });

  it.each([
    ['UPLOADING', 'bridge_restarted', 'bridge_restarted'],
    ['STARTING', 'start_timed_out', 'start_timeout'],
    ['STARTING', 'printer_failed', 'print_failed'],
    ['PRINTING', 'printer_failed', 'print_failed'],
    ['PAUSED', 'printer_failed', 'print_failed'],
    ['PRINTING', 'printer_lost', 'printer_lost_print'],
    ['PAUSED', 'printer_lost', 'printer_lost_print'],
  ] as const)('%s + %s fails with the reason %s', (status, type, reason: FailureReason) => {
    expect(transition(job({ status }), event(type))).toMatchObject({
      status: 'FAILED',
      failureReason: reason,
    });
  });

  it.each(['upload_failed', 'preflight_blocked', 'mapping_changed', 'start_refused'] as const)(
    'puts a job whose start failed before the send (%s) back on hold with the reason',
    (reason) => {
      const after = transition(job({ status: 'UPLOADING', onHold: false, preflight: 'passed' }), {
        type: 'start_aborted',
        reason,
      });

      expect(after).toEqual({ ...job({ preflight: 'passed' }), holdReason: reason });
    },
  );

  it('clears the reason of a hold when a person releases the job, and when it starts', () => {
    const held = job({ preflight: 'passed', holdReason: 'upload_failed' });

    expect(release(held)).toMatchObject({ ok: true, value: { onHold: false, holdReason: null } });
    expect(transition({ ...held, onHold: false }, { type: 'begin_start' })).toMatchObject({
      status: 'UPLOADING',
      holdReason: null,
    });
    // Putting it on hold or a new pre-flight keeps the reason: nobody has released it yet.
    expect(hold(held)).toMatchObject({ ok: true, value: { holdReason: 'upload_failed' } });
    expect(setPreflight(held, 'passed')).toMatchObject({ ok: true, value: { holdReason: 'upload_failed' } });
  });

  it('ends a start that no report showed after a cancel as cancelled', () => {
    const noted = job({ status: 'STARTING', cancelRequested: true });

    expect(transition(noted, { type: 'start_timed_out' })).toMatchObject({
      status: 'CANCELLED',
      failureReason: null,
    });
  });

  it('remembers how the printer names the print when the start is sent', () => {
    const after = transition(job({ status: 'UPLOADING' }), { type: 'start_sent', printRef: 'task-42' });

    expect(after).toMatchObject({ status: 'STARTING', printRef: 'task-42' });
  });

  describe('cancelling', () => {
    it('ends a job at once while its file is still being uploaded', () => {
      expect(transition(job({ status: 'UPLOADING' }), { type: 'cancel' })).toMatchObject({
        status: 'CANCELLED',
        failureReason: null,
      });
    });

    it.each(['STARTING', 'PRINTING', 'PAUSED'] as const)(
      'is only noted for a %s job, which ends when the printer has stopped',
      (status) => {
        const noted = transition(job({ status }), { type: 'cancel' });
        expect(noted).toMatchObject({ status, cancelRequested: true });

        const stopped = transition(noted as QueueJob, { type: 'printer_failed' });
        expect(stopped).toMatchObject({ status: 'CANCELLED', failureReason: null });
      },
    );

    it('still counts as completed when the print finished before the stop took effect', () => {
      const noted = job({ status: 'PRINTING', cancelRequested: true });

      expect(transition(noted, { type: 'printer_finished' })?.status).toBe('COMPLETED');
    });

    it('counts as cancelled when the printer has dropped the print', () => {
      const noted = job({ status: 'PRINTING', cancelRequested: true });

      expect(transition(noted, { type: 'printer_lost' })).toMatchObject({
        status: 'CANCELLED',
        failureReason: null,
      });
    });

    it('is not an event for a job that still waits – that one is deleted', () => {
      expect(transition(job(), { type: 'cancel' })).toBeNull();
    });
  });

  it('sorts every status into waiting, active or ended', () => {
    for (const status of JOB_STATUSES) {
      const kinds = [status === 'QUEUED', isActive(status), isFinal(status)].filter(Boolean);
      expect(kinds, status).toHaveLength(1);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('what a person may do with a job', () => {
  it('releases a queued job whose pre-flight passed', () => {
    expect(release(job({ preflight: 'passed' }))).toEqual({
      ok: true,
      value: job({ preflight: 'passed', onHold: false }),
    });
  });

  it.each(['pending', 'blocked'] as const)('does not release a job whose pre-flight is %s', (preflight) => {
    expect(release(job({ preflight }))).toEqual({ ok: false, refusal: 'preflight_not_passed' });
  });

  it.each(JOB_STATUSES.filter((status) => status !== 'QUEUED'))(
    'releases, holds and moves only queued jobs, not a %s one',
    (status) => {
      const other = job({ status, preflight: 'passed' });

      expect(release(other)).toEqual({ ok: false, refusal: 'job_not_queued' });
      expect(hold(other)).toEqual({ ok: false, refusal: 'job_not_queued' });
      expect(canMove(other)).toEqual({ ok: false, refusal: 'job_not_queued' });
      expect(setPreflight(other, 'passed')).toEqual({ ok: false, refusal: 'job_not_queued' });
    },
  );

  it('puts a released job back on hold', () => {
    expect(hold(job({ preflight: 'passed', onHold: false }))).toMatchObject({ value: { onHold: true } });
  });

  it('does not release a job by itself when its pre-flight passes', () => {
    expect(setPreflight(job(), 'passed')).toMatchObject({ value: { preflight: 'passed', onHold: true } });
  });

  it('keeps a released job released when its pre-flight passes again', () => {
    const released = job({ preflight: 'passed', onHold: false });

    expect(setPreflight(released, 'passed')).toMatchObject({ value: { onHold: false } });
  });

  it('puts a released job back on hold, with the reason, when its pre-flight passes with another filament mapping', () => {
    const released = job({ preflight: 'passed', onHold: false });

    expect(setPreflight(released, 'passed', { mappingChanged: true })).toEqual({
      ok: true,
      value: { ...released, onHold: true, holdReason: 'mapping_changed' },
    });
    expect(setPreflight(released, 'passed', { mappingChanged: false })).toEqual({
      ok: true,
      value: released,
    });
  });

  it.each(['blocked', 'pending'] as const)(
    'puts a released job back on hold, with the reason, when its pre-flight turns %s',
    (preflight) => {
      const released = job({ preflight: 'passed', onHold: false });

      expect(setPreflight(released, preflight)).toEqual({
        ok: true,
        value: { ...released, preflight, onHold: true, holdReason: 'preflight_blocked' },
      });
      // A blocked result outweighs a changed mapping.
      expect(setPreflight(released, preflight, { mappingChanged: true })).toMatchObject({
        value: { holdReason: 'preflight_blocked' },
      });
    },
  );

  it('gives no reason to a job that was on hold already: the pre-flight took no release back', () => {
    const waiting = job();
    for (const [preflight, mappingChanged] of [
      ['blocked', false],
      ['pending', false],
      ['passed', true],
      ['passed', false],
    ] as const) {
      expect(setPreflight(waiting, preflight, { mappingChanged }), `${preflight} ${mappingChanged}`).toEqual({
        ok: true,
        value: { ...waiting, preflight },
      });
    }
    // One that the bridge put on hold before keeps that reason.
    const aborted = job({ preflight: 'passed', holdReason: 'upload_failed' });
    expect(setPreflight(aborted, 'blocked')).toMatchObject({
      value: { onHold: true, holdReason: 'upload_failed' },
    });
    expect(setPreflight(aborted, 'passed', { mappingChanged: true })).toMatchObject({
      value: { onHold: true, holdReason: 'upload_failed' },
    });
  });

  it('clears the reason a pre-flight gave when a person releases the job again', () => {
    const released = job({ preflight: 'passed', onHold: false });
    const held = setPreflight(released, 'passed', { mappingChanged: true });
    if (!held.ok) throw new Error('setPreflight refused');

    expect(release(held.value)).toEqual({ ok: true, value: released });
  });

  it.each(JOB_STATUSES)('deletes a %s job only if it is not active', (status) => {
    const expected = isActive(status) ? { ok: false, refusal: 'job_is_active' } : { ok: true, value: true };

    expect(canDelete(job({ status }))).toEqual(expected);
  });

  it.each(JOB_STATUSES)('queues a %s job again only if it has ended – as a new job on hold', (status) => {
    const ended = job({
      status,
      onHold: false,
      preflight: 'passed',
      printRef: 'ref-1',
      cancelRequested: true,
      failureReason: 'print_failed',
    });
    const expected = isFinal(status)
      ? { ok: true, value: newJob() }
      : { ok: false, refusal: 'job_not_ended' };

    expect(requeue(ended)).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('the printer as the queue sees it', () => {
  it.each([
    ['IDLE', 'ready'],
    ['FINISH', 'ready'],
    ['FAILED', 'ready'],
    ['PREPARE', 'printing'],
    ['RUNNING', 'printing'],
    ['SLICING', 'printing'],
    ['PAUSE', 'paused'],
    ['SOMETHING_NEW', 'unrecognised'],
    ['', 'unrecognised'],
    ['idle', 'unrecognised'],
    [null, 'unrecognised'],
    ['constructor', 'unrecognised'],
  ] as const)('gcode_state %s is %s', (gcodeState, activity) => {
    expect(activityOf(gcodeState)).toBe(activity);
  });

  it('keeps what it knew when the connection drops', () => {
    const before = view({ gcodeState: 'FINISH', printRef: 'ref-1', seenAt: 500 });

    const {
      view: after,
      plate,
      jobEvent,
    } = observe(
      before,
      { at: 9000, connected: false, gcodeState: null, printRef: null },
      'clear',
      job({ status: 'PRINTING' }),
    );

    expect(after).toEqual({ ...before, connected: false });
    expect(plate).toBe('clear');
    expect(jobEvent).toBeNull();
  });

  it('knows nothing of a printer it has never reached', () => {
    const { view: after } = observe(
      null,
      { at: 0, connected: false, gcodeState: null, printRef: null },
      'unknown',
      null,
    );

    expect(after).toMatchObject({ connected: false, activity: 'unrecognised', gcodeState: null });
  });
});

describe('the plate', () => {
  it('is unknown after a start of the bridge and occupied once a start was sent', () => {
    expect(PLATE_AFTER_BRIDGE_START).toBe('unknown');
    expect(PLATE_AFTER_START_SENT).toBe('occupied');
  });

  const previousViews: [string, PrinterView | null][] = [
    ['never seen', null],
    ['seen idle', view()],
    ['seen with the same print', view({ gcodeState: 'FINISH', printRef: 'ref-1' })],
    ['lost from sight', view({ connected: false })],
  ];

  describe.each(previousViews)('printer %s before', (_name, previous) => {
    it.each(
      PLATE_STATES.flatMap((plate) => ['PREPARE', 'RUNNING', 'PAUSE', 'SLICING'].map((s) => [plate, s])),
    )(
      'a %s plate is occupied when the printer reports %s, whoever started the print',
      (plate, gcodeState) => {
        expect(observe(previous, look(gcodeState as string), plate as PlateState, null).plate).toBe(
          'occupied',
        );
      },
    );

    // The heart of the safety gate: no report of the printer ever makes the plate clear.
    it.each(
      (['occupied', 'unknown'] as const).flatMap((plate) =>
        [...GCODE_STATES, 'SOMETHING_NEW', null].flatMap((gcodeState) =>
          [null, 'ref-1', 'ref-2'].map((printRef) => [plate, gcodeState, printRef] as const),
        ),
      ),
    )('a plate that is %s never becomes clear by a report (%s, print %s)', (plate, gcodeState, printRef) => {
      for (const at of [1, MAX_UNSEEN_MS, MAX_UNSEEN_MS * 10]) {
        expect(observe(previous, look(gcodeState, printRef, at), plate, null).plate).not.toBe('clear');
      }
    });
  });

  describe('that is clear', () => {
    it.each(['IDLE', 'FINISH', 'FAILED'])(
      'stays clear while the printer is in sight and reports %s',
      (state) => {
        expect(observe(view(), look(state), 'clear', null).plate).toBe('clear');
      },
    );

    it('stays clear when the printer still shows the print it showed before', () => {
      const before = view({ gcodeState: 'FINISH', printRef: 'ref-1' });

      expect(observe(before, look('FINISH', 'ref-1'), 'clear', null).plate).toBe('clear');
    });

    it('is unknown when the printer is in a state this code does not know', () => {
      expect(observe(view(), look('SOMETHING_NEW'), 'clear', null).plate).toBe('unknown');
    });

    it('is unknown when the printer shows another print than before: one the bridge did not watch', () => {
      const before = view({ gcodeState: 'FINISH', printRef: 'ref-1' });

      expect(observe(before, look('FINISH', 'ref-2'), 'clear', null).plate).toBe('unknown');
    });

    it('stays clear after the printer was out of sight too briefly for a print', () => {
      const lost = view({ connected: false, seenAt: 1000 });

      expect(observe(lost, look('IDLE', null, 1000 + MAX_UNSEEN_MS), 'clear', null).plate).toBe('clear');
    });

    it('is unknown after the printer was out of sight for longer, without proof that nothing was printed', () => {
      const lost = view({ connected: false, seenAt: 1000 });

      expect(observe(lost, look('IDLE', null, 1001 + MAX_UNSEEN_MS), 'clear', null).plate).toBe('unknown');
      expect(observe(lost, look('FINISH', 'ref-1', 1001 + MAX_UNSEEN_MS), 'clear', null).plate).toBe(
        'unknown',
      );
    });

    it('stays clear after a long time out of sight when the printer shows the same print as before', () => {
      const lost = view({ connected: false, seenAt: 1000, gcodeState: 'FINISH', printRef: 'ref-1' });

      expect(observe(lost, look('FINISH', 'ref-1', 10 * MAX_UNSEEN_MS), 'clear', null).plate).toBe('clear');
    });

    it('is occupied when the printer comes back printing', () => {
      const lost = view({ connected: false, seenAt: 1000 });

      expect(observe(lost, look('RUNNING', null, 1500), 'clear', null).plate).toBe('occupied');
    });

    it('is unknown on a first look, when nothing was seen before', () => {
      expect(observe(null, look('IDLE'), 'clear', null).plate).toBe('unknown');
    });
  });

  describe('confirmed by a person', () => {
    it.each(['IDLE', 'FINISH', 'FAILED'])('becomes clear while the printer reports %s', (gcodeState) => {
      expect(confirmPlate(view({ gcodeState }), null)).toEqual({ ok: true, value: 'clear' });
    });

    it.each(['PREPARE', 'RUNNING', 'PAUSE', 'SLICING'])(
      'is refused while the printer reports %s',
      (state) => {
        expect(confirmPlate(view({ gcodeState: state }), null)).toEqual({
          ok: false,
          refusal: 'printer_printing',
        });
      },
    );

    it('is refused when the bridge cannot see the printer or does not understand its state', () => {
      const refused = { ok: false, refusal: 'printer_unknown' };

      expect(confirmPlate(null, null)).toEqual(refused);
      expect(confirmPlate(view({ connected: false }), null)).toEqual(refused);
      expect(confirmPlate(view({ gcodeState: 'SOMETHING_NEW' }), null)).toEqual(refused);
      expect(confirmPlate(view({ gcodeState: null }), null)).toEqual(refused);
    });

    it.each(JOB_STATUSES.filter(isActive))('is refused while a job is %s', (status) => {
      expect(confirmPlate(view(), job({ status }))).toEqual({ ok: false, refusal: 'job_is_active' });
    });
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('what a look at the printer means for the active job', () => {
  const eventOf = (
    status: JobStatus,
    gcodeState: string | null,
    refs: { job: string | null; printer: string | null },
  ) =>
    observe(view(), look(gcodeState, refs.printer), 'occupied', job({ status, printRef: refs.job })).jobEvent
      ?.type ?? null;

  const UNKNOWN = { job: null, printer: null };
  const ONLY_JOB = { job: 'ref-1', printer: null };
  const PROVEN = { job: 'ref-1', printer: 'ref-1' };
  const FOREIGN = { job: 'ref-1', printer: 'ref-2' };

  it('means nothing while the file is still being uploaded', () => {
    for (const gcodeState of GCODE_STATES) {
      expect(eventOf('UPLOADING', gcodeState, PROVEN), gcodeState).toBeNull();
    }
  });

  it('means nothing for a job that waits or has ended', () => {
    for (const status of ['QUEUED', 'COMPLETED', 'FAILED', 'CANCELLED'] as const) {
      expect(eventOf(status, 'RUNNING', PROVEN), status).toBeNull();
    }
  });

  describe('a job that is starting', () => {
    it.each([UNKNOWN, ONLY_JOB, PROVEN])('begins when the printer prints (%o)', (refs) => {
      expect(eventOf('STARTING', 'PREPARE', refs)).toBe('printer_printing');
      expect(eventOf('STARTING', 'RUNNING', refs)).toBe('printer_printing');
      expect(eventOf('STARTING', 'PAUSE', refs)).toBe('printer_paused');
    });

    it('ignores how the previous print ended, which the printer still reports', () => {
      for (const refs of [UNKNOWN, ONLY_JOB, FOREIGN]) {
        expect(eventOf('STARTING', 'FINISH', refs)).toBeNull();
        expect(eventOf('STARTING', 'FAILED', refs)).toBeNull();
        expect(eventOf('STARTING', 'IDLE', refs)).toBeNull();
      }
    });

    it('takes the end only when the printer names this very print', () => {
      expect(eventOf('STARTING', 'FINISH', PROVEN)).toBe('printer_finished');
      expect(eventOf('STARTING', 'FAILED', PROVEN)).toBe('printer_failed');
      expect(eventOf('STARTING', 'IDLE', PROVEN)).toBeNull();
    });

    it("does not take another print for its own: the start's time limit decides", () => {
      expect(eventOf('STARTING', 'RUNNING', FOREIGN)).toBeNull();
      expect(eventOf('STARTING', 'PAUSE', FOREIGN)).toBeNull();
    });
  });

  describe.each(['PRINTING', 'PAUSED'] as const)('a job that is %s', (status) => {
    it.each([UNKNOWN, ONLY_JOB, PROVEN])('follows the printer (%o)', (refs) => {
      expect(eventOf(status, 'RUNNING', refs)).toBe('printer_printing');
      expect(eventOf(status, 'PREPARE', refs)).toBe('printer_printing');
      expect(eventOf(status, 'PAUSE', refs)).toBe('printer_paused');
      expect(eventOf(status, 'FINISH', refs)).toBe('printer_finished');
      expect(eventOf(status, 'FAILED', refs)).toBe('printer_failed');
    });

    it('is lost when the printer is idle: it has forgotten the print', () => {
      for (const refs of [UNKNOWN, ONLY_JOB, PROVEN, FOREIGN]) {
        expect(eventOf(status, 'IDLE', refs)).toBe('printer_lost');
      }
    });

    it('is lost when the printer shows another print', () => {
      for (const gcodeState of ['RUNNING', 'PAUSE', 'FINISH', 'FAILED']) {
        expect(eventOf(status, gcodeState, FOREIGN), gcodeState).toBe('printer_lost');
      }
    });

    it('waits when the printer is in a state this code does not know', () => {
      expect(eventOf(status, 'SOMETHING_NEW', PROVEN)).toBeNull();
    });
  });

  it('gives only events the job can take', () => {
    for (const status of JOB_STATUSES) {
      for (const gcodeState of [...GCODE_STATES, 'SOMETHING_NEW', null]) {
        for (const refs of [UNKNOWN, ONLY_JOB, PROVEN, FOREIGN]) {
          const active = job({ status, printRef: refs.job });
          const { jobEvent } = observe(view(), look(gcodeState, refs.printer), 'occupied', active);
          if (jobEvent) expect(transition(active, jobEvent), `${status} ${gcodeState}`).not.toBeNull();
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('may the next job start?', () => {
  const ready = job({ onHold: false, preflight: 'passed' });
  const entry = (id: number, queueJob: QueueJob) => ({ id, job: queueJob });
  const idle = view();

  it('starts the first released job when the plate is clear and the printer ready', () => {
    expect(decide({ jobs: [entry(1, ready), entry(2, ready)], plate: 'clear', view: idle })).toEqual({
      action: 'start',
      jobId: 1,
    });
  });

  it('passes over jobs on hold and jobs without a passed pre-flight', () => {
    const jobs = [
      entry(1, job({ onHold: true, preflight: 'passed' })),
      entry(2, job({ onHold: false, preflight: 'pending' })),
      entry(3, job({ onHold: false, preflight: 'blocked' })),
      entry(4, ready),
    ];

    expect(decide({ jobs, plate: 'clear', view: idle })).toEqual({ action: 'start', jobId: 4 });
  });

  it.each(['IDLE', 'FINISH', 'FAILED'])('takes the printer as ready when it reports %s', (gcodeState) => {
    expect(decide({ jobs: [entry(1, ready)], plate: 'clear', view: view({ gcodeState }) }).action).toBe(
      'start',
    );
  });

  it.each([
    ['plate_unknown', { plate: 'unknown' as const }],
    ['plate_occupied', { plate: 'occupied' as const }],
    ['printer_offline', { view: null }],
    ['printer_offline', { view: view({ connected: false }) }],
    ['printer_busy', { view: view({ gcodeState: 'RUNNING' }) }],
    ['printer_busy', { view: view({ gcodeState: 'PAUSE' }) }],
    ['printer_busy', { view: view({ gcodeState: 'SOMETHING_NEW' }) }],
    ['queue_empty', { jobs: [] }],
    ['queue_empty', { jobs: [entry(9, job({ status: 'COMPLETED', onHold: false, preflight: 'passed' }))] }],
    ['nothing_released', { jobs: [entry(1, job({ preflight: 'passed' }))] }],
    ['nothing_released', { jobs: [entry(1, job({ onHold: false }))] }],
  ])('waits with the reason %s', (reason, change) => {
    const input = { jobs: [entry(1, ready)], plate: 'clear' as PlateState, view: idle as PrinterView | null };

    expect(decide({ ...input, ...change })).toEqual({ action: 'wait', reason });
  });

  it.each(JOB_STATUSES.filter(isActive))('waits while another job is %s', (status) => {
    const jobs = [entry(1, job({ status })), entry(2, ready)];

    expect(decide({ jobs, plate: 'clear', view: idle })).toEqual({ action: 'wait', reason: 'job_active' });
  });

  it('never starts anything unless the plate is clear', () => {
    const views = [
      null,
      view({ connected: false }),
      ...GCODE_STATES.map((gcodeState) => view({ gcodeState })),
    ];

    for (const plate of ['occupied', 'unknown'] as const) {
      for (const printer of views) {
        expect(decide({ jobs: [entry(1, ready)], plate, view: printer }).action).toBe('wait');
      }
    }
  });

  it('never starts a job that has ended, however it looks', () => {
    for (const status of JOB_STATUSES.filter(isFinal)) {
      const ended = job({ status, onHold: false, preflight: 'passed' });

      expect(decide({ jobs: [entry(1, ended)], plate: 'clear', view: idle }).action).toBe('wait');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------

describe('two jobs in a row', () => {
  // A small stand-in for the service: it holds jobs, plate and view and uses nothing but the functions above.
  function bench() {
    const jobs = new Map<number, QueueJob>([
      [1, job({ onHold: false, preflight: 'passed' })],
      [2, job({ onHold: false, preflight: 'passed' })],
    ]);
    let plate: PlateState = PLATE_AFTER_BRIDGE_START;
    let printer: PrinterView | null = null;
    let clock = 0;

    const active = () => [...jobs.entries()].find(([, queueJob]) => isActive(queueJob.status));
    const apply = (id: number, jobEvent: JobEvent) => {
      const after = transition(jobs.get(id) as QueueJob, jobEvent);
      if (!after) throw new Error(`job ${id} cannot take ${jobEvent.type}`);
      jobs.set(id, after);
    };

    return {
      status: (id: number) => jobs.get(id)?.status,
      plate: () => plate,
      decide: () =>
        decide({ jobs: [...jobs].map(([id, queueJob]) => ({ id, job: queueJob })), plate, view: printer }),
      /** The printer reports a state, one second after the last report. */
      report(gcodeState: string, printRef: string | null = null) {
        clock += 1000;
        const current = active();
        const observed = observe(printer, look(gcodeState, printRef, clock), plate, current?.[1] ?? null);
        printer = observed.view;
        plate = observed.plate;
        if (current && observed.jobEvent) apply(current[0], observed.jobEvent);
      },
      confirm() {
        const result = confirmPlate(printer, active()?.[1] ?? null);
        if (result.ok) plate = result.value;
        return result.ok;
      },
      /** Starts what `decide` allows, up to the sent start command. Returns the job, or the reason to wait. */
      startNext() {
        const decision = this.decide();
        if (decision.action === 'wait') return decision.reason;
        apply(decision.jobId, { type: 'begin_start' });
        apply(decision.jobId, { type: 'start_sent', printRef: `ref-${decision.jobId}` });
        plate = PLATE_AFTER_START_SENT;
        return decision.jobId;
      },
      restartBridge() {
        const current = active();
        if (current) apply(current[0], { type: 'bridge_restarted' });
        plate = PLATE_AFTER_BRIDGE_START;
        printer = null;
      },
    };
  }

  it('the second starts only after the plate is confirmed clear', () => {
    const b = bench();
    b.report('IDLE');
    expect(b.startNext()).toBe('plate_unknown');

    expect(b.confirm()).toBe(true);
    expect(b.startNext()).toBe(1);
    expect(b.plate()).toBe('occupied');
    expect(b.startNext()).toBe('job_active');

    b.report('PREPARE', 'ref-1');
    b.report('RUNNING', 'ref-1');
    expect(b.status(1)).toBe('PRINTING');
    expect(b.confirm()).toBe(false);

    b.report('FINISH', 'ref-1');
    expect(b.status(1)).toBe('COMPLETED');
    expect(b.plate()).toBe('occupied');
    expect(b.startNext()).toBe('plate_occupied');
    b.report('FINISH', 'ref-1');
    expect(b.startNext()).toBe('plate_occupied');

    expect(b.confirm()).toBe(true);
    expect(b.startNext()).toBe(2);
  });

  it('also after a restart of the bridge in the middle of the first print', () => {
    const b = bench();
    b.report('IDLE');
    b.confirm();
    b.startNext();
    b.report('RUNNING', 'ref-1');

    b.restartBridge();
    expect(b.status(1)).toBe('PRINTING');
    expect(b.plate()).toBe('unknown');
    expect(b.confirm()).toBe(false);

    b.report('RUNNING', 'ref-1');
    expect(b.plate()).toBe('occupied');
    b.report('FINISH', 'ref-1');
    expect(b.status(1)).toBe('COMPLETED');
    expect(b.startNext()).toBe('plate_occupied');

    expect(b.confirm()).toBe(true);
    expect(b.startNext()).toBe(2);
  });

  it('also after a restart of the bridge during which the first print ended', () => {
    const b = bench();
    b.report('IDLE');
    b.confirm();
    b.startNext();
    b.report('RUNNING', 'ref-1');

    b.restartBridge();
    b.report('FINISH', 'ref-1');

    expect(b.status(1)).toBe('COMPLETED');
    expect(b.plate()).toBe('unknown');
    expect(b.startNext()).toBe('plate_unknown');
    expect(b.confirm()).toBe(true);
    expect(b.startNext()).toBe(2);
  });

  it('also when the first print was started at the printer, not by the queue', () => {
    const b = bench();
    b.report('IDLE');
    expect(b.confirm()).toBe(true);

    b.report('PREPARE', 'from-the-touchscreen');
    expect(b.plate()).toBe('occupied');
    expect(b.startNext()).toBe('printer_busy');
    b.report('RUNNING', 'from-the-touchscreen');
    b.report('FINISH', 'from-the-touchscreen');

    expect(b.status(1)).toBe('QUEUED');
    expect(b.startNext()).toBe('plate_occupied');
    expect(b.confirm()).toBe(true);
    expect(b.startNext()).toBe(1);
  });

  it('a failed print is not repeated: the next job waits for the plate, the failed one stays failed', () => {
    const b = bench();
    b.report('IDLE');
    b.confirm();
    b.startNext();
    b.report('RUNNING', 'ref-1');
    b.report('FAILED', 'ref-1');

    expect(b.status(1)).toBe('FAILED');
    expect(b.startNext()).toBe('plate_occupied');
    expect(b.confirm()).toBe(true);
    expect(b.startNext()).toBe(2);
    expect(b.status(1)).toBe('FAILED');
  });
});
