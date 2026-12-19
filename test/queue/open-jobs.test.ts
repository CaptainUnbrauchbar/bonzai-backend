// What the queue reads per request does not grow with the ended jobs (to-do `queue-decision-reads-all-rows`): the
// decision reads the jobs that have not ended and nothing else, with the same answer as with an empty history.

import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

/** `count` ended jobs straight into the table, as months of printing leave them: the latest end has the highest id. */
function endedJobs(db: Database, count: number): void {
  db.run(
    `INSERT INTO jobs (filename, file_path, plate, status, created_at, updated_at, finished_at, outcome)
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT 'old' || i || '.gcode.3mf', 'files/old' || i || '.gcode.3mf', 1, 'COMPLETED',
            '2026-11-01T10:00:00Z', '2026-11-01T10:00:00Z',
            strftime('%Y-%m-%dT%H:%M:%SZ', '2026-11-01 10:00:00', '+' || i || ' seconds'), 'good'
     FROM n`,
    count,
  );
}

type Trace = { step: string; decision: string; open: string[] }[];

/** A queue with `ended` ended jobs in front of the scenario, driven through the rules; what it decided at each step. */
function scenario(ended: number): { trace: Trace; db: Database; queue: QueueService } {
  const db = openDatabase(':memory:');
  open.push(db);
  migrate(db);
  endedJobs(db, ended);
  let seconds = 0;
  const queue = createQueueService({
    db,
    log: silentLogger,
    now: () =>
      `2026-12-14T10:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds++ % 60).padStart(2, '0')}Z`,
  });
  let clock = 0;
  const report = (gcodeState: string, printRef: string | null = null) => {
    clock += 1000;
    queue.printerObserved({ at: clock, connected: true, gcodeState, printRef });
  };
  const name = (id: number) => queue.job(id).filename;
  const trace: Trace = [];
  const note = (step: string) => {
    const decision = queue.decision();
    trace.push({
      step,
      decision: decision.action === 'start' ? `start ${name(decision.jobId)}` : `wait ${decision.reason}`,
      open: queue.openJobs().map((job) => `${job.filename}:${job.status}:${job.queuePosition}`),
    });
  };
  const add = (filename: string, released: boolean) => {
    const job = queue.add({ filename, filePath: `files/${filename}`, plate: 1 });
    queue.setPreflight(job.id, 'passed');
    if (released) queue.release(job.id);
    return job;
  };

  note('empty');
  const a = add('a.gcode.3mf', true);
  const b = add('b.gcode.3mf', true);
  add('c.gcode.3mf', false);
  note('queued, printer unknown');
  report('IDLE');
  note('printer idle, plate unknown');
  queue.confirmPlate();
  note('plate clear');
  queue.move(b.id, 'top');
  note('moved to the top');
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error('nothing started');
  note('uploading');
  queue.startSent(begun.started.id, 'ref-1');
  report('RUNNING', 'ref-1');
  note('printing');
  report('FINISH', 'ref-1');
  note('finished, plate occupied');
  report('IDLE');
  queue.confirmPlate();
  note('plate cleared again');
  const second = queue.beginStart();
  if (!('started' in second)) throw new Error('nothing started the second time');
  queue.startSent(second.started.id, 'ref-2');
  report('RUNNING', 'ref-2');
  report('FINISH', 'ref-2');
  note('second print finished, plate occupied by it');
  return { trace, db, queue };
}

describe('the decision reads the jobs that have not ended', () => {
  it('decides the same with 1,000 ended jobs as with none, at every step', () => {
    const without = scenario(0);
    const crowded = scenario(1000);
    expect(crowded.trace).toEqual(without.trace);
    // The scenario really went through a start and a wait for the plate.
    expect(without.trace.map((step) => step.decision)).toEqual(
      expect.arrayContaining([
        'wait printer_offline',
        'wait plate_unknown',
        'start b.gcode.3mf',
        'wait plate_occupied',
      ]),
    );
    expect(crowded.queue.endedJobCount()).toBe(1002);
  });

  it('fetches no ended row: the rows of a decision are the open jobs, however many have ended', () => {
    const { db, queue } = scenario(1000);
    const all = db.all.bind(db);
    let fetched = 0;
    db.all = ((sql: string, ...params: never[]) => {
      const rows = all(sql, ...params);
      fetched += rows.length;
      return rows;
    }) as Database['all'];
    const openCount = queue.openJobs().length;
    fetched = 0;
    queue.decision();
    expect(fetched).toBe(openCount);
    expect(openCount).toBeLessThanOrEqual(2);
  });

  it('the open jobs are the front of the full list, in the same order', () => {
    const { queue } = scenario(30);
    const ended = (status: string) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(status);
    expect(queue.openJobs()).toEqual(queue.jobs().filter((job) => !ended(job.status)));
    expect(queue.jobs({ ended: 0 }).filter((job) => !ended(job.status))).toEqual(queue.openJobs());
  });

  it('a limited list is the open jobs, the latest ended ones and the job on the plate, as the full list orders them', () => {
    const { queue } = scenario(40);
    const full = queue.jobs();
    const lastJobId = queue.plate().lastJobId;
    const isEnded = (status: string) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(status);
    const endedInOrder = full.filter((job) => isEnded(job.status));
    expect(lastJobId).not.toBeNull();
    for (const limit of [0, 1, 5, 20, 100]) {
      const expected = full.filter(
        (job) => !isEnded(job.status) || job.id === lastJobId || endedInOrder.indexOf(job) < limit,
      );
      expect(queue.jobs({ ended: limit })).toEqual(expected);
    }
  });

  it('the planner uses the partial indexes, so that neither read scans the table', () => {
    const { db } = scenario(10);
    const plan = (sql: string, ...params: number[]) =>
      db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((row) => row.detail);
    const ended = "('COMPLETED', 'FAILED', 'CANCELLED')";
    expect(
      plan(`SELECT * FROM jobs WHERE status NOT IN ${ended} ORDER BY queue_position`).join('\n'),
    ).toContain('jobs_open');
    expect(
      plan(`SELECT id FROM jobs WHERE status IN ${ended} ORDER BY finished_at DESC, id DESC LIMIT ?`, 5).join(
        '\n',
      ),
    ).toContain('jobs_ended_latest');
  });
});
