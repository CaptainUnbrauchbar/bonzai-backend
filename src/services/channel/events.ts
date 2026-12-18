// The job events for the app (AP-27, contract 1 of the bridge → app channel, `docs/BRIDGE_APP_CHANNEL.md` of the
// main repository, section 4.1): what happened to a job that points to a request of the app, written into the outbox
// inside the queue's transaction of the change it reports. So an event exists if and only if its change was saved;
// its id is made here, once, and is both the item's `id` and the outbox entry's `Idempotency-Key`; `occurred_at` is
// the time of the change, not of the delivery. No Hono. docs/ARCHITECTURE.md, "Job events".
//
// | Event           | From                                                                            |
// | --------------- | ------------------------------------------------------------------------------- |
// | `job_started`   | `STARTING` → `PRINTING` or `PAUSED`: the printer shows the print                |
// | `job_completed` | → `COMPLETED`                                                                   |
// | `job_failed`    | → `FAILED`, with the job's `failure_reason`                                     |
// | `job_cancelled` | → `CANCELLED`                                                                   |
// | `job_outcome`   | the outcome a person gives with the plate confirmation                          |
// | `job_removed`   | a `QUEUED` job deleted                                                          |
//
// A job without a request sends none (the owner's own prints): the contract has no job event without a request; the
// notices for push messages (AP-40, `notices.ts`) go for every print. The bridge has no way to set or change the request of a
// job after its upload, so the contract's `job_started` for a request set on an active job and `job_removed` for a
// request taken away never arise. `open_jobs` – the other jobs of the request that are queued or active – is counted
// in the same transaction. A job event never expires, so it carries no `expires_at`.
//
// Writing an event never stands in the way of the queue: it runs in a savepoint of its own, and one that fails is
// undone, counted as `lost` in the outbox's summary (`GET /api/app-access`, `GET /api/outbox`; in memory, from 0
// after a start) and logged (once for a run of failures), while the queue's change goes through without it.

import { randomUUID } from 'node:crypto';
import type { Database } from '../../db/database.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import {
  EVENTS_PATH,
  type ChannelEnergy,
  type ChannelJob,
  type EventsBody,
  type JobEvent,
} from '../../shared/channel.ts';
import type { PrintRecord } from '../../shared/history.ts';
import type { Outbox } from '../outbox/service.ts';
import { ACTIVE_STATUSES, isFinal } from '../queue/machine.ts';
import type { JobDeletedHook, JobSavedHook } from '../queue/service.ts';
import type { JobRecord } from '../queue/store.ts';

export type JobEventsDeps = {
  db: Database;
  log: Logger;
  outbox: Pick<Outbox, 'enqueue' | 'lost'>;
  /** The print record of a job, for the printed share and the energy of an ended print. */
  recordOf: (jobId: number) => PrintRecord | null;
  now?: () => string;
};

export type JobEvents = {
  /** For the queue's `onJobSaved`, after the print records' hook: inside the queue's transaction. Never throws. */
  jobSaved: JobSavedHook;
  /** For the queue's `onJobDeleted`. Never throws. */
  jobDeleted: JobDeletedHook;
};

/** The longest file name the app takes (contract, section 4). */
const MAX_FILENAME = 255;
/** The job states that still count for a request: queued (on hold or released) and active. */
const OPEN_STATUSES = ['QUEUED', ...ACTIVE_STATUSES];

const seconds = (from: string | null, to: string | null): number | null =>
  from === null || to === null ? null : Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));

/** The job as an event names it; `null` for a job without a request, which sends no job event. */
function channelJob(job: JobRecord): ChannelJob | null {
  if (job.requestId === null) return null;
  const filename = Array.from(job.filename).slice(0, MAX_FILENAME).join('') || `job-${job.id}`;
  return { id: job.id, request_id: job.requestId, filename, plate: job.plate };
}

/** The energy of a print as an event carries it (AP-44); `null` until the smart plug measures it. */
function energyOf(record: PrintRecord | null): ChannelEnergy | null {
  if (!record || record.energy_wh === null) return null;
  const price = record.price_per_kwh;
  const cost = price === null ? null : Math.round(((record.energy_wh * price) / 1000) * 100) / 100;
  return { wh: record.energy_wh, cost_eur: cost, eur_per_kwh: price };
}

/** The type of the end event of a job that ended. */
const endType = (job: JobRecord): JobEvent['type'] =>
  job.status === 'COMPLETED' ? 'job_completed' : job.status === 'CANCELLED' ? 'job_cancelled' : 'job_failed';

/** How much of a print was done when it ended: its highest progress; `null` for one that never printed. */
function printedShare(job: JobRecord, record: PrintRecord | null): number | null {
  if (job.startedAt === null || !record || record.progress_percent === null) return null;
  return Math.min(1, Math.max(0, record.progress_percent / 100));
}

export function createJobEvents({ db, log, outbox, recordOf, now = isoNow }: JobEventsDeps): JobEvents {
  /** The last write failed: the next failure of the row is not logged again. */
  let failing = false;

  /** Other jobs of the request that are queued or active, as the queue's transaction sees them now. */
  function openJobs(job: JobRecord): number {
    const marks = OPEN_STATUSES.map(() => '?').join(', ');
    return (
      db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM jobs WHERE request_id = ? AND id <> ? AND status IN (${marks})`,
        job.requestId,
        job.id,
        ...OPEN_STATUSES,
      )?.n ?? 0
    );
  }

  /** Writes the event into the outbox, in a savepoint of its own; a failure is undone and logged. */
  function write(
    job: JobRecord,
    kind: JobEvent['type'],
    build: (id: string, channel: ChannelJob) => JobEvent,
  ): void {
    const channel = channelJob(job);
    if (!channel) return;
    db.exec('SAVEPOINT job_event');
    try {
      const id = randomUUID();
      const event = build(id, channel);
      const body: EventsBody = { events: [event] };
      outbox.enqueue({ kind: event.type, path: EVENTS_PATH, payload: body, id });
      db.exec('RELEASE job_event');
      failing = false;
    } catch (error) {
      try {
        db.exec('ROLLBACK TO job_event');
        db.exec('RELEASE job_event');
      } catch {
        // The whole transaction is gone (SQLite rolled it back by itself): the queue's guard hears of it.
        throw error;
      }
      // The change goes through without its event: counted where an admin looks (the outbox's `lost`).
      outbox.lost(kind);
      if (!failing)
        log.error('A job event for the app could not be written', { job: job.id, kind, err: error });
      failing = true;
    }
  }

  function endEvent(job: JobRecord, id: string, channel: ChannelJob): JobEvent {
    const record = recordOf(job.id);
    const common = {
      id,
      occurred_at: job.finishedAt ?? now(),
      job: channel,
    };
    const end = {
      open_jobs: openJobs(job),
      print_seconds: seconds(job.startedAt, job.finishedAt),
      energy: energyOf(record),
    };
    if (job.status === 'COMPLETED') return { ...common, type: 'job_completed', data: end };
    if (job.status === 'CANCELLED')
      return { ...common, type: 'job_cancelled', data: { ...end, printed_share: printedShare(job, record) } };
    return {
      ...common,
      type: 'job_failed',
      data: { ...end, reason: job.failureReason ?? 'unknown', printed_share: printedShare(job, record) },
    };
  }

  return {
    jobSaved(before, after) {
      if (after.requestId === null) return;
      if (before.status === 'STARTING' && (after.status === 'PRINTING' || after.status === 'PAUSED')) {
        write(after, 'job_started', (id, channel) => {
          const estimate = after.estimatedTimeSeconds;
          return {
            id,
            type: 'job_started',
            occurred_at: after.startedAt ?? now(),
            job: channel,
            ...(estimate === null ? {} : { data: { estimated_seconds: Math.max(0, Math.round(estimate)) } }),
          };
        });
      }
      if (!isFinal(before.status) && isFinal(after.status))
        write(after, endType(after), (id, channel) => endEvent(after, id, channel));
      if (after.outcome !== null && after.outcome !== before.outcome) {
        const outcome = after.outcome;
        write(after, 'job_outcome', (id, channel) => ({
          id,
          type: 'job_outcome',
          occurred_at: after.updatedAt,
          job: channel,
          data: { outcome },
        }));
      }
    },

    jobDeleted(job) {
      // Only a job that never printed: an ended one has told the app its end already.
      if (job.status !== 'QUEUED') return;
      write(job, 'job_removed', (id, channel) => ({
        id,
        type: 'job_removed',
        occurred_at: now(),
        job: channel,
        data: { open_jobs: openJobs(job) },
      }));
    },
  };
}
