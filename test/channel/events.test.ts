// The job events for the app (AP-27, contract 1 of the bridge → app channel): every transition gives exactly its
// event, in order, written in the queue's transaction, delivered through the outbox to the fake app, which checks each
// body against contract 1 as the app does. The bodies equal the contract's examples in test/fixtures/channel/ – the
// same files the app's tests should take as what the bridge sends – but for the id and the job's id.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import { createJobEvents, type JobEventsDeps } from '../../src/services/channel/events.ts';
import { createPrintHistory, type PrintHistory } from '../../src/services/history/service.ts';
import { createOutbox, type Outbox } from '../../src/services/outbox/service.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { EVENTS_PATH, EventsBodySchema, type EventsBody, type JobEvent } from '../../src/shared/channel.ts';
import type { PrinterJob, PrinterReading } from '../../src/shared/printer.ts';
import { capturingLogger } from '../helpers.ts';

const HOUR = 3_600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A body of test/fixtures/channel/. */
const fixture = (name: string): EventsBody =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'channel', `${name}.json`), 'utf8'));

/** The contract's example of an event as this test's job sends it: its own id, and the job of this database. */
function expected(name: string, jobId: number) {
  const [event] = fixture(name).events;
  return { events: [{ ...event, id: expect.stringMatching(UUID), job: { ...event?.job, id: jobId } }] };
}

let db: Database;
let fake: ReturnType<typeof createFakeApp>;
let outbox: Outbox;
let history: PrintHistory;
let queue: QueueService;
let reading: PrinterReading;
let clock: number;
let unwatch: (() => void) | null = null;

/** A start of the bridge as `src/index.ts` makes it: the outbox, the print records, the events, then the queue. */
function open(options: { log?: Logger; recordOf?: JobEventsDeps['recordOf']; start?: boolean } = {}): void {
  const log = options.log ?? silentLogger;
  unwatch?.();
  outbox = createOutbox({ db, log, delivery: fake.delivery });
  if (options.start !== false) outbox.start();
  history = createPrintHistory({ db, log });
  const events = createJobEvents({
    db,
    log,
    outbox,
    recordOf: options.recordOf ?? ((jobId) => history.byJob(jobId)),
  });
  queue = createQueueService({
    db,
    log,
    onJobSaved: (before, after) => {
      history.jobSaved(before, after);
      events.jobSaved(before, after);
    },
    onJobDeleted: events.jobDeleted,
  });
  unwatch = history.watch({ queue, reading: () => reading, foreignPrints: true });
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T13:00:00Z') });
  db = openDatabase(':memory:');
  migrate(db);
  fake = createFakeApp({ checkChannel: true });
  reading = emptyReading(null);
  clock = 0;
  open();
});

afterEach(async () => {
  unwatch?.();
  await outbox.stop();
  vi.useRealTimers();
  db.close();
});

const at = (iso: string) => vi.setSystemTime(new Date(iso));
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const jobReading = (values: Partial<PrinterJob> = {}): PrinterJob => ({
  name: null,
  plate: null,
  progress_percent: null,
  layer_current: null,
  layer_total: null,
  remaining_minutes: null,
  started_at: null,
  ...values,
});

/** The printer reports a state; `values` of the print it shows. */
function report(gcodeState: string, printRef: string | null = 'ref', values?: Partial<PrinterJob>): void {
  clock += 1000;
  if (values) reading = { ...reading, job: jobReading(values) };
  queue.printerObserved({ at: clock, connected: true, gcodeState, printRef });
}

function clearPlate(): void {
  report('IDLE', null);
  queue.confirmPlate();
}

/** A released job of request 7 (or none), plate 1 of `bracket.gcode.3mf` unless said otherwise. */
function readyJob(options: { requestId?: number | null; plate?: number; estimate?: number | null } = {}) {
  const job = queue.add({
    filename: 'bracket.gcode.3mf',
    filePath: 'files/bracket.gcode.3mf',
    plate: options.plate ?? 1,
    requestId: options.requestId === undefined ? 7 : options.requestId,
    metadata: { estimatedTimeSeconds: options.estimate === undefined ? 5400 : options.estimate },
  });
  queue.setPreflight(job.id, 'passed');
  return queue.release(job.id);
}

/** The next job goes to the printer: uploaded and its start sent. */
function start(ref = 'ref'): number {
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error(`nothing started: ${begun.waiting.reason}`);
  queue.startSent(begun.started.id, ref);
  return begun.started.id;
}

const delivered = () => fake.controls.received().filter((receipt) => receipt.path === EVENTS_PATH);
/** The bodies delivered: job events only, the job events service writes nothing else. */
const bodies = () => delivered().map((receipt) => receipt.body as { events: JobEvent[] });
const types = () => bodies().map((body) => body.events[0]?.type);

describe('the events of a job of a request', () => {
  it('a print to its end and the outcome at the plate: started, completed, outcome – the contract’s examples', async () => {
    at('2026-12-18T14:00:00Z');
    clearPlate();
    readyJob();
    const id = start();
    at('2026-12-18T14:03:00Z');
    report('RUNNING');
    at('2026-12-18T15:31:41Z');
    report('FINISH');
    at('2026-12-18T15:40:00Z');
    queue.confirmPlate('bad');
    await advance();

    expect(bodies()).toEqual([
      expected('job_started', id),
      expected('job_completed', id),
      expected('job_outcome', id),
    ]);
    // The id in the body is the entry's idempotency key, made once; every body fits contract 1.
    for (const receipt of delivered()) {
      expect((receipt.body as EventsBody).events[0]?.id).toBe(receipt.id);
      expect(receipt.receipts).toBe(1);
      EventsBodySchema.parse(receipt.body);
    }
    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0 });
  });

  it('a failed print with another plate of the request queued: open_jobs 1, its share and time', async () => {
    at('2026-12-18T14:00:00Z');
    clearPlate();
    readyJob();
    readyJob({ plate: 2 });
    const id = start();
    at('2026-12-18T14:03:00Z');
    report('RUNNING', 'ref', { progress_percent: 42, layer_current: 120, layer_total: 300 });
    at('2026-12-18T14:43:00Z');
    report('FAILED');
    await advance();

    expect(types()).toEqual(['job_started', 'job_failed']);
    expect(bodies()[1]).toEqual(expected('job_failed', id));
  });

  it('a print cancelled while it printed', async () => {
    at('2026-12-18T14:00:00Z');
    clearPlate();
    readyJob();
    const id = start();
    at('2026-12-18T14:03:00Z');
    report('RUNNING', 'ref', { progress_percent: 10 });
    at('2026-12-18T14:13:00Z');
    queue.cancel(id);
    report('FAILED');
    await advance();

    expect(types()).toEqual(['job_started', 'job_cancelled']);
    expect(bodies()[1]).toEqual(expected('job_cancelled', id));
  });

  it('a queued job deleted: job_removed with the other open jobs of the request', async () => {
    at('2026-12-18T14:03:00Z');
    const job = readyJob();
    queue.remove(job.id);
    await advance();

    expect(bodies()).toEqual([expected('job_removed', job.id)]);
  });

  it('two plates of one request: open_jobs 1 after the first, 0 after the second', async () => {
    clearPlate();
    readyJob({ plate: 1 });
    readyJob({ plate: 2 });
    start('a');
    report('RUNNING', 'a');
    report('FINISH', 'a');
    queue.confirmPlate();
    start('b');
    report('RUNNING', 'b');
    report('FINISH', 'b');
    await advance();

    expect(
      bodies().map((body) => {
        const event = body.events[0];
        return [
          event?.type,
          event?.job.plate,
          event?.data && 'open_jobs' in event.data ? event.data.open_jobs : null,
        ];
      }),
    ).toEqual([
      ['job_started', 1, null],
      ['job_completed', 1, 1],
      ['job_started', 2, null],
      ['job_completed', 2, 0],
    ]);
  });

  it('a start that timed out: job_failed without a job_started, without time or share', async () => {
    clearPlate();
    readyJob({ estimate: null });
    const id = start();
    queue.startTimedOut(id);
    await advance();

    expect(bodies()).toEqual([
      {
        events: [
          expect.objectContaining({
            type: 'job_failed',
            data: {
              open_jobs: 0,
              reason: 'start_timeout',
              print_seconds: null,
              printed_share: null,
              energy: null,
            },
          }),
        ],
      },
    ]);
  });

  it('a job_started without an estimate leaves `data` out', async () => {
    clearPlate();
    readyJob({ estimate: null });
    start();
    report('RUNNING');
    await advance();

    expect(bodies()[0]?.events[0]).not.toHaveProperty('data');
    EventsBodySchema.parse(bodies()[0]);
  });

  it('nothing for the transitions without an event: release, upload, the start sent, a pause, back on hold', async () => {
    clearPlate();
    readyJob();
    const id = start();
    report('RUNNING');
    report('PAUSE');
    report('RUNNING');
    await advance();
    expect(types()).toEqual(['job_started']);

    report('FINISH');
    queue.confirmPlate();
    const again = readyJob();
    const begun = queue.beginStart();
    if (!('started' in begun)) throw new Error('nothing started');
    queue.startAborted(begun.started.id, 'upload_failed');
    await advance();

    expect(types()).toEqual(['job_started', 'job_completed']);
    expect(queue.job(again.id).status).toBe('QUEUED');
    expect(queue.job(id).status).toBe('COMPLETED');
  });
});

describe('a request linked while the job waited on hold (PUT /api/jobs/{id}/request)', () => {
  it('travels with the job: its job_started carries the request id', async () => {
    at('2026-12-18T14:00:00Z');
    clearPlate();
    const added = queue.add({ filename: 'bracket.gcode.3mf', filePath: 'files/bracket.gcode.3mf', plate: 1 });
    expect(added.requestId).toBeNull();
    queue.linkRequest(added.id, 7);
    queue.setPreflight(added.id, 'passed');
    queue.release(added.id);
    const id = start();
    report('RUNNING');
    await advance();

    expect(types()).toEqual(['job_started']);
    expect(bodies()[0]?.events[0]).toMatchObject({ type: 'job_started', job: { id, request_id: 7 } });
  });
});

describe('a job without a request (the owner’s own prints)', () => {
  it('sends no event at all, and the outbox asks nothing', async () => {
    clearPlate();
    readyJob({ requestId: null });
    const id = start();
    report('RUNNING');
    report('FINISH');
    queue.confirmPlate('good');
    const other = readyJob({ requestId: null });
    queue.remove(other.id);
    await advance(HOUR);

    expect(queue.job(id).status).toBe('COMPLETED');
    expect(fake.controls.received()).toEqual([]);
    expect(fake.controls.helloCalls()).toBe(0);
    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0, expired: 0 });
  });
});

describe('written with the change, delivered later', () => {
  it('keeps the events of changes the outbox could not deliver before a crash, and delivers them after the restart', async () => {
    await outbox.stop();
    clearPlate();
    readyJob();
    start();
    report('RUNNING');
    report('FINISH');
    const stored = db.all<{ id: string; kind: string }>('SELECT id, kind FROM outbox ORDER BY seq');
    expect(stored.map((row) => row.kind)).toEqual(['job_started', 'job_completed']);

    // The process ends without a clean stop; a new one opens the same database.
    open();
    await advance();

    expect(delivered().map((receipt) => receipt.id)).toEqual(stored.map((row) => row.id));
    expect(types()).toEqual(['job_started', 'job_completed']);
  });

  it('writes the job_failed of an upload the restart cut off, in the queue’s opening', async () => {
    clearPlate();
    readyJob();
    const begun = queue.beginStart();
    if (!('started' in begun)) throw new Error('nothing started');

    open();
    await advance();

    expect(bodies()).toEqual([
      {
        events: [
          expect.objectContaining({
            type: 'job_failed',
            job: expect.objectContaining({ id: begun.started.id }),
            data: expect.objectContaining({ reason: 'bridge_restarted', print_seconds: null }),
          }),
        ],
      },
    ]);
  });

  it('lets the change through without its event when the event cannot be written, and says so once', async () => {
    const { log, lines } = capturingLogger();
    open({
      log,
      recordOf: () => {
        throw new Error('the record cannot be read');
      },
    });
    clearPlate();
    readyJob();
    readyJob({ plate: 2 });
    const id = start();
    report('RUNNING');
    report('FINISH');
    queue.confirmPlate();
    // The second one ends without the printer showing it first: two failures in a row, logged once.
    const second = start('b');
    report('FINISH', 'b');
    await advance();

    expect(queue.job(id).status).toBe('COMPLETED');
    expect(queue.job(second).status).toBe('COMPLETED');
    expect(history.byJob(id)).toMatchObject({ result: 'completed' });
    expect(types()).toEqual(['job_started']);
    expect(lines.filter((line) => line.msg === 'A job event for the app could not be written')).toHaveLength(
      1,
    );
    // Not silent where an admin looks: both lost events are counted in the outbox's summary.
    expect(outbox.status().lost).toEqual({ count: 2, lastAt: expect.any(String), lastKind: 'job_completed' });
  });

  it('holds the events behind a closed gate, parks none, and delivers them in order once the app has the channel', async () => {
    fake.controls.setHello('no_endpoints');
    clearPlate();
    readyJob();
    start();
    report('RUNNING');
    report('FINISH');
    await advance(2 * HOUR);
    expect(delivered()).toEqual([]);
    expect(outbox.status()).toMatchObject({ pending: 2, parked: 0, gate: { state: 'closed' } });

    fake.controls.setHello('ok');
    await advance(HOUR);

    expect(types()).toEqual(['job_started', 'job_completed']);
  });
});

describe('the contract’s examples (test/fixtures/channel/)', () => {
  it.each(['job_started', 'job_completed', 'job_failed', 'job_cancelled', 'job_outcome', 'job_removed'])(
    '%s fits contract 1 as the bridge sends it',
    (name) => {
      expect(EventsBodySchema.safeParse(fixture(name)).success).toBe(true);
    },
  );

  it('refuses a job event without a request, a missing reason, no event – and fractions of a second, never sent', () => {
    const [completed] = fixture('job_completed').events;
    const [failed] = fixture('job_failed').events;
    const refused = [
      { events: [{ ...completed, job: { ...completed?.job, request_id: null } }] },
      { events: [{ ...failed, data: { ...failed?.data, reason: undefined } }] },
      { events: [{ ...completed, occurred_at: '2026-12-18T15:31:41.5Z' }] },
      { events: [] },
    ];
    for (const body of refused) expect(EventsBodySchema.safeParse(body).success).toBe(false);
  });
});
