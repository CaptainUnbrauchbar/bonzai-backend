// The machine queue as a pure state machine: what a job may become, what the plate may become, and whether the
// next job may start. No I/O, no clock, no database – the service around it (later) feeds it events and stores
// what it answers. The rules are the binding ones of the project scope, section 4 item 7, and are explained with
// their tables in docs/QUEUE.md.
//
// The three things that must hold whatever happens:
//   1. The plate becomes `clear` only by `confirmPlate` – a person's statement. No event sets it by itself.
//   2. `decide` is the only way to a start, and it starts nothing unless the plate is `clear`.
//   3. A job that has ended never starts again; printing it again is a new job that a person queued.

// ---------------------------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------------------------

export const JOB_STATUSES = [
  'QUEUED',
  'UPLOADING',
  'STARTING',
  'PRINTING',
  'PAUSED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** The job that is on its way to the printer or on it. There is never more than one. */
export const ACTIVE_STATUSES: readonly JobStatus[] = ['UPLOADING', 'STARTING', 'PRINTING', 'PAUSED'];
/** Ended for good. Nothing leads out of these. */
export const FINAL_STATUSES: readonly JobStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

export const isActive = (status: JobStatus): boolean => ACTIVE_STATUSES.includes(status);
export const isFinal = (status: JobStatus): boolean => FINAL_STATUSES.includes(status);

export const FAILURE_REASONS = [
  /**
   * The file did not reach the printer. No transition leads here any more – a start that fails before its command
   * is sent puts the job back on hold (`HOLD_REASONS`) – but jobs that ended so before keep it.
   */
  'upload_failed',
  /** The start command was sent, and no report showed the print beginning. */
  'start_timeout',
  /** The printer ended the print as failed. */
  'print_failed',
  /** The printer no longer shows this print, and the bridge did not see how it ended. */
  'printer_lost_print',
  /** The bridge was restarted while the file was being uploaded. */
  'bridge_restarted',
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/**
 * Why the bridge put a job back on hold: its start failed before the start command was sent, or a pre-flight took its
 * release back (`setPreflight`). Nothing was started and the plate is still clear. A person releases it again;
 * nothing is tried by itself.
 */
export const HOLD_REASONS = [
  /** The file did not reach the printer's USB stick. */
  'upload_failed',
  /**
   * A pre-flight did not pass: the one right before the start (phase `start`), or a release pre-flight that took
   * the release back. Its result is kept with the job.
   */
  'preflight_blocked',
  /**
   * A pre-flight maps the filaments differently from the released mapping: the one right before the start, or a
   * release pre-flight that took the release back.
   */
  'mapping_changed',
  /** The bridge refused the start for another reason before sending it (for example the printer went quiet). */
  'start_refused',
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

export const PREFLIGHT_STATES = ['pending', 'passed', 'blocked'] as const;
/** Result of the pre-flight check (file against printer and loaded filament). Only `passed` lets a job start. */
export type Preflight = (typeof PREFLIGHT_STATES)[number];

/** What the state machine needs to know about a job. */
export type QueueJob = {
  status: JobStatus;
  /** A job on hold stays in the queue and is passed over. Every new job is on hold until a person releases it. */
  onHold: boolean;
  preflight: Preflight;
  /** How the printer names the print this job started, as far as it tells. Set when the start is sent. */
  printRef: string | null;
  /** A person asked to cancel; the job ends as CANCELLED once the printer has stopped. */
  cancelRequested: boolean;
  failureReason: FailureReason | null;
  /** Why the bridge put the job back on hold, if it did; cleared when a person releases it. */
  holdReason: HoldReason | null;
};

/** A new job: queued, on hold, pre-flight still to come. It cannot start until a person releases it. */
export function newJob(): QueueJob {
  return {
    status: 'QUEUED',
    onHold: true,
    preflight: 'pending',
    printRef: null,
    cancelRequested: false,
    failureReason: null,
    holdReason: null,
  };
}

export type JobEvent =
  /** The bridge begins to start this job: the upload is under way. Only after `decide` chose it. */
  | { type: 'begin_start' }
  /** The start failed before its command was sent (upload, pre-flight, refusal): back on hold, in front. */
  | { type: 'start_aborted'; reason: HoldReason }
  /** The file is on the printer and the start command was sent. `printRef` names the print from now on. */
  | { type: 'start_sent'; printRef: string | null }
  | { type: 'start_timed_out' }
  /** A person cancels the job. */
  | { type: 'cancel' }
  | { type: 'printer_printing' }
  | { type: 'printer_paused' }
  | { type: 'printer_finished' }
  | { type: 'printer_failed' }
  /** The printer is idle or shows another print, while this job was thought to be printing. */
  | { type: 'printer_lost' }
  | { type: 'bridge_restarted' };

export type JobEventType = JobEvent['type'];

export const JOB_EVENT_TYPES: readonly JobEventType[] = [
  'begin_start',
  'start_aborted',
  'start_sent',
  'start_timed_out',
  'cancel',
  'printer_printing',
  'printer_paused',
  'printer_finished',
  'printer_failed',
  'printer_lost',
  'bridge_restarted',
];

type Change = (job: QueueJob, event: JobEvent) => QueueJob;

const to =
  (status: JobStatus): Change =>
  (job) => ({ ...job, status });
const fail =
  (failureReason: FailureReason): Change =>
  (job) => ({ ...job, status: 'FAILED', failureReason });
const stay: Change = (job) => job;
const noteCancel: Change = (job) => ({ ...job, cancelRequested: true });
/** The printer reports the end of a print as failed also when it was cancelled: tell the two apart. */
const failedOrCancelled: Change = (job) =>
  job.cancelRequested
    ? { ...job, status: 'CANCELLED' }
    : { ...job, status: 'FAILED', failureReason: 'print_failed' };
/** No report showed the start. After a cancel nothing more is wanted of it. */
const timedOutOrCancelled: Change = (job) =>
  job.cancelRequested
    ? { ...job, status: 'CANCELLED' }
    : { ...job, status: 'FAILED', failureReason: 'start_timeout' };
/** Nothing was sent: the job waits again, on hold, with the reason; a person decides whether to release it. */
const backOnHold: Change = (job, event) => ({
  ...job,
  status: 'QUEUED',
  onHold: true,
  printRef: null,
  holdReason: event.type === 'start_aborted' ? event.reason : 'start_refused',
});
/** The print is gone from the printer. After a cancel that is what was asked for. */
const lostOrCancelled: Change = (job) =>
  job.cancelRequested
    ? { ...job, status: 'CANCELLED' }
    : { ...job, status: 'FAILED', failureReason: 'printer_lost_print' };

/**
 * Every transition there is. An event that is not listed for a status is refused: `transition` returns `null`.
 * docs/QUEUE.md shows this table; test/queue/machine.test.ts tries every pair of status and event against it.
 */
export const JOB_TRANSITIONS: Record<JobStatus, Partial<Record<JobEventType, Change>>> = {
  QUEUED: {
    begin_start: (job) => ({ ...job, status: 'UPLOADING', holdReason: null }),
  },
  UPLOADING: {
    start_aborted: backOnHold,
    start_sent: (job, event) => ({
      ...job,
      status: 'STARTING',
      printRef: event.type === 'start_sent' ? event.printRef : null,
    }),
    // Nothing was started yet, so there is nothing to wait for.
    cancel: to('CANCELLED'),
    bridge_restarted: fail('bridge_restarted'),
  },
  STARTING: {
    printer_printing: to('PRINTING'),
    printer_paused: to('PAUSED'),
    printer_finished: to('COMPLETED'),
    printer_failed: failedOrCancelled,
    start_timed_out: timedOutOrCancelled,
    cancel: noteCancel,
    // The command is out; the first report after the restart tells what became of it.
    bridge_restarted: stay,
  },
  PRINTING: {
    printer_printing: stay,
    printer_paused: to('PAUSED'),
    printer_finished: to('COMPLETED'),
    printer_failed: failedOrCancelled,
    printer_lost: lostOrCancelled,
    cancel: noteCancel,
    bridge_restarted: stay,
  },
  PAUSED: {
    printer_printing: to('PRINTING'),
    printer_paused: stay,
    printer_finished: to('COMPLETED'),
    printer_failed: failedOrCancelled,
    printer_lost: lostOrCancelled,
    cancel: noteCancel,
    bridge_restarted: stay,
  },
  COMPLETED: {},
  FAILED: {},
  CANCELLED: {},
};

/** The job after the event, or `null` when the event is not allowed in the job's status. */
export function transition(job: QueueJob, event: JobEvent): QueueJob | null {
  const change = JOB_TRANSITIONS[job.status][event.type];
  return change ? change(job, event) : null;
}

// ---------------------------------------------------------------------------------------------------------
// What a person may do with a job
// ---------------------------------------------------------------------------------------------------------

export type Refusal =
  | 'job_not_queued'
  | 'job_is_active'
  | 'job_not_ended'
  | 'preflight_not_passed'
  | 'printer_unknown'
  | 'printer_printing';

export type Outcome<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const refuse = <T>(refusal: Refusal): Outcome<T> => ({ ok: false, refusal });

/** Releasing lets the queue start the job. Only a queued job whose pre-flight passed can be released. */
export function release(job: QueueJob): Outcome<QueueJob> {
  if (job.status !== 'QUEUED') return refuse('job_not_queued');
  if (job.preflight !== 'passed') return refuse('preflight_not_passed');
  return ok({ ...job, onHold: false, holdReason: null });
}

export function hold(job: QueueJob): Outcome<QueueJob> {
  if (job.status !== 'QUEUED') return refuse('job_not_queued');
  return ok({ ...job, onHold: true });
}

/**
 * Takes the result of a pre-flight check. A job that is blocked goes back on hold, so that the queue passes it
 * over instead of stopping at it; passing never releases a job by itself. A pass that maps the filaments
 * differently from before (`mappingChanged`) also goes back on hold: the person released the mapping they saw.
 *
 * A released job that goes back on hold so gets the reason: `preflight_blocked` for a result that did not pass,
 * `mapping_changed` for a pass with another mapping. A job that was on hold already keeps its reason, or none: the
 * check did not take a release back.
 */
export function setPreflight(
  job: QueueJob,
  preflight: Preflight,
  { mappingChanged = false }: { mappingChanged?: boolean } = {},
): Outcome<QueueJob> {
  if (job.status !== 'QUEUED') return refuse('job_not_queued');
  if (preflight === 'passed' && !mappingChanged) return ok({ ...job, preflight });
  if (job.onHold) return ok({ ...job, preflight });
  const holdReason: HoldReason = preflight === 'passed' ? 'mapping_changed' : 'preflight_blocked';
  return ok({ ...job, preflight, onHold: true, holdReason });
}

/** A queued job can be moved in the queue; the others are not in it. */
export function canMove(job: QueueJob): Outcome<true> {
  return job.status === 'QUEUED' ? ok(true) : refuse('job_not_queued');
}

/** A job can be deleted while it waits and after it has ended – not while it is on its way or printing. */
export function canDelete(job: QueueJob): Outcome<true> {
  return isActive(job.status) ? refuse('job_is_active') : ok(true);
}

/**
 * Printing a job again is always a new job, queued by a person: on hold, with a fresh pre-flight. The job that
 * has ended stays as it is. Nothing in the bridge calls this by itself.
 */
export function requeue(job: QueueJob): Outcome<QueueJob> {
  return isFinal(job.status) ? ok(newJob()) : refuse('job_not_ended');
}

// ---------------------------------------------------------------------------------------------------------
// The printer, as far as the queue needs it
// ---------------------------------------------------------------------------------------------------------

export const ACTIVITIES = ['ready', 'printing', 'paused', 'unrecognised'] as const;
/**
 * - `ready`: the printer could take a job (`IDLE`, or the last print ended: `FINISH`, `FAILED`).
 * - `printing`: something is being printed or prepared.
 * - `paused`
 * - `unrecognised`: a state this code does not know. Treated as "not ready", never as "nothing is happening".
 */
export type Activity = (typeof ACTIVITIES)[number];

// A Map, not an object: the name comes from the printer, and an object would also answer to `constructor`.
const ACTIVITY_OF = new Map<string, Activity>([
  ['IDLE', 'ready'],
  ['FINISH', 'ready'],
  ['FAILED', 'ready'],
  ['PREPARE', 'printing'],
  ['RUNNING', 'printing'],
  ['SLICING', 'printing'],
  ['PAUSE', 'paused'],
]);

export function activityOf(gcodeState: string | null): Activity {
  return (gcodeState !== null && ACTIVITY_OF.get(gcodeState)) || 'unrecognised';
}

/** One look at the printer. `at` is a monotonic time in milliseconds; only differences of it are used. */
export type PrinterObservation = {
  at: number;
  connected: boolean;
  /** `print.gcode_state` of the report; `null` when not connected or not reported. */
  gcodeState: string | null;
  /** How the printer names its current or last print, as far as it tells; `null` if it does not. */
  printRef: string | null;
};

/** What is remembered of the printer between two looks. */
export type PrinterView = {
  connected: boolean;
  /** When the printer was last seen connected. */
  seenAt: number;
  gcodeState: string | null;
  activity: Activity;
  printRef: string | null;
};

// ---------------------------------------------------------------------------------------------------------
// The plate
// ---------------------------------------------------------------------------------------------------------

export const PLATE_STATES = ['clear', 'occupied', 'unknown'] as const;
export type PlateState = (typeof PLATE_STATES)[number];

/** After every start of the bridge nobody knows what is on the plate. */
export const PLATE_AFTER_BRIDGE_START: PlateState = 'unknown';
/** From the moment the start command is sent, something is – or may be – on the plate. */
export const PLATE_AFTER_START_SENT: PlateState = 'occupied';

/**
 * How long the printer may be out of sight without the plate losing its `clear`: a print cannot begin and end
 * in less. Longer than this, the bridge needs proof that the printer still shows the same print as before.
 * An assumption until the spike at the printer (AP-01) has shown what a short print looks like.
 */
export const MAX_UNSEEN_MS = 30_000;

export type Observed = {
  view: PrinterView;
  plate: PlateState;
  /** What the look means for the job that is being started or printed, if there is one and it means anything. */
  jobEvent: JobEvent | null;
};

/**
 * Takes one look at the printer and says what follows for the plate and for the active job.
 *
 * The plate: any print occupies it, whoever started it. A `clear` plate is no longer known to be clear when the
 * printer is in a state this code does not know, when it shows another print than before, or when it was out of
 * sight for longer than `MAX_UNSEEN_MS` without proof that nothing was printed. This function never returns
 * `clear` unless the plate was `clear` before.
 */
export function observe(
  previous: PrinterView | null,
  observation: PrinterObservation,
  plate: PlateState,
  activeJob: QueueJob | null,
): Observed {
  if (!observation.connected) {
    const view: PrinterView = previous
      ? { ...previous, connected: false }
      : {
          connected: false,
          seenAt: observation.at,
          gcodeState: null,
          activity: 'unrecognised',
          printRef: null,
        };
    return { view, plate, jobEvent: null };
  }

  const activity = activityOf(observation.gcodeState);
  const view: PrinterView = {
    connected: true,
    seenAt: observation.at,
    gcodeState: observation.gcodeState,
    activity,
    printRef: observation.printRef,
  };

  return {
    view,
    plate: plateAfterLook(previous, view, plate),
    jobEvent: activeJob ? jobEventOf(view, activeJob) : null,
  };
}

function plateAfterLook(previous: PrinterView | null, view: PrinterView, plate: PlateState): PlateState {
  if (view.activity === 'printing' || view.activity === 'paused') return 'occupied';
  if (plate !== 'clear') return plate;
  if (view.activity === 'unrecognised') return 'unknown';

  const before = previous?.printRef ?? null;
  const samePrint = before !== null && view.printRef !== null && before === view.printRef;
  const otherPrint = before !== null && view.printRef !== null && before !== view.printRef;
  // The printer shows another print than the last one seen: one that the bridge did not watch.
  if (otherPrint) return 'unknown';

  const outOfSight = previous === null || !previous.connected;
  const unseenFor = previous === null ? Infinity : view.seenAt - previous.seenAt;
  if (outOfSight && unseenFor > MAX_UNSEEN_MS && !samePrint) return 'unknown';

  return 'clear';
}

function jobEventOf(view: PrinterView, job: QueueJob): JobEvent | null {
  // While the file is being uploaded the printer still shows what was before; it says nothing about this job.
  if (job.status !== 'STARTING' && job.status !== 'PRINTING' && job.status !== 'PAUSED') return null;

  const bothKnown = job.printRef !== null && view.printRef !== null;
  /** The printer names another print than the one this job started. */
  const foreign = bothKnown && job.printRef !== view.printRef;
  /** The printer names exactly the print this job started. */
  const proven = bothKnown && job.printRef === view.printRef;
  const starting = job.status === 'STARTING';

  switch (view.activity) {
    case 'printing':
      if (foreign) return starting ? null : { type: 'printer_lost' };
      return { type: 'printer_printing' };
    case 'paused':
      if (foreign) return starting ? null : { type: 'printer_lost' };
      return { type: 'printer_paused' };
    case 'ready': {
      // Before the print begins the printer still reports how the previous one ended. That says nothing about
      // a job that is starting, unless the printer names this very print.
      if (starting) {
        if (!proven) return null;
      } else if (foreign) {
        return { type: 'printer_lost' };
      }
      if (view.gcodeState === 'FINISH') return { type: 'printer_finished' };
      if (view.gcodeState === 'FAILED') return { type: 'printer_failed' };
      // IDLE: the printer has forgotten the print, for example after it was switched off and on.
      return starting ? null : { type: 'printer_lost' };
    }
    case 'unrecognised':
      return null;
  }
}

/**
 * A person says that the plate is empty. This is the only way the plate becomes `clear`.
 *
 * Refused when the bridge cannot see the printer or does not understand its state, when the printer is
 * printing, and when a job is on its way to the printer – in each case the statement could be overtaken by what
 * happens next.
 */
export function confirmPlate(view: PrinterView | null, activeJob: QueueJob | null): Outcome<PlateState> {
  if (activeJob) return refuse('job_is_active');
  if (!view || !view.connected || view.activity === 'unrecognised') return refuse('printer_unknown');
  if (view.activity !== 'ready') return refuse('printer_printing');
  return ok('clear');
}

// ---------------------------------------------------------------------------------------------------------
// May the next job start?
// ---------------------------------------------------------------------------------------------------------

export const WAIT_REASONS = [
  /** A job is being uploaded, started or printed. */
  'job_active',
  'printer_offline',
  /** The printer is printing, paused, or in a state this code does not know. */
  'printer_busy',
  /** Nobody has confirmed the plate since the bridge started, or since something unseen may have happened. */
  'plate_unknown',
  'plate_occupied',
  'queue_empty',
  /** Jobs are waiting, but none is released with a passed pre-flight. */
  'nothing_released',
] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

export type Decision<Id> = { action: 'start'; jobId: Id } | { action: 'wait'; reason: WaitReason };

export type DecisionInput<Id> = {
  /** All jobs that are not ended, the queued ones in the order of the queue. */
  jobs: readonly { id: Id; job: QueueJob }[];
  plate: PlateState;
  view: PrinterView | null;
};

/**
 * Says whether a job may start now, and which. The only way to a start.
 *
 * A job starts only if no other is active, the printer is connected and ready, the plate is confirmed clear, and
 * the job is released with a passed pre-flight. The first such job in the order of the queue is taken; jobs on
 * hold are passed over. Ended jobs are never taken, whatever their state.
 */
export function decide<Id>(input: DecisionInput<Id>): Decision<Id> {
  const wait = (reason: WaitReason): Decision<Id> => ({ action: 'wait', reason });

  if (input.jobs.some(({ job }) => isActive(job.status))) return wait('job_active');
  if (!input.view || !input.view.connected) return wait('printer_offline');
  if (input.view.activity !== 'ready') return wait('printer_busy');
  if (input.plate === 'unknown') return wait('plate_unknown');
  if (input.plate !== 'clear') return wait('plate_occupied');

  const queued = input.jobs.filter(({ job }) => job.status === 'QUEUED');
  if (queued.length === 0) return wait('queue_empty');
  const next = queued.find(({ job }) => !job.onHold && job.preflight === 'passed');
  return next ? { action: 'start', jobId: next.id } : wait('nothing_released');
}
