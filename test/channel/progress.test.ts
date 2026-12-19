// The progress of a request's running job for the app (AP-47, contract 1, section 6): the pace â€“ at once on a change
// of state, at most every 30 s while values change, unchanged values once every 90 s while the printer reports â€“ the
// end state once, nothing without a request or before the gate is open, no further snapshot after a 404, a pause
// after a 401, a failed snapshot dropped and never repeated, and the stop.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import { isoNow } from '../../src/lib/time.ts';
import { createProgressReporter, type ProgressReporter } from '../../src/services/channel/progress.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { ProgressBodySchema, type ProgressBody } from '../../src/shared/channel.ts';
import type { PrinterJob, PrinterReading, PrinterStateName } from '../../src/shared/printer.ts';
import { capturingLogger } from '../helpers.ts';

let db: Database;
let fake: ReturnType<typeof createFakeApp>;
let queue: QueueService;
let reporter: ProgressReporter;
let reading: PrinterReading;
let clock: number;
let gateOpen: boolean;
let gateAsks: number;
/** The limits of the connection, as the outbox has them from the app's hello. */
let gateLimits: { progressIntervalSeconds: number; progressStaleSeconds: number };
const gateListeners = new Set<() => void>();

/** The outbox's gate opens: the reporter hears of it, as from `outbox.onGateOpened`. */
async function openGate(): Promise<void> {
  gateOpen = true;
  for (const listener of [...gateListeners]) listener();
  await advance();
}

function open(log: Logger = silentLogger): void {
  queue = createQueueService({ db, log });
  reporter = createProgressReporter({
    queue,
    reading: () => reading,
    delivery: fake.delivery,
    gate: {
      open: () => gateOpen,
      ask: () => {
        gateAsks += 1;
      },
      onOpen: (listener) => {
        gateListeners.add(listener);
        return () => void gateListeners.delete(listener);
      },
      limits: () => gateLimits,
    },
    log,
  });
  reporter.start();
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T14:00:00Z') });
  db = openDatabase(':memory:');
  migrate(db);
  fake = createFakeApp({ checkChannel: true });
  reading = emptyReading(null);
  clock = 0;
  gateOpen = true;
  gateAsks = 0;
  gateLimits = { progressIntervalSeconds: 30, progressStaleSeconds: 120 };
  gateListeners.clear();
  open();
});

afterEach(async () => {
  await reporter.stop();
  vi.useRealTimers();
  db.close();
});

const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const STATE_OF: Record<string, PrinterStateName> = {
  IDLE: 'idle',
  PREPARE: 'preparing',
  RUNNING: 'printing',
  PAUSE: 'paused',
  FINISH: 'finished',
  FAILED: 'failed',
};

/** The printer reports now: its state and the values of the print it shows. */
async function report(gcodeState: string, values: Partial<PrinterJob> = {}, printRef: string | null = 'ref') {
  clock += 1000;
  reading = {
    ...reading,
    connection: { reachable: true, since: '2026-12-18T13:00:00Z', last_report_at: isoNow() },
    state: STATE_OF[gcodeState] ?? 'unknown',
    job: {
      name: 'bracket',
      plate: 1,
      progress_percent: null,
      layer_current: null,
      layer_total: null,
      remaining_minutes: null,
      started_at: null,
      ...reading.job,
      ...values,
    },
  };
  queue.printerObserved({ at: clock, connected: true, gcodeState, printRef });
  await advance();
}

/** Reports `RUNNING` once a second for `seconds` seconds, progress and layer counting up from `from`. */
async function printFor(seconds: number, from: number): Promise<void> {
  for (let i = 0; i < seconds; i += 1) {
    vi.advanceTimersByTime(1000);
    await report('RUNNING', {
      progress_percent: Math.min(100, from + i),
      layer_current: from + i,
      remaining_minutes: Math.max(0, 100 - from - i),
    });
  }
}

async function readyAndStart(requestId: number | null = 7): Promise<number> {
  await report('IDLE', {}, null);
  queue.confirmPlate();
  const job = queue.add({
    filename: 'bracket.gcode.3mf',
    filePath: 'files/bracket.gcode.3mf',
    plate: 1,
    requestId,
  });
  queue.setPreflight(job.id, 'passed');
  queue.release(job.id);
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error('nothing started');
  queue.startSent(begun.started.id, 'ref');
  await advance();
  return begun.started.id;
}

const snapshots = () =>
  fake.controls.progress().map((entry) => ({ ...entry.body, request: entry.requestId }));
const states = () => snapshots().map((snapshot) => snapshot.state);

describe('the pace', () => {
  it('goes at once on a change of state, then at most every 30 s while values change', async () => {
    const id = await readyAndStart();
    // Uploading, then the start sent: preparing, sent once.
    expect(snapshots()).toEqual([
      {
        request: 7,
        job_id: id,
        state: 'preparing',
        percent: null,
        layer: null,
        total_layers: null,
        remaining_minutes: null,
        expected_end_at: null,
        captured_at: '2026-12-18T14:00:00Z',
      },
    ]);

    await report('RUNNING', {
      progress_percent: 0,
      remaining_minutes: 100,
      layer_current: 1,
      layer_total: 300,
    });
    expect(states()).toEqual(['preparing', 'printing']);

    await printFor(65, 1);
    // At 30 s and 60 s after the last one.
    expect(states()).toEqual(['preparing', 'printing', 'printing', 'printing']);
    const [, first, second, third] = snapshots();
    expect(Date.parse(second?.captured_at ?? '') - Date.parse(first?.captured_at ?? '')).toBe(30_000);
    expect(Date.parse(third?.captured_at ?? '') - Date.parse(second?.captured_at ?? '')).toBe(30_000);
    expect(second).toMatchObject({ percent: 30, remaining_minutes: 70, layer: 30, total_layers: 300 });
    expect(second?.expected_end_at).toBe(
      isoNow(new Date(Date.parse(second?.captured_at ?? '') + 70 * 60_000)),
    );
  });

  it("follows the interval and the stale time of the app's hello, and the contract's again when they change back", async () => {
    gateLimits = { progressIntervalSeconds: 10, progressStaleSeconds: 60 };
    await readyAndStart();
    await report('RUNNING', {
      progress_percent: 0,
      remaining_minutes: 100,
      layer_current: 1,
      layer_total: 300,
    });
    await printFor(25, 1);
    // One at once on the change of state, then every 10 s while values change: 10 s and 20 s after the last.
    expect(states()).toEqual(['preparing', 'printing', 'printing', 'printing']);
    const [, first, second] = snapshots();
    expect(Date.parse(second?.captured_at ?? '') - Date.parse(first?.captured_at ?? '')).toBe(10_000);

    // A connection that was lost falls back to the contract's 30 s until a new hello says otherwise.
    gateLimits = { progressIntervalSeconds: 30, progressStaleSeconds: 120 };
    const before = snapshots().length;
    await printFor(20, 30);
    expect(snapshots().length).toBe(before);
  });

  it("sends unchanged values 30 s ahead of the app's stale time, and never faster than its interval", async () => {
    gateLimits = { progressIntervalSeconds: 20, progressStaleSeconds: 60 };
    await readyAndStart();
    await report('PAUSE');
    expect(states()).toEqual(['preparing', 'paused']);
    for (let i = 0; i < 35; i += 1) {
      vi.advanceTimersByTime(1000);
      await report('PAUSE');
    }
    // Stale after 60 s: unchanged values go after 30 s, not after the contract's 90 s.
    expect(states()).toEqual(['preparing', 'paused', 'paused']);

    gateLimits = { progressIntervalSeconds: 60, progressStaleSeconds: 60 };
    const before = snapshots().length;
    for (let i = 0; i < 40; i += 1) {
      vi.advanceTimersByTime(1000);
      await report('PAUSE');
    }
    // The interval is the floor: no unchanged snapshot 45 s after the last, though 30 s would do for the stale time.
    expect(snapshots().length).toBe(before);
  });

  it('sends a pause at once, and unchanged values only every 90 s while the printer reports', async () => {
    await readyAndStart();
    await report('RUNNING', { progress_percent: 40, remaining_minutes: 60 });
    vi.advanceTimersByTime(5000);
    await report('PAUSE');
    expect(states()).toEqual(['preparing', 'printing', 'paused']);

    for (let i = 0; i < 100; i += 1) {
      vi.advanceTimersByTime(1000);
      await report('PAUSE');
    }
    // One more after 90 s with the same values, so that the app does not call a paused print stale.
    expect(states()).toEqual(['preparing', 'printing', 'paused', 'paused']);
  });

  it('sends nothing on unchanged or changed values without a fresh report, only a change of state', async () => {
    await readyAndStart();
    await report('RUNNING', { progress_percent: 40 });
    // The printer is silent for two minutes; other changes of the queue look again meanwhile.
    reading = { ...reading, job: { ...reading.job!, progress_percent: 41 } };
    vi.advanceTimersByTime(120_000);
    queue.add({ filename: 'other.gcode.3mf', filePath: 'files/other.gcode.3mf', plate: 1 });
    await advance();

    expect(states()).toEqual(['preparing', 'printing']);
  });

  it('sends the end state once, at once: finished with 100 %, the last layer and no time left', async () => {
    const id = await readyAndStart();
    await report('RUNNING', {
      progress_percent: 98,
      layer_current: 299,
      layer_total: 300,
      remaining_minutes: 1,
    });
    vi.advanceTimersByTime(2000);
    await report('FINISH');
    vi.advanceTimersByTime(60_000);
    await report('FINISH');

    expect(snapshots().at(-1)).toMatchObject({
      job_id: id,
      state: 'finished',
      percent: 100,
      layer: 300,
      total_layers: 300,
      remaining_minutes: 0,
    });
    expect(states()).toEqual(['preparing', 'printing', 'finished']);
  });

  it('sends a cancelled jobâ€™s end with its last values and no time left', async () => {
    const id = await readyAndStart();
    await report('RUNNING', { progress_percent: 12, remaining_minutes: 80 });
    queue.cancel(id);
    await report('FAILED');

    expect(snapshots().at(-1)).toMatchObject({ state: 'cancelled', percent: 12, remaining_minutes: null });
    expect(snapshots().at(-1)?.expected_end_at).toBeNull();
  });
});

describe('what is never sent', () => {
  it('nothing for a job without a request', async () => {
    await readyAndStart(null);
    await report('RUNNING', { progress_percent: 5 });
    await printFor(40, 6);

    expect(snapshots()).toEqual([]);
  });

  it('the first snapshot after a start waits for the gate and goes the moment it opens, fresh', async () => {
    gateOpen = false;
    const id = await readyAndStart();
    await report('RUNNING', { progress_percent: 1 });
    await report('RUNNING', { progress_percent: 2 });
    expect(snapshots()).toEqual([]);
    // Asked once for the gate, not at every look.
    expect(gateAsks).toBe(1);

    vi.advanceTimersByTime(5000);
    await openGate();
    expect(snapshots()).toEqual([expect.objectContaining({ job_id: id, state: 'printing', percent: 2 })]);
    expect(snapshots()[0]?.captured_at).toBe(isoNow());
  });

  it('an end state that could not go waits for the gate as well', async () => {
    const id = await readyAndStart();
    await report('RUNNING', { progress_percent: 40 });
    gateOpen = false;
    await report('FINISH');
    expect(states()).toEqual(['preparing', 'printing']);

    await openGate();
    expect(snapshots().at(-1)).toMatchObject({ job_id: id, state: 'finished', percent: 100 });
  });

  it('after a 404 the job waits until the gate opens again (an app that lost the channel), then sends', async () => {
    const { log, lines } = capturingLogger();
    open(log);
    fake.controls.queueProgressOutcomes('not_found');
    const first = await readyAndStart();
    await report('RUNNING', { progress_percent: 1 });
    await printFor(70, 2);
    expect(snapshots()).toEqual([expect.objectContaining({ job_id: first, state: 'preparing' })]);
    expect(lines.map((line) => line.msg)).toContain(
      'The app has no 3D request for this job; it sends no further progress until the gate opens again',
    );

    // The outbox met the app without the channel too, and its gate opens again once the channel is back.
    gateOpen = false;
    await openGate();
    expect(snapshots().at(-1)).toMatchObject({ job_id: first, state: 'printing' });
  });

  it('after ended â€“ the app has not taken the job_started yet â€“ the job tries again after a minute', async () => {
    fake.controls.queueProgressOutcomes('stored');
    const id = await readyAndStart();
    const ended = fake.controls.progress().length;
    // The fake answers `older` for an older capture; here the app answers `ended` once.
    vi.spyOn(fake.delivery, 'putProgress').mockResolvedValueOnce({ stored: false, reason: 'ended' });
    await report('RUNNING', { progress_percent: 1 });
    await printFor(50, 2);
    expect(fake.controls.progress()).toHaveLength(ended);

    await printFor(15, 52);
    expect(snapshots().at(-1)).toMatchObject({ job_id: id, state: 'printing' });
  });

  it('none for 15 minutes after a 401, then again', async () => {
    fake.controls.queueProgressOutcomes('unauthorized');
    await readyAndStart();
    await report('RUNNING', { progress_percent: 1 });
    await printFor(14 * 60, 2);
    expect(states()).toEqual(['preparing']);

    await printFor(90, 2 + 14 * 60);
    const [, ...after] = snapshots();
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((snapshot) => snapshot.captured_at >= '2026-12-18T14:15:00Z')).toBe(true);
  });

  it('a snapshot that failed is dropped and never sent again; the next goes at its time', async () => {
    fake.controls.queueProgressOutcomes('stored', 'server_error');
    await readyAndStart();
    await report('RUNNING', { progress_percent: 1 });
    expect(fake.controls.progress().map((entry) => entry.answer)).toEqual([{ stored: true }, 'server_error']);

    await printFor(29, 2);
    expect(fake.controls.progress()).toHaveLength(2);
    await printFor(2, 31);
    expect(fake.controls.progress()).toHaveLength(3);
  });

  it('nothing after the stop', async () => {
    await readyAndStart();
    await reporter.stop();
    await report('RUNNING', { progress_percent: 1 });
    await printFor(60, 2);

    expect(states()).toEqual(['preparing']);
  });
});

describe('the body', () => {
  it('fits contract 1 and names nothing of the printer; the contractâ€™s example fits too', async () => {
    await readyAndStart();
    await report('RUNNING', {
      progress_percent: 42,
      layer_current: 120,
      layer_total: 300,
      remaining_minutes: 95,
    });
    for (const snapshot of fake.controls.progress()) {
      expect(ProgressBodySchema.safeParse(snapshot.body).success).toBe(true);
      expect(Object.keys(snapshot.body).sort()).toEqual(
        [
          'captured_at',
          'expected_end_at',
          'job_id',
          'layer',
          'percent',
          'remaining_minutes',
          'state',
          'total_layers',
        ].sort(),
      );
    }
    const example = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'fixtures', 'channel', 'progress.json'), 'utf8'),
    ) as ProgressBody;
    expect(ProgressBodySchema.safeParse(example).success).toBe(true);
    expect(fake.controls.progress().at(-1)?.body).toEqual({
      ...example,
      job_id: 1,
      captured_at: '2026-12-18T14:00:00Z',
      expected_end_at: '2026-12-18T15:35:00Z',
    });
  });
});
