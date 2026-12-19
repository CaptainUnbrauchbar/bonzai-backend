// The usage bookings (AP-34, contract 1, section 5): what is booked for every way a print ends, the contract's
// example, one booking per filament in the outbox behind the job's end event, written in the transaction of the
// record's end (a crash before its commit leaves neither, one after it loses nothing and doubles nothing), the app's
// answers kept on the record and in the spool copy, and the switch: off, the usage is only kept, and never sent later.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import {
  bookingOf,
  createUsageBookings,
  planUsage,
  type UsageBookings,
} from '../../src/services/channel/bookings.ts';
import { createJobEvents } from '../../src/services/channel/events.ts';
import { createPrintHistory, type PrintHistory } from '../../src/services/history/service.ts';
import { createOutbox, type Outbox, type OutboxEntryInput } from '../../src/services/outbox/service.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { createSpoolService, type SpoolService } from '../../src/services/spools/service.ts';
import {
  BOOKINGS_PATH,
  BookingsBodySchema,
  type Booking,
  type BookingsBody,
} from '../../src/shared/channel.ts';
import type { PrintRecord, RecordFilament } from '../../src/shared/history.ts';
import type { PrinterJob, PrinterReading } from '../../src/shared/printer.ts';
import { capturingLogger } from '../helpers.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------------------------------------------------
// What is booked
// ---------------------------------------------------------------------------------------------------------

const filament = (values: Partial<RecordFilament> = {}): RecordFilament => ({
  filament_id: 1,
  type: 'PETG',
  color_hex: '#1A1A1A',
  grams: 23.4,
  meters: 7.8,
  slot: { ams_id: 0, tray_id: 2 },
  spool_id: 12,
  spool_name: 'PETG Black',
  ...values,
});

function record(values: Partial<PrintRecord> = {}): PrintRecord {
  return {
    id: 3,
    source: 'queue',
    job_id: 41,
    request_id: 7,
    file_name: 'bracket.gcode.3mf',
    plate: 1,
    sent_at: '2026-12-18T12:30:00Z',
    started_at: '2026-12-18T12:31:00Z',
    finished_at: '2026-12-18T14:03:00Z',
    duration_s: 5520,
    result: 'completed',
    failure_reason: null,
    start_timed_out_at: null,
    outcome: null,
    outcome_at: null,
    progress_percent: 100,
    layer_current: 300,
    layer_total: 300,
    estimated_time_s: 5400,
    weight_grams: 23.4,
    filaments: [filament()],
    energy_wh: null,
    price_per_kwh: null,
    energy_method: null,
    energy_power_wh: null,
    usage: null,
    ...values,
  };
}

/** The bookings of a record as `[filament, spool, grams]`, or `null` when nothing can be booked. */
function booked(values: Partial<PrintRecord>) {
  const plan = planUsage(record(values));
  return (
    plan && {
      cause: plan.cause,
      share: plan.share,
      rows: plan.bookings.map((b) => [b.filament_id, b.spool_id, b.grams]),
    }
  );
}

describe('what a print books', () => {
  const twoColours = [
    filament({ filament_id: 1, grams: 40 }),
    filament({
      filament_id: 2,
      type: 'PLA',
      color_hex: '#FFFFFFFF',
      grams: 12.5,
      slot: { ams_id: 0, tray_id: 1 },
      spool_id: null,
      spool_name: null,
    }),
    filament({ filament_id: 3, grams: 0 }),
    filament({ filament_id: 4, grams: null }),
  ];

  it.each<[string, Partial<PrintRecord>, ReturnType<typeof booked>]>([
    [
      'a completed print: the file’s grams, share 1',
      { filaments: twoColours },
      {
        cause: 'completed',
        share: 1,
        rows: [
          [1, 12, 40],
          [2, null, 12.5],
        ],
      },
    ],
    [
      'a completed print called “failed” at the plate: used all the same',
      { outcome: 'bad' as const },
      { cause: 'completed', share: 1, rows: [[1, 12, 23.4]] },
    ],
    [
      'failed at 40 %: grams × 0.4',
      {
        result: 'failed' as const,
        failure_reason: 'print_failed' as const,
        progress_percent: 40,
        filaments: twoColours,
      },
      {
        cause: 'failed',
        share: 0.4,
        rows: [
          [1, 12, 16],
          [2, null, 5],
        ],
      },
    ],
    [
      'cancelled at 33 %: rounded to 0.01 g',
      { result: 'cancelled' as const, progress_percent: 33 },
      { cause: 'cancelled', share: 0.33, rows: [[1, 12, 7.72]] },
    ],
    [
      'ended unseen at 70 % (printer_lost_print): as failed',
      { result: 'failed' as const, failure_reason: 'printer_lost_print' as const, progress_percent: 70 },
      { cause: 'failed', share: 0.7, rows: [[1, 12, 16.38]] },
    ],
    [
      'cancelled before any progress: nothing used',
      { result: 'cancelled' as const, progress_percent: null },
      { cause: 'cancelled', share: 0, rows: [] },
    ],
    [
      'a start that timed out and printed after all, ended as completed',
      { start_timed_out_at: '2026-12-18T12:33:00Z' },
      { cause: 'completed', share: 1, rows: [[1, 12, 23.4]] },
    ],
    [
      'more than the app takes: capped at 10 kg',
      { filaments: [filament({ grams: 12_000 })] },
      { cause: 'completed', share: 1, rows: [[1, 12, 10_000]] },
    ],
  ])('%s', (_name, values, expected) => {
    expect(booked(values)).toEqual(expected);
  });

  it.each<[string, Partial<PrintRecord>]>([
    [
      'a job that never printed (cancelled upload, start timed out)',
      { started_at: null, result: 'failed' as const },
    ],
    [
      'a print from the printer’s screen: no job, no file data',
      { job_id: null, source: 'printer' as const, filaments: [] },
    ],
    ['a print that still runs', { result: null, finished_at: null }],
  ])('nothing for %s', (_name, values) => {
    expect(planUsage(record(values))).toBeNull();
  });

  it('a slot without a spool: a booking without a spool, with the material and the colour (#RRGGBB)', () => {
    const plan = planUsage(
      record({
        filaments: [filament({ spool_id: null, spool_name: null, color_hex: '#ff8800cc', type: ' PLA ' })],
      }),
    );
    expect(plan?.bookings).toEqual([
      {
        filament_id: 1,
        material: 'PLA',
        color_hex: '#FF8800',
        slot: { ams_id: 0, tray_id: 2 },
        spool_id: null,
        spool_name: null,
        grams: 23.4,
      },
    ]);
  });

  const example = (): Booking =>
    (
      JSON.parse(
        readFileSync(join(import.meta.dirname, '..', 'fixtures', 'channel', 'bookings.json'), 'utf8'),
      ) as BookingsBody
    ).bookings[0] as Booking;

  it('the contract’s example, as the bridge writes it', () => {
    expect(BookingsBodySchema.safeParse({ bookings: [example()] }).success).toBe(true);
    const printed = record();
    const plan = planUsage(printed);
    if (!plan?.bookings[0]) throw new Error('no plan');
    expect(bookingOf(printed, plan, plan.bookings[0], example().id)).toEqual(example());
  });

  it('the contract refuses no grams, a colour with alpha, a booking without its fields, too many bookings', () => {
    const one = example();
    const { slot: _slot, ...withoutSlot } = one;
    for (const bad of [
      [{ ...one, grams: 0 }],
      [{ ...one, filament: { index: 1, material: 'PLA', color_hex: '#FFFFFFFF' } }],
      [withoutSlot],
      Array.from({ length: 11 }, () => one),
    ])
      expect(BookingsBodySchema.safeParse({ bookings: bad }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The bookings of a print
// ---------------------------------------------------------------------------------------------------------

let db: Database;
let fake: ReturnType<typeof createFakeApp>;
let outbox: Outbox;
let history: PrintHistory;
let bookings: UsageBookings;
let queue: QueueService;
let spools: SpoolService;
let reading: PrinterReading;
let clock: number;
let unwatch: (() => void) | null = null;

/** Spool 1 of the fake app in AMS 0 slot 0; slot 1 holds a spool without one in the app; the rest are empty. */
const spoolInSlot = (amsId: number, trayId: number) =>
  amsId === 0 && trayId === 0 ? { id: 1, name: 'PLA Basic White' } : null;

/**
 * A start of the bridge as `src/index.ts` makes it: the outbox with the bookings' answers, the bookings, the print
 * records, the events before the records, then the queue. `queueDb`: the database the queue's transactions run on.
 */
function open(
  options: {
    log?: Logger;
    send?: boolean;
    start?: boolean;
    queueDb?: Database;
    enqueue?: (input: OutboxEntryInput) => void;
    /** Default as `src/index.ts`: the bookings held back while sending is off. */
    held?: readonly string[];
  } = {},
): void {
  const log = options.log ?? silentLogger;
  unwatch?.();
  let usage: UsageBookings | null = null;
  outbox = createOutbox({
    db,
    log,
    delivery: fake.delivery,
    onDelivered: (entry, answer) => usage?.answered(entry, answer),
    held: options.held ?? (options.send === false ? ['booking'] : []),
  });
  if (options.start !== false) outbox.start();
  const enqueue = options.enqueue;
  usage = createUsageBookings({
    db,
    log,
    outbox: enqueue ? { enqueue: (input) => (enqueue(input), outbox.enqueue(input)) } : outbox,
    spools,
    send: options.send ?? true,
  });
  bookings = usage;
  history = createPrintHistory({ db, log, spoolInSlot, onRecordEnded: (ended) => usage?.recordEnded(ended) });
  const events = createJobEvents({ db, log, outbox, recordOf: (jobId) => history.byJob(jobId) });
  queue = createQueueService({
    db: options.queueDb ?? db,
    log,
    onJobSaved: (before, after) => {
      events.jobSaved(before, after);
      history.jobSaved(before, after);
    },
    onJobDeleted: events.jobDeleted,
  });
  unwatch = history.watch({ queue, reading: () => reading, foreignPrints: true });
}

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-18T13:00:00Z') });
  db = openDatabase(':memory:');
  migrate(db);
  fake = createFakeApp({ checkChannel: true });
  spools = createSpoolService({
    db,
    app: fake.inventory,
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
  });
  await spools.refresh();
  reading = emptyReading(null);
  clock = 0;
  open();
});

afterEach(async () => {
  unwatch?.();
  await outbox.stop();
  await spools.close();
  vi.useRealTimers();
  db.close();
});

const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const jobReading = (values: Partial<PrinterJob> = {}): PrinterJob => ({
  name: 'bracket',
  plate: 1,
  progress_percent: null,
  layer_current: null,
  layer_total: null,
  remaining_minutes: null,
  started_at: null,
  ...values,
});

function report(gcodeState: string, printRef: string | null = 'ref', values?: Partial<PrinterJob>): void {
  clock += 1000;
  vi.advanceTimersByTime(1000);
  if (values) reading = { ...reading, job: jobReading(values) };
  queue.printerObserved({ at: clock, connected: true, gcodeState, printRef });
}

function clearPlate(): void {
  report('IDLE', null);
  queue.confirmPlate();
}

/** A released job of request 7 with three filaments of the file: 23.4 g from slot 0, 5 g from slot 1, none of the third. */
function readyJob(requestId: number | null = 7) {
  const job = queue.add({
    filename: 'bracket.gcode.3mf',
    filePath: 'files/bracket.gcode.3mf',
    plate: 1,
    requestId,
    metadata: {
      filaments: [
        {
          id: 1,
          type: 'PLA',
          color_hex: '#FFFFFF',
          tray_info_idx: 'GFA00',
          used_grams: 23.4,
          used_meters: 7.8,
        },
        {
          id: 2,
          type: 'PETG',
          color_hex: '#1A1A1AFF',
          tray_info_idx: 'GFG00',
          used_grams: 5,
          used_meters: 1.6,
        },
        { id: 3, type: 'PLA', color_hex: '#FF0000', tray_info_idx: 'GFA00', used_grams: 0, used_meters: 0 },
      ],
    },
  });
  queue.setPreflight(job.id, 'passed', {
    use_ams: true,
    ams_mapping: [0, 1, 2],
    ams_mapping2: [
      { ams_id: 0, slot_id: 0 },
      { ams_id: 0, slot_id: 1 },
      { ams_id: 0, slot_id: 2 },
    ],
  });
  return queue.release(job.id);
}

function start(ref = 'ref'): number {
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error(`nothing started: ${begun.waiting.reason}`);
  queue.startSent(begun.started.id, ref);
  return begun.started.id;
}

const kinds = () => db.all<{ kind: string }>('SELECT kind FROM outbox ORDER BY seq').map((row) => row.kind);
const delivered = () => fake.controls.received().filter((receipt) => receipt.path === BOOKINGS_PATH);
const sent = () => delivered().map((receipt) => (receipt.body as BookingsBody).bookings[0] as Booking);

describe('the bookings of a print', () => {
  it('a completed job of a request: its end event, then one booking per filament used; the answers kept', async () => {
    clearPlate();
    readyJob();
    const id = start();
    report('RUNNING', 'ref', { progress_percent: 50 });
    report('FINISH', 'ref', { progress_percent: 100 });
    await advance();

    expect(kinds()).toEqual(['job_started', 'job_completed', 'booking', 'booking']);
    const finishedAt = history.byJob(id)?.finished_at;
    expect(sent()).toEqual([
      {
        id: expect.stringMatching(UUID),
        job_id: id,
        request_id: 7,
        spool_id: 1,
        grams: 23.4,
        occurred_at: finishedAt,
        cause: 'completed',
        share: 1,
        filament: { index: 1, material: 'PLA', color_hex: '#FFFFFF' },
        slot: { ams_id: 0, tray_id: 0 },
      },
      expect.objectContaining({
        spool_id: null,
        grams: 5,
        filament: { index: 2, material: 'PETG', color_hex: '#1A1A1A' },
      }),
    ]);
    // Each booking's id is its entry's key.
    for (const receipt of delivered())
      expect((receipt.body as BookingsBody).bookings[0]?.id).toBe(receipt.id);
    // The fake app had 800 g on spool 1: 776.6 g left, and the copy follows at once.
    expect(history.byJob(id)?.usage).toEqual({
      cause: 'completed',
      share: 1,
      sent: true,
      computed_at: finishedAt,
      bookings: [
        expect.objectContaining({
          id: sent()[0]?.id,
          spool_id: 1,
          spool_name: 'PLA Basic White',
          grams: 23.4,
          result: 'booked',
          remaining_g: 776.6,
        }),
        expect.objectContaining({
          id: sent()[1]?.id,
          spool_id: null,
          grams: 5,
          result: 'unassigned',
          remaining_g: null,
        }),
      ],
    });
    expect(spools.find(1)?.quantity_g).toBe(776.6);
  });

  it('a job without a request books its spools all the same (request_id null)', async () => {
    clearPlate();
    readyJob(null);
    start();
    report('RUNNING');
    report('FINISH');
    await advance();

    expect(kinds()).toEqual(['booking', 'booking']);
    expect(sent().map((booking) => booking.request_id)).toEqual([null, null]);
  });

  it('cancelled at 40 %: grams × 0.4, the same share as the event’s printed_share', async () => {
    clearPlate();
    readyJob();
    const id = start();
    report('RUNNING', 'ref', { progress_percent: 40 });
    queue.cancel(id);
    report('FAILED', 'ref', { progress_percent: 12 });
    await advance();

    expect(kinds()).toEqual(['job_started', 'job_cancelled', 'booking', 'booking']);
    expect(sent().map((booking) => [booking.cause, booking.share, booking.grams])).toEqual([
      ['cancelled', 0.4, 9.36],
      ['cancelled', 0.4, 2],
    ]);
    const event = db.get<{ payload_json: string }>(
      "SELECT payload_json FROM outbox WHERE kind = 'job_cancelled'",
    );
    expect(JSON.parse(event?.payload_json ?? '{}').events[0].data.printed_share).toBe(0.4);
  });

  it('a job that never printed books nothing; a start that timed out and printed after all is booked by its real end', async () => {
    clearPlate();
    readyJob();
    // Cancelled during its upload: it never reached the printer.
    const begun = queue.beginStart();
    if (!('started' in begun)) throw new Error('nothing started');
    const cancelled = begun.started.id;
    queue.cancel(cancelled);
    readyJob();
    const timedOut = start('late');
    queue.startTimedOut(timedOut);
    expect(history.byJob(timedOut)).toMatchObject({ result: 'failed', usage: null });
    // The printer shows the print after all and finishes it.
    report('RUNNING', 'late', { progress_percent: 60 });
    report('FINISH', 'late', { progress_percent: 100 });
    await advance();

    expect(history.byJob(cancelled)?.usage ?? null).toBeNull();
    expect(history.byJob(timedOut)).toMatchObject({
      result: 'completed',
      usage: { cause: 'completed', share: 1 },
    });
    expect(sent().map((booking) => [booking.job_id, booking.grams])).toEqual([
      [timedOut, 23.4],
      [timedOut, 5],
    ]);
  });

  it('a print from the printer’s screen books nothing: its record has no usage', async () => {
    report('RUNNING', null, { name: 'benchy', progress_percent: 10 });
    report('FINISH', null, { name: 'benchy', progress_percent: 100 });
    await advance();

    expect(history.page(10).records[0]).toMatchObject({
      source: 'printer',
      result: 'completed',
      usage: null,
    });
    expect(kinds()).toEqual([]);
  });
});

describe('exactly once', () => {
  it('a crash before the end is committed leaves neither the end nor its bookings; seen again, it books once', async () => {
    let kill = false;
    const killing: Database = {
      ...db,
      transaction: (work) =>
        db.transaction(() => {
          const result = work();
          if (kill) throw new Error('killed before the commit');
          return result;
        }),
    };
    open({ queueDb: killing });
    clearPlate();
    readyJob();
    const id = start();
    report('RUNNING', 'ref', { progress_percent: 50 });
    kill = true;
    expect(() => report('FINISH')).toThrow('killed before the commit');
    expect(queue.job(id).status).toBe('PRINTING');
    expect(history.byJob(id)).toMatchObject({ finished_at: null, usage: null });
    expect(kinds()).toEqual(['job_started']);

    kill = false;
    report('FINISH');
    report('FINISH');
    await advance();
    expect(kinds()).toEqual(['job_started', 'job_completed', 'booking', 'booking']);
    expect(delivered()).toHaveLength(2);
  });

  it('a crash after the commit, before the delivery: the restart delivers each booking once and books nothing again', async () => {
    await outbox.stop();
    clearPlate();
    readyJob();
    const id = start();
    report('RUNNING');
    report('FINISH');
    const stored = db.all<{ id: string }>("SELECT id FROM outbox WHERE kind = 'booking' ORDER BY seq");
    expect(history.byJob(id)?.usage?.bookings.map((booking) => booking.id)).toEqual(
      stored.map((row) => row.id),
    );

    // The process ends without a clean stop; a new one opens the same database, and the printer still shows FINISH.
    open();
    report('FINISH');
    await advance();

    expect(delivered().map((receipt) => receipt.id)).toEqual(stored.map((row) => row.id));
    expect(delivered().every((receipt) => receipt.receipts === 1)).toBe(true);
    expect(kinds().filter((kind) => kind === 'booking')).toHaveLength(2);
    expect(history.byJob(id)?.usage?.bookings.map((booking) => booking.result)).toEqual([
      'booked',
      'unassigned',
    ]);
  });

  it('a booking that cannot be written lets the end through without usage, and says so for each print', async () => {
    const { log, lines } = capturingLogger();
    open({
      log,
      enqueue: (input) => {
        if (input.kind === 'booking') throw new Error('disk full');
      },
    });
    clearPlate();
    readyJob();
    const first = start('a');
    report('RUNNING', 'a');
    report('FINISH', 'a');
    queue.confirmPlate();
    readyJob();
    const second = start('b');
    report('RUNNING', 'b');
    report('FINISH', 'b');
    await advance();

    expect(history.byJob(first)).toMatchObject({ result: 'completed', usage: null });
    expect(history.byJob(second)).toMatchObject({ result: 'completed', usage: null });
    expect(kinds()).not.toContain('booking');
    // Lost for good: a line for each, with its record, for a deduction by hand.
    const lost = lines.filter(
      (line) => line.msg === 'The usage of a print could not be recorded; it is lost',
    );
    expect(lost.map((line) => line.job)).toEqual([first, second]);
    expect(lost.every((line) => typeof line.record === 'number')).toBe(true);
  });
});

describe('the app’s answers', () => {
  /** A booking delivered by hand to the service, as the outbox would after a 2xx. */
  function printOne(): { id: number; bookingId: string } {
    clearPlate();
    readyJob();
    const id = start();
    report('RUNNING');
    report('FINISH');
    const bookingId = history.byJob(id)?.usage?.bookings[0]?.id;
    if (!bookingId) throw new Error('no booking');
    return { id, bookingId };
  }

  beforeEach(async () => {
    await outbox.stop();
  });

  it('spool_missing stays a note on the record; nothing else changes and nothing goes again', () => {
    const { id, bookingId } = printOne();
    bookings.answered(
      { id: bookingId, path: BOOKINGS_PATH },
      { results: [{ id: bookingId, result: 'spool_missing', duplicate: false }] },
    );
    expect(history.byJob(id)?.usage?.bookings[0]).toMatchObject({
      result: 'spool_missing',
      remaining_g: null,
    });
    expect(spools.find(1)?.quantity_g).toBe(800);
  });

  it('a booked answer sets the copy through the spool service, whose listeners (the slots list) hear of it', () => {
    const { bookingId } = printOne();
    let changes = 0;
    spools.subscribe(() => (changes += 1));
    bookings.answered(
      { id: bookingId, path: BOOKINGS_PATH },
      {
        results: [{ id: bookingId, result: 'booked', duplicate: false, spool: { id: 1, remaining_g: 640 } }],
      },
    );
    expect(spools.find(1)?.quantity_g).toBe(640);
    expect(changes).toBe(1);
    // A repeat's answer leaves the copy, and nobody is told.
    bookings.answered(
      { id: bookingId, path: BOOKINGS_PATH },
      { results: [{ id: bookingId, result: 'booked', duplicate: true, spool: { id: 1, remaining_g: 500 } }] },
    );
    expect(changes).toBe(1);
  });

  it('a repeat’s answer is kept on the record but leaves the copy as it is', () => {
    const { id, bookingId } = printOne();
    bookings.answered(
      { id: bookingId, path: BOOKINGS_PATH },
      {
        results: [
          {
            id: bookingId.toUpperCase(),
            result: 'booked',
            duplicate: true,
            spool: { id: 1, remaining_g: 500 },
          },
        ],
      },
    );
    expect(history.byJob(id)?.usage?.bookings[0]).toMatchObject({ result: 'booked', remaining_g: 500 });
    expect(spools.find(1)?.quantity_g).toBe(800);
  });

  it('an answer without a readable body, of another entry or with a result it does not know changes nothing', () => {
    const { id, bookingId } = printOne();
    const before = history.byJob(id)?.usage;
    bookings.answered({ id: bookingId, path: BOOKINGS_PATH }, null);
    bookings.answered(
      { id: bookingId, path: BOOKINGS_PATH },
      { results: [{ id: 'other', result: 'booked' }] },
    );
    bookings.answered(
      { id: bookingId, path: BOOKINGS_PATH },
      { results: [{ id: bookingId, result: 'rebooked' }] },
    );
    bookings.answered(
      { id: bookingId, path: '/api/bridge/events' },
      { results: [{ id: bookingId, result: 'booked' }] },
    );
    expect(history.byJob(id)?.usage).toEqual(before);
  });
});

describe('the switch (APP_SEND_BOOKINGS)', () => {
  it('off: the usage is kept on the record, nothing is sent; switched on later, the past is never sent', async () => {
    open({ send: false });
    clearPlate();
    readyJob();
    const past = start('a');
    report('RUNNING', 'a');
    report('FINISH', 'a');
    await advance();

    expect(history.byJob(past)?.usage).toMatchObject({
      sent: false,
      bookings: [
        { id: null, spool_id: 1, grams: 23.4, result: null },
        { id: null, spool_id: null, grams: 5, result: null },
      ],
    });
    expect(kinds()).toEqual(['job_started', 'job_completed']);

    // A restart with the switch on: the next print is booked, the one before is not.
    open({ send: true });
    report('FINISH', 'a');
    queue.confirmPlate();
    readyJob();
    const next = start('b');
    report('RUNNING', 'b');
    report('FINISH', 'b');
    await advance();

    expect(sent().map((booking) => booking.job_id)).toEqual([next, next]);
    expect(history.byJob(past)?.usage?.sent).toBe(false);
  });

  it('switched off, the bookings that waited from before are held back – not sent, not dropped – until it is on', async () => {
    // The app is away: the outbox does not deliver, and the two bookings of a print wait.
    open({ send: true, start: false });
    clearPlate();
    readyJob();
    const id = start('a');
    report('RUNNING', 'a');
    report('FINISH', 'a');
    expect(kinds()).toEqual(['job_started', 'job_completed', 'booking', 'booking']);

    // A restart with the switch off: the job events go, the bookings wait.
    await outbox.stop();
    open({ send: false });
    await advance(1000);
    expect(fake.controls.received().map((receipt) => receipt.path)).not.toContain(BOOKINGS_PATH);
    expect(fake.controls.received().filter((receipt) => receipt.path === '/api/bridge/events')).toHaveLength(
      2,
    );
    expect(outbox.status()).toMatchObject({ pending: 2, held: 2, parked: 0, worker: 'idle' });
    await advance(3_600_000);
    expect(delivered()).toHaveLength(0);
    expect(outbox.status()).toMatchObject({ pending: 2, held: 2 });

    // On again: they go, with their keys.
    await outbox.stop();
    open({ send: true });
    await advance(1000);
    expect(sent().map((booking) => booking.job_id)).toEqual([id, id]);
    expect(outbox.status()).toMatchObject({ pending: 0, held: 0 });
  });
});
