// The notices for push messages (AP-40, contract 1, section 4.3): the detectors on made-up sequences and on the
// recordings of the P2S, and the watch – the job of a notice, the order behind the job events, the time to live,
// nothing while the printer is out of sight or after a reconnect that shows what was told already, nothing again after
// a restart, a failed write tried again at the next look, and the way through the outbox to the app.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import { createJobEvents } from '../../src/services/channel/events.ts';
import {
  createNoticeWatch,
  detectHms,
  detectNotices,
  EMPTY_MEMORY,
  HMS_CLEAR_MS,
  isRunoutError,
  isRunoutHms,
  noticeHintsFrom,
  pauseCause,
  type NoticeDraft,
  type NoticeLook,
  type NoticeMemory,
  type NoticeWatch,
} from '../../src/services/channel/notices.ts';
import { createHmsCatalogue } from '../../src/services/hms/catalogue.ts';
import { createOutbox, type OutboxEntryInput } from '../../src/services/outbox/service.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { wirePrinterStoreToQueue } from '../../src/services/queue/wiring.ts';
import {
  EVENTS_PATH,
  EventsBodySchema,
  NoticeSchema,
  type EventsBody,
  type Notice,
} from '../../src/shared/channel.ts';
import type { HmsCode, PrinterJob, PrinterReading, PrinterStateName } from '../../src/shared/printer.ts';
import { capturingLogger } from '../helpers.ts';
import { testHmsFile, TEST_TEXTS } from '../hms/fixtures.ts';
import { readRecording, recordingFile } from '../printer/recordings.ts';

const HOUR = 3_600_000;
const catalogue = createHmsCatalogue(testHmsFile());

// ---------------------------------------------------------------------------------------------------------
// The detectors
// ---------------------------------------------------------------------------------------------------------

const T0 = Date.parse('2026-12-18T14:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function look(values: Partial<NoticeLook> = {}): NoticeLook {
  return {
    at: iso(T0),
    state: 'printing',
    printRef: 'r1',
    name: 'part',
    printError: null,
    hms: [],
    filamentChanging: false,
    pauseAskedAt: null,
    jobCompletedAt: null,
    ...values,
  };
}

/** The looks in order, one second apart unless they name their time; every draft and the memory after. */
function run(looks: Partial<NoticeLook>[], memory: NoticeMemory = EMPTY_MEMORY) {
  let current = memory;
  const drafts: NoticeDraft[] = [];
  looks.forEach((values, i) => {
    const found = detectNotices(current, look({ at: iso(T0 + i * 1000), ...values }));
    current = found.memory;
    drafts.push(...found.drafts);
  });
  return { memory: current, drafts, types: drafts.map((draft) => draft.type) };
}

const state = (s: PrinterStateName, values: Partial<NoticeLook> = {}) => ({ state: s, ...values });
const serious = (code: string): HmsCode => ({ code, severity: 'serious' });

describe('the print detector', () => {
  it('a finished print once, at the moment it is seen, and not again at further looks', () => {
    const { drafts } = run([state('preparing'), state('printing'), state('finished'), state('finished')]);
    expect(drafts).toEqual([{ type: 'print_finished', at: iso(T0 + 2000) }]);
  });

  it('no finish of a print the bridge never saw running: the first look after a start, another print after an outage', () => {
    expect(run([state('finished')]).types).toEqual([]);
    expect(run([state('printing'), state('finished', { printRef: 'r2' })]).types).toEqual([]);
  });

  it('a finish not seen running whose job the queue completed just now is told: every job_completed has its notice', () => {
    expect(run([state('finished', { jobCompletedAt: iso(T0) })]).types).toEqual(['print_finished']);
    // A job completed long ago (a start of the bridge after it), or a finish told already: nothing.
    expect(run([state('finished', { jobCompletedAt: iso(T0 - 10 * 60_000) })]).types).toEqual([]);
    expect(
      run([state('printing'), state('finished'), state('finished', { jobCompletedAt: iso(T0 + 1000) })])
        .types,
    ).toEqual(['print_finished']);
  });

  it('a print from the screen (no task_id) by its name; the same file printed again is a new print', () => {
    const screen = { printRef: null, name: 'benchy' };
    const { types } = run([
      state('printing', screen),
      state('finished', screen),
      state('finished', screen),
      state('preparing', screen),
      state('printing', screen),
      state('finished', screen),
    ]);
    expect(types).toEqual(['print_finished', 'print_finished']);
  });

  it('a pause once per pause: two pauses with a resume between give two, a finish after them one', () => {
    const { types } = run([
      state('printing'),
      state('paused'),
      state('paused'),
      state('printing'),
      state('paused'),
      state('printing'),
      state('finished'),
    ]);
    expect(types).toEqual(['print_paused', 'print_paused', 'print_finished']);
  });

  it('a pause the bridge first sees (after a start or a reconnect, never told) is told; the finish of a paused print too', () => {
    expect(run([state('paused')]).types).toEqual(['print_paused']);
    expect(run([state('paused'), state('finished')]).types).toEqual(['print_paused', 'print_finished']);
  });

  it('a restart in the middle of a pause, a print or after its finish: the memory as stored tells nothing again', () => {
    const stored = (memory: NoticeMemory): NoticeMemory => JSON.parse(JSON.stringify(memory));
    const paused = run([state('printing'), state('paused')]);
    expect(run([state('paused'), state('paused')], stored(paused.memory)).types).toEqual([]);
    const printing = run([state('printing')]);
    expect(run([state('finished')], stored(printing.memory)).types).toEqual(['print_finished']);
    const finished = run([state('printing'), state('finished')]);
    expect(run([state('finished')], stored(finished.memory)).types).toEqual([]);
  });

  it('a failed or stopped print and an idle printer send nothing; an unknown state changes nothing', () => {
    expect(
      run([state('printing'), state('failed'), state('idle', { printRef: null, name: null })]).types,
    ).toEqual([]);
    const before = run([state('paused')]).memory;
    expect(detectNotices(before, look({ state: 'unknown' }))).toEqual({ memory: before, drafts: [] });
  });

  it('the queue’s filament changes during a print are no pause: the printer stays RUNNING', () => {
    expect(
      run([state('printing'), state('printing', { filamentChanging: true }), state('printing')]).types,
    ).toEqual([]);
  });
});

describe('the cause of a pause', () => {
  const at = look().at;
  it.each([
    [
      'a runout of an AMS slot by its print_error',
      { printError: 0x0700_8011 },
      'filament_runout',
      0x0700_8011,
    ],
    ['a runout of the external spool', { printError: 0x07ff_8011 }, 'filament_runout', 0x07ff_8011],
    ['a runout by the printer’s own code', { printError: 0x0300_8004 }, 'filament_runout', 0x0300_8004],
    [
      'another AMS code: a filament change that waits',
      { printError: 0x07ff_8007 },
      'filament_change',
      0x07ff_8007,
    ],
    ['the plate warning', { printError: 83_918_929 }, 'error', 83_918_929],
    ['a runout HMS entry without a code', { hms: [serious('0700-2000-0002-0001')] }, 'filament_runout', null],
    ['a pause the printer confirmed a second before', { pauseAskedAt: iso(T0 - 1000) }, 'user', null],
    [
      'a confirmation in the same second, a bit later',
      { pauseAskedAt: '2026-12-18T14:00:00.400Z' },
      'user',
      null,
    ],
    ['a confirmation a minute before', { pauseAskedAt: iso(T0 - 60_000) }, 'unknown', null],
    ['the AMS in a filament change', { filamentChanging: true }, 'filament_change', null],
    ['a code before a person', { printError: 83_918_929, pauseAskedAt: at }, 'error', 83_918_929],
    ['a person before a filament change', { pauseAskedAt: at, filamentChanging: true }, 'user', null],
    ['nothing to go by', {}, 'unknown', null],
    ['print_error 0 is none', { printError: 0 }, 'unknown', null],
  ] as const)('%s', (_name, values, cause, printError) => {
    expect(pauseCause(look({ state: 'paused', ...values }))).toEqual({ cause, printError });
  });

  it('the runout codes', () => {
    for (const code of [
      0x0700_8011, 0x0703_801a, 0x07ff_801a, 0x1200_8011, 0x1801_8011, 0x2a00_801a, 0x0300_8015,
    ])
      expect(isRunoutError(code)).toBe(true);
    for (const code of [0x0700_8012, 0x07ff_c006, 0x0300_400c, 0x0500_8051, 0x0c00_8011])
      expect(isRunoutError(code)).toBe(false);
    expect(isRunoutHms('0700-2000-0002-0001')).toBe(true);
    expect(isRunoutHms('07FF-2000-0002-0001')).toBe(true);
    expect(isRunoutHms('0700-2300-0002-0001')).toBe(true);
    // Drying on the printer's power, a missing external filament: no runout.
    expect(isRunoutHms('0700-2500-0002-0001')).toBe(false);
    expect(isRunoutHms('07FF-2000-0002-0002')).toBe(false);
  });
});

describe('the HMS detector', () => {
  const hmsRun = (steps: { at: number; hms: HmsCode[] }[], memory: NoticeMemory['hms'] = {}) => {
    let current = memory;
    const codes: string[] = [];
    for (const step of steps) {
      const found = detectHms(current, look({ at: iso(T0 + step.at), hms: step.hms }));
      current = found.hms;
      codes.push(...found.drafts.map((draft) => (draft.type === 'hms_error' ? draft.code : draft.type)));
    }
    return { codes, memory: current };
  };
  const A = serious('07FF-2000-0002-0002');
  const B = { code: '0700-7000-0001-0001', severity: 'fatal' } as const;

  it('an error once per code while it is active; two at once give two', () => {
    expect(
      hmsRun([
        { at: 0, hms: [A] },
        { at: 1000, hms: [A] },
        { at: 2000, hms: [A, B] },
      ]).codes,
    ).toEqual([A.code, B.code]);
  });

  it('an entry of severity common or info (the open door) is no error', () => {
    const door = { code: '0300-9600-0003-0001', severity: 'common' } as const;
    const info = { code: '0300-9600-0004-0001', severity: 'info' } as const;
    const unknown = { code: '0300-9600-0009-0001', severity: null } as const;
    expect(hmsRun([{ at: 0, hms: [door, info, unknown] }]).codes).toEqual([]);
  });

  it('a code that flickers – gone for less than a minute – is the same error', () => {
    const { codes } = hmsRun([
      { at: 0, hms: [A] },
      { at: 1000, hms: [] },
      { at: 5000, hms: [A] },
      { at: 6000, hms: [] },
      { at: 6000 + HMS_CLEAR_MS - 1000, hms: [A] },
    ]);
    expect(codes).toEqual([A.code]);
  });

  it('a code back after a clear of a minute or more is a new error, also when no look came in between', () => {
    expect(
      hmsRun([
        { at: 0, hms: [A] },
        { at: 1000, hms: [] },
        { at: 1000 + HMS_CLEAR_MS, hms: [A] },
      ]).codes,
    ).toEqual([A.code, A.code]);
    expect(
      hmsRun([
        { at: 0, hms: [A] },
        { at: 1000, hms: [] },
        { at: 1000 + HMS_CLEAR_MS + 5000, hms: [] },
        { at: 1000 + HMS_CLEAR_MS + 6000, hms: [A] },
      ]).codes,
    ).toEqual([A.code, A.code]);
  });

  it('remembers an error until it is gone for a minute, then forgets it', () => {
    const { memory } = hmsRun([
      { at: 0, hms: [A] },
      { at: 1000, hms: [] },
    ]);
    expect(memory).toEqual({ [A.code]: { gone_since: iso(T0 + 1000) } });
    expect(hmsRun([{ at: 1000 + HMS_CLEAR_MS, hms: [] }], memory).memory).toEqual({});
  });

  it('a restart while an error is active tells nothing again', () => {
    const { memory } = hmsRun([{ at: 0, hms: [A] }]);
    expect(hmsRun([{ at: 10 * 60_000, hms: [A] }], JSON.parse(JSON.stringify(memory))).codes).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The recordings
// ---------------------------------------------------------------------------------------------------------

let db: Database;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T13:00:00Z') });
  db = openDatabase(':memory:');
  migrate(db);
});

afterEach(() => {
  vi.useRealTimers();
  db.close();
});

/** An outbox that keeps what it is given. */
function capture() {
  const entries: OutboxEntryInput[] = [];
  return {
    entries,
    outbox: {
      enqueue(input: OutboxEntryInput) {
        entries.push(input);
        return input.id ?? 'none';
      },
      lost() {
        // A job event that could not be written; the notices tests count none.
      },
    },
    notices: () => entries.map((entry) => (entry.payload as EventsBody).events[0] as Notice),
  };
}

/**
 * A recording through the store, the wiring and the queue, as the bridge runs it, with the notice watch on it: its
 * reports up to the time of day `until` (all without), and the means to go on by hand.
 */
function openReplay(label: string, options: { hints?: boolean; until?: string } = {}) {
  // Each recording on its own: nothing remembered from another.
  db.run('DELETE FROM notice_memory');
  const sink = capture();
  const store = createPrinterStateStore({ kind: 'printer', startedAt: null });
  const queue = createQueueService({ db, log: silentLogger });
  let mono = 0;
  const wired = wirePrinterStoreToQueue(store, queue, { log: silentLogger, monotonicMs: () => mono });
  const handle: typeof wired = (event) => {
    vi.setSystemTime(new Date(event.at));
    mono = Date.parse(event.at);
    wired(event);
  };
  const hints = options.hints === false ? null : noticeHintsFrom(store);
  const watch = createNoticeWatch({
    db,
    log: silentLogger,
    outbox: sink.outbox,
    queue,
    reading: () => store.current(),
    hms: catalogue,
    hints: hints ?? undefined,
  });
  watch.start();
  const lines = readRecording(recordingFile(label));
  const first = lines[0]?.t ?? '2026-12-18T13:00:00Z';
  handle({ type: 'connected', at: first });
  for (const line of lines) {
    if (!line.topic.endsWith('/report')) continue;
    if (options.until && line.t.slice(11, 19) > options.until) break;
    handle({ type: 'message', at: line.t, payload: line.payload });
  }
  return {
    store,
    queue,
    handle,
    notices: sink.notices,
    close() {
      watch.stop();
      hints?.stop();
    },
  };
}

function replay(label: string, options: { hints?: boolean } = {}) {
  const run = openReplay(label, options);
  run.close();
  return run.notices();
}

const brief = (notice: Notice) => ({
  type: notice.type,
  at: notice.occurred_at,
  data: notice.data,
});

describe('the recordings of the P2S', () => {
  it('print-ams: the print to its end – one print_finished; the finished print at the start of the recording is no news', () => {
    expect(replay('print-ams').map(brief)).toEqual([
      { type: 'print_finished', at: '2026-12-16T22:43:57Z', data: { name: 'FILE-2' } },
    ]);
  });

  it('pause-resume-stop: the pause the bridge confirmed is a person’s; the open door (common) and the stop send nothing', () => {
    expect(replay('pause-resume-stop').map(brief)).toEqual([
      { type: 'print_paused', at: '2026-12-16T23:21:27Z', data: { cause: 'user', print_error: null } },
    ]);
  });

  it('pause-resume-stop without the store’s hints (the simulation): the cause is unknown', () => {
    expect(replay('pause-resume-stop', { hints: false }).map((notice) => notice.data)).toEqual([
      { cause: 'unknown', print_error: null },
    ]);
  });

  it('filament-change and plate-check: loads and unloads at the screen, a start that is stopped – nothing', () => {
    expect(replay('filament-change')).toEqual([]);
    expect(replay('plate-check')).toEqual([]);
  });

  it('print-external: the two HMS errors of the external spool once each, then the print to its end', () => {
    expect(replay('print-external').map(brief)).toEqual([
      {
        type: 'hms_error',
        at: '2026-12-17T00:07:06Z',
        data: {
          code: '07FF-2000-0002-0002',
          message: { en: TEST_TEXTS.externalEmpty.en, de: TEST_TEXTS.externalEmpty.en },
        },
      },
      { type: 'hms_error', at: '2026-12-17T00:09:08Z', data: { code: '07FF-7000-0002-0003', message: null } },
      { type: 'print_finished', at: '2026-12-17T00:29:07Z', data: { name: 'FILE-3' } },
    ]);
  });

  it('a reconnect in the middle of the recorded pause: neither its partial first report nor the full one tells it again', () => {
    const run = openReplay('pause-resume-stop', { until: '23:21:40' });
    expect(run.notices().map((notice) => notice.type)).toEqual(['print_paused']);
    run.handle({ type: 'disconnected', at: '2026-12-16T23:21:41Z' });
    run.handle({ type: 'connected', at: '2026-12-16T23:23:00Z' });
    // A partial report first: the merged report still holds the pause of before the outage.
    run.handle({
      type: 'message',
      at: '2026-12-16T23:23:01Z',
      payload: { print: { command: 'push_status', mc_percent: 33 } },
    });
    run.queue.add({ filename: 'x.gcode.3mf', filePath: 'files/x.3mf', plate: 1 });
    // Then the full one (the answer to pushall): still the same pause.
    const report = { ...run.store.state().report, command: 'push_status', gcode_state: 'PAUSE' };
    run.handle({ type: 'message', at: '2026-12-16T23:23:02Z', payload: { print: report } });
    expect(run.queue.printerView()?.connected).toBe(true);
    expect(run.notices().map((notice) => notice.type)).toEqual(['print_paused']);
    // Resumed and paused again after the reconnect: a new pause.
    run.handle({
      type: 'message',
      at: '2026-12-16T23:24:00Z',
      payload: { print: { ...report, gcode_state: 'RUNNING' } },
    });
    run.handle({
      type: 'message',
      at: '2026-12-16T23:25:00Z',
      payload: { print: { ...report, gcode_state: 'PAUSE' } },
    });
    expect(run.notices().map((notice) => [notice.type, notice.occurred_at])).toEqual([
      ['print_paused', '2026-12-16T23:21:27Z'],
      ['print_paused', '2026-12-16T23:25:00Z'],
    ]);
    run.close();
  });

  it('every notice of the recordings fits the contract', () => {
    const all = ['print-ams', 'pause-resume-stop', 'print-external'].flatMap((label) => replay(label));
    expect(all.length).toBeGreaterThan(0);
    for (const notice of all) expect(NoticeSchema.safeParse(notice).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The watch
// ---------------------------------------------------------------------------------------------------------

describe('the notice watch', () => {
  let queue: QueueService;
  let reading: PrinterReading;
  let watch: NoticeWatch;
  let sink: ReturnType<typeof capture>;
  let clock: number;

  const STATE_OF: Record<string, PrinterStateName> = {
    IDLE: 'idle',
    PREPARE: 'preparing',
    RUNNING: 'printing',
    PAUSE: 'paused',
    FINISH: 'finished',
    FAILED: 'failed',
  };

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

  function open(
    options: {
      log?: Logger;
      outbox?: { enqueue(input: OutboxEntryInput): string; lost(kind: string): void };
    } = {},
  ) {
    const log = options.log ?? silentLogger;
    const outbox = options.outbox ?? sink.outbox;
    const events = createJobEvents({ db, log, outbox, recordOf: () => null });
    queue = createQueueService({ db, log, onJobSaved: events.jobSaved, onJobDeleted: events.jobDeleted });
    watch = createNoticeWatch({ db, log, outbox, queue, reading: () => reading, hms: catalogue });
    watch.start();
  }

  beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-18T14:00:00Z'));
    sink = capture();
    clock = 0;
    reading = {
      ...emptyReading(null),
      connection: { reachable: true, since: '2026-12-18T13:00:00Z', last_report_at: null },
    };
    open();
  });

  afterEach(() => watch.stop());

  /** The printer reports a state, ten seconds after the last report. */
  function report(gcodeState: string, printRef: string | null = 'ref', values: Partial<PrinterReading> = {}) {
    clock += 10_000;
    vi.advanceTimersByTime(10_000);
    reading = {
      ...reading,
      connection: { ...reading.connection, reachable: true },
      state: STATE_OF[gcodeState] ?? 'unknown',
      job: gcodeState === 'IDLE' ? null : (reading.job ?? jobReading()),
      ...values,
    };
    queue.printerObserved({ at: clock, connected: true, gcodeState, printRef });
  }

  function lose() {
    clock += 10_000;
    vi.advanceTimersByTime(10_000);
    reading = { ...reading, connection: { ...reading.connection, reachable: false }, state: 'unknown' };
    queue.printerObserved({ at: clock, connected: false, gcodeState: null, printRef: null });
  }

  /** A released job of `requestId`, started as `ref`; its id. */
  function startJob(requestId: number | null, ref = 'ref'): number {
    report('IDLE', null);
    queue.confirmPlate();
    const job = queue.add({ filename: 'bracket.gcode.3mf', filePath: 'files/b.3mf', plate: 2, requestId });
    queue.setPreflight(job.id, 'passed');
    queue.release(job.id);
    const begun = queue.beginStart();
    if (!('started' in begun)) throw new Error('nothing started');
    queue.startSent(begun.started.id, ref);
    return begun.started.id;
  }

  const kinds = () => sink.entries.map((entry) => entry.kind);

  it('a job of a request: job_started, job_completed, then print_finished naming the job – the app pairs them', () => {
    const id = startJob(7);
    report('RUNNING');
    report('FINISH');
    report('FINISH');
    expect(kinds()).toEqual(['job_started', 'job_completed', 'print_finished']);
    const notice = sink.notices()[2];
    expect(notice).toEqual({
      id: sink.entries[2]?.id,
      type: 'print_finished',
      occurred_at: '2026-12-18T14:00:30Z',
      expires_at: '2026-12-18T20:00:30Z',
      job: { id, request_id: 7, filename: 'bracket.gcode.3mf', plate: 2 },
      data: { name: null },
    });
    expect(sink.entries[2]).toMatchObject({ path: EVENTS_PATH, ttlMs: 6 * HOUR });
    expect(EventsBodySchema.safeParse(sink.entries[2]?.payload).success).toBe(true);
  });

  it('a job without a request: no job event, a print_finished whose job has no request', () => {
    const id = startJob(null);
    report('RUNNING');
    report('FINISH');
    expect(kinds()).toEqual(['print_finished']);
    expect(sink.notices()[0]?.job).toEqual({ id, request_id: null, filename: 'bracket.gcode.3mf', plate: 2 });
  });

  it('a job’s print that ran while the printer was out of sight: job_completed and its print_finished', () => {
    const id = startJob(7);
    lose();
    report('FINISH');
    expect(kinds()).toEqual(['job_completed', 'print_finished']);
    expect(sink.notices()[1]?.job).toMatchObject({ id, request_id: 7 });
    // The printer goes on reporting the finished print: nothing more.
    report('FINISH');
    expect(kinds()).toEqual(['job_completed', 'print_finished']);
  });

  it('a print from the screen: no job, its name', () => {
    report('RUNNING', null, { job: jobReading({ name: 'benchy' }) });
    report('FINISH', null);
    expect(sink.notices().map((n) => [n.type, n.job, n.data])).toEqual([
      ['print_finished', null, { name: 'benchy' }],
    ]);
  });

  it('a pause of a job’s print names the job and lives an hour; an HMS error during it too, one while idle none', () => {
    const id = startJob(7);
    report('RUNNING');
    report('PAUSE', 'ref', { print_error: 0x0700_8011, hms: [serious('0700-2000-0002-0001')] });
    const [, paused, hms] = sink.notices();
    expect(paused).toMatchObject({
      type: 'print_paused',
      occurred_at: '2026-12-18T14:00:30Z',
      expires_at: '2026-12-18T15:00:30Z',
      job: { id, request_id: 7 },
      data: { cause: 'filament_runout', print_error: 0x0700_8011 },
    });
    expect(hms).toMatchObject({
      type: 'hms_error',
      job: { id },
      data: { code: '0700-2000-0002-0001', message: null },
    });
    expect(sink.entries.slice(1).map((entry) => entry.ttlMs)).toEqual([HOUR, HOUR]);
    report('FAILED', 'ref', { print_error: null, hms: [] });
    report('IDLE', null, { hms: [serious('07FF-2000-0002-0002')] });
    expect(sink.notices().at(-1)).toMatchObject({ type: 'hms_error', job: null });
  });

  it('nothing while the printer is out of sight; the reconnect that shows the same pause tells nothing, a new one does', () => {
    report('RUNNING');
    report('PAUSE');
    lose();
    // Out of sight: whatever the reading says, no look.
    reading = { ...reading, state: 'paused', hms: [serious('07FF-2000-0002-0002')] };
    queue.add({ filename: 'x.gcode.3mf', filePath: 'files/x.3mf', plate: 1 });
    expect(kinds()).toEqual(['print_paused']);
    report('PAUSE');
    expect(kinds()).toEqual(['print_paused', 'hms_error']);
    report('RUNNING', 'ref', { hms: [] });
    report('PAUSE');
    expect(kinds()).toEqual(['print_paused', 'hms_error', 'print_paused']);
  });

  it('a restart in the middle of a pause and an error: the new watch on the same database tells nothing again', () => {
    report('RUNNING');
    report('PAUSE', 'ref', { hms: [serious('07FF-2000-0002-0002')] });
    expect(kinds()).toEqual(['print_paused', 'hms_error']);
    watch.stop();
    expect(db.all('SELECT detector FROM notice_memory ORDER BY detector')).toEqual([
      { detector: 'hms' },
      { detector: 'print' },
    ]);
    open();
    report('PAUSE');
    report('PAUSE');
    expect(kinds()).toEqual(['print_paused', 'hms_error']);
  });

  it('a notice that could not be written is undone, logged once, and written at the next look', () => {
    watch.stop();
    const { log, lines } = capturingLogger();
    let failures = 2;
    open({
      log,
      outbox: {
        enqueue(input) {
          if (failures > 0) {
            failures -= 1;
            throw new Error('disk full');
          }
          return sink.outbox.enqueue(input);
        },
        lost: () => undefined,
      },
    });
    report('RUNNING');
    report('PAUSE');
    report('PAUSE');
    expect(kinds()).toEqual([]);
    expect(
      db.get<{ memory_json: string }>("SELECT memory_json FROM notice_memory WHERE detector = 'print'"),
    ).toEqual({ memory_json: JSON.stringify({ key: 'ref:ref', phase: 'active' }) });
    report('PAUSE');
    expect(kinds()).toEqual(['print_paused']);
    report('PAUSE');
    expect(kinds()).toEqual(['print_paused']);
    expect(lines.filter((line) => line.msg === 'A notice for the app could not be written')).toHaveLength(1);
  });

  it('stop: no more looks', () => {
    report('RUNNING');
    watch.stop();
    report('PAUSE');
    expect(kinds()).toEqual([]);
  });
});

describe('the notices through the outbox', () => {
  it('delivered to the app, which takes each by the contract; one not delivered within its hour expires', async () => {
    const fake = createFakeApp({ checkChannel: true });
    const outbox = createOutbox({ db, log: silentLogger, delivery: fake.delivery });
    outbox.start();
    const queue = createQueueService({ db, log: silentLogger });
    let reading: PrinterReading = {
      ...emptyReading(null),
      connection: { reachable: true, since: '2026-12-18T13:00:00Z', last_report_at: null },
      state: 'printing',
      job: {
        name: 'benchy',
        plate: 1,
        progress_percent: 5,
        layer_current: 1,
        layer_total: 9,
        remaining_minutes: 9,
        started_at: null,
      },
    };
    const watch = createNoticeWatch({
      db,
      log: silentLogger,
      outbox,
      queue,
      reading: () => reading,
      hms: catalogue,
    });
    watch.start();
    let clock = 0;
    const report = (gcodeState: string, s: PrinterStateName, values: Partial<PrinterReading> = {}) => {
      clock += 1000;
      reading = { ...reading, state: s, ...values };
      queue.printerObserved({ at: clock, connected: true, gcodeState, printRef: null });
    };
    report('RUNNING', 'printing');
    report('PAUSE', 'paused', { hms: [serious('07FF-2000-0002-0002')] });
    report('RUNNING', 'printing', { hms: [] });
    report('FINISH', 'finished');
    await vi.advanceTimersByTimeAsync(0);
    const received = fake.controls.received().filter((receipt) => receipt.path === EVENTS_PATH);
    expect(received.map((receipt) => (receipt.body as EventsBody).events[0]?.type)).toEqual([
      'print_paused',
      'hms_error',
      'print_finished',
    ]);
    expect(outbox.status()).toMatchObject({ pending: 0, parked: 0, expired: 0 });

    // The app has no channel: the pause waits behind the closed gate and is dropped when its hour is over.
    fake.controls.setHello('no_endpoints');
    report('RUNNING', 'printing');
    report('PAUSE', 'paused');
    await vi.advanceTimersByTimeAsync(0);
    expect(outbox.status()).toMatchObject({ pending: 1, expired: 0 });
    await vi.advanceTimersByTimeAsync(HOUR + 1000);
    expect(outbox.status()).toMatchObject({ pending: 0, expired: 1 });
    watch.stop();
    await outbox.stop();
  });
});

describe('the contract’s notices', () => {
  const fixture = (name: string): unknown =>
    JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'channel', `${name}.json`), 'utf8'));

  it.each(['print_finished', 'print_finished_screen', 'print_paused', 'hms_error'])('%s fits', (name) => {
    expect(EventsBodySchema.safeParse(fixture(name)).success).toBe(true);
  });

  it('refuses a notice without expires_at, a cause it does not know, a code of another shape', () => {
    const paused = fixture('print_paused') as { events: Record<string, unknown>[] };
    const event = paused.events[0] as Record<string, unknown>;
    const { expires_at: _dropped, ...withoutExpiry } = event;
    for (const bad of [
      withoutExpiry,
      { ...event, data: { cause: 'tired', print_error: null } },
      { ...event, data: { cause: 'error', print_error: 0 } },
      { ...event, type: 'hms_error', data: { code: '07ff-2000-0002-0002', message: null } },
    ])
      expect(EventsBodySchema.safeParse({ events: [bad] }).success).toBe(false);
  });
});
