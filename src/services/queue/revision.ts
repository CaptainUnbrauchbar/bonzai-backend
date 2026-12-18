// The revision of the queue for the live feed (to-do `live-queue-message`): a name for what `GET /api/queue` answers
// now, which changes whenever that answer changes, so that the touch panel and the kiosk's idle helper fetch the queue
// when it changed instead of every few seconds. No Hono.
//
// When it changes: every change of the queue goes through the queue service, which tells its subscribers once the
// change's transaction is over – also a change that was refused half-way and rolled back, and every look at the
// printer. So a notification only marks the revision as possibly stale; the next `current()` reads the state the
// answer is made of – the job rows, the plate row and the decision – and counts a new revision only when that differs
// from the state it saw last. A rolled-back change leaves the state as it was and counts nothing; a committed one
// always shows in the rows. Reading costs one query of the jobs (raw rows, nothing parsed) and the decision, and
// happens only after a notification and only when the feed asks – at most once per second while a client of the
// queue is connected.
//
// What the rows do not hold: whether a job's file is still stored (`has_file`; the retention of the files of ended
// jobs removes old ones without a change of the queue). The retention calls `touch()` after a removal, which counts a
// new revision at the next look whatever the rows say.
//
// The revision is opaque – the start time of the bridge and a count – so it is new after every start and a client
// that compares it for equality never mistakes the state after a restart for the one it fetched before.

import type { Database, SqlValue } from '../../db/database.ts';
import { isoNow } from '../../lib/time.ts';
import type { PrinterLiveQueueMessage } from '../../shared/live.ts';
import { ACTIVE_STATUSES, FINAL_STATUSES, type JobStatus, type PlateState } from './machine.ts';
import { serializeDecision } from './serialize.ts';
import type { QueueService } from './service.ts';

/** The revision of the queue and a few counts of it, as the live feed's `queue` message carries them. */
export type QueueMark = Omit<PrinterLiveQueueMessage, 'type'>;

export interface QueueRevision {
  /** The revision now; reads the queue only when it changed or may have changed since the last call. */
  current(): QueueMark;
  /** Something outside the queue changed what `GET /api/queue` answers (a job's file removed): a new revision. */
  touch(): void;
  /** Stops following the queue. */
  stop(): void;
}

export type QueueRevisionDeps = {
  db: Database;
  queue: Pick<QueueService, 'subscribe' | 'decision'>;
  now?: () => string;
  /** The start of the bridge, for the revision's prefix. */
  startedAtMs?: number;
};

type JobRow = Record<string, SqlValue> & { id: number; status: JobStatus };
type PlateRow = Record<string, SqlValue> & { state: PlateState };

export function createQueueRevision({
  db,
  queue,
  now = isoNow,
  startedAtMs = Date.now(),
}: QueueRevisionDeps): QueueRevision {
  const prefix = startedAtMs.toString(36);
  let count = 0;
  /** A notification came since the last read. */
  let stale = true;
  /** `touch` was called: the next read counts a new revision whatever the rows say. */
  let forced = false;
  let seen: string | null = null;
  let mark: QueueMark | null = null;

  const unsubscribe = queue.subscribe(() => {
    stale = true;
  });

  function read(): { key: string; summary: QueueMark['summary'] } {
    const jobs = db.all<JobRow>('SELECT * FROM jobs ORDER BY id');
    const plate = db.get<PlateRow>('SELECT * FROM plate WHERE id = 1');
    const decision = serializeDecision(queue.decision());
    let active: number | null = null;
    let queued = 0;
    let ended = 0;
    let highest: number | null = null;
    for (const job of jobs) {
      if (ACTIVE_STATUSES.includes(job.status)) active = job.id;
      else if (FINAL_STATUSES.includes(job.status)) ended += 1;
      else queued += 1;
      if (highest === null || job.id > highest) highest = job.id;
    }
    return {
      key: JSON.stringify([plate ?? null, decision, jobs]),
      summary: {
        plate: plate?.state ?? 'unknown',
        active_job_id: active,
        queued,
        highest_job_id: highest,
        ended_total: ended,
      },
    };
  }

  return {
    current() {
      if (!stale && !forced && mark) return mark;
      const wasForced = forced;
      stale = false;
      forced = false;
      const state = read();
      if (!mark || wasForced || state.key !== seen) {
        seen = state.key;
        count += 1;
        mark = { revision: `${prefix}-${count}`, changed_at: now(), summary: state.summary };
      }
      return mark;
    },
    touch() {
      forced = true;
    },
    stop: unsubscribe,
  };
}
