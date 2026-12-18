// The revision of the queue for the live feed (to-do `live-queue-message`): a name for what `GET /api/queue` answers
// now, which changes whenever that answer changes, so that the touch panel and the kiosk's idle helper fetch the queue
// when it changed instead of every few seconds. No Hono.
//
// When it changes: every change of the queue goes through the queue service, which tells its subscribers once the
// change's transaction is over – also a change that was refused half-way and rolled back, and every look at the
// printer. So a notification only marks the revision as possibly stale; the next `current()` reads the state the
// answer is made of – the plate row, the decision, the jobs that have not ended in full, and the ended ones by a few
// aggregates – and counts a new revision only when that differs from the state it saw last. A rolled-back change
// leaves the state as it was and counts nothing; a committed one always shows. The queue notifies at every status
// report (about once a second) and ended jobs are never deleted, so the ended ones are not read row by row: their
// count, highest id, latest `updated_at` (every write of a job sets it) with how many share it, and how many carry
// each outcome (the only field that changes on an ended job, at the plate) – a requeue or a delete changes the count.
// Reading happens only after a notification and only when the feed asks – at most once per second while a client of
// the queue is connected – and stays well below a millisecond with thousands of ended jobs.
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
import { PRINT_OUTCOMES } from './store.ts';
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
type EndedRow = Record<string, SqlValue> & { n: number; max_id: number | null };

const FINAL_MARKS = FINAL_STATUSES.map(() => '?').join(', ');
/** The jobs that have not ended, row by row. */
const LIVE_SQL = `SELECT * FROM jobs WHERE status NOT IN (${FINAL_MARKS}) ORDER BY id`;
/** The ended jobs by aggregates that change with every write of one, a requeue and a delete. */
const ENDED_SQL = `
  SELECT COUNT(*) AS n, MAX(id) AS max_id, MAX(updated_at) AS max_updated,
         SUM(updated_at = (SELECT MAX(updated_at) FROM jobs WHERE status IN (${FINAL_MARKS}))) AS at_max,
         ${PRINT_OUTCOMES.map((_outcome, i) => `SUM(outcome = ?) AS outcome_${i}`).join(', ')}
  FROM jobs WHERE status IN (${FINAL_MARKS})`;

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
    const live = db.all<JobRow>(LIVE_SQL, ...FINAL_STATUSES);
    const ended = db.get<EndedRow>(ENDED_SQL, ...FINAL_STATUSES, ...PRINT_OUTCOMES, ...FINAL_STATUSES);
    const plate = db.get<PlateRow>('SELECT * FROM plate WHERE id = 1');
    const decision = serializeDecision(queue.decision());
    let active: number | null = null;
    let queued = 0;
    let highest: number | null = ended?.max_id ?? null;
    for (const job of live) {
      if (ACTIVE_STATUSES.includes(job.status)) active = job.id;
      else queued += 1;
      if (highest === null || job.id > highest) highest = job.id;
    }
    return {
      key: JSON.stringify([plate ?? null, decision, live, ended ?? null]),
      summary: {
        plate: plate?.state ?? 'unknown',
        active_job_id: active,
        queued,
        highest_job_id: highest,
        ended_total: ended?.n ?? 0,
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
