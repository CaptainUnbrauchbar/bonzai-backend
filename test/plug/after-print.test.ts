// Power off after the print (AP-44, the owner's decision of 2026-12-19): the real plug service on a fake transport and
// a queue the test drives by hand.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AFTER_PRINT_MAX_WAIT_MS,
  createOffAfterPrint,
  type OffAfterPrint,
} from '../../src/services/plug/after-print.ts';
import type { JobStatus } from '../../src/services/queue/machine.ts';
import type { QueueService } from '../../src/services/queue/service.ts';
import type { JobRecord } from '../../src/services/queue/store.ts';
import type { PrinterReading } from '../../src/shared/printer.ts';
import { capturingLogger } from '../helpers.ts';
import { plugService, reading } from './fixtures.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-19T14:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

const ACTIVE: readonly JobStatus[] = ['UPLOADING', 'STARTING', 'PRINTING', 'PAUSED'];
const ENDED: readonly JobStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

type FakeJob = { id: number; status: JobStatus; onHold: boolean; powerOffAfter: boolean };

/** A queue of a few jobs the test moves by hand; every change notifies, as the queue service does. */
function fakeQueue(jobs: FakeJob[]) {
  const listeners = new Set<() => void>();
  const record = (job: FakeJob) => ({ ...job }) as unknown as JobRecord;
  const find = (id: number) => jobs.find((job) => job.id === id);
  const queue: Pick<QueueService, 'activeJob' | 'job' | 'jobs' | 'subscribe'> = {
    activeJob: () => {
      const job = jobs.find((candidate) => ACTIVE.includes(candidate.status));
      return job ? record(job) : null;
    },
    job: (id) => {
      const job = find(id);
      if (!job) throw new Error('not found');
      return record(job);
    },
    jobs: () => jobs.filter((job) => !ENDED.includes(job.status)).map(record),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    queue,
    change(id: number, values: Partial<FakeJob>) {
      Object.assign(find(id) as FakeJob, values);
      for (const listener of [...listeners]) listener();
    },
    add(job: FakeJob) {
      jobs.push(job);
      for (const listener of [...listeners]) listener();
    },
  };
}

function setup(
  options: {
    jobs?: FakeJob[];
    nozzle?: () => number | null;
    printer?: () => PrinterReading;
  } = {},
) {
  const log = capturingLogger();
  const queued = fakeQueue(
    options.jobs ?? [{ id: 7, status: 'PRINTING', onHold: false, powerOffAfter: true }],
  );
  let nozzle = options.nozzle ?? (() => 220);
  const printer =
    options.printer ??
    (() => reading({ state: queued.queue.activeJob() ? 'printing' : 'finished', nozzle: nozzle() }));
  const plug = plugService({ queue: queued.queue, printer, log: log.log });
  plug.transport.ready();
  const offAfter: OffAfterPrint = createOffAfterPrint({
    queue: queued.queue,
    plug: plug.service,
    reading: printer,
    log: log.log,
    now: () => Date.now(),
    monotonicMs: () => Date.now(),
  });
  offAfter.start();
  return {
    ...queued,
    ...plug,
    log,
    offAfter,
    setNozzle(next: () => number | null) {
      nozzle = next;
    },
    messages: () => log.lines.map((line) => line.msg),
  };
}

describe('power off after the print', () => {
  it('switches off once a COMPLETED job’s printer has cooled below 50 °C, through a normal off, logged with the job', async () => {
    let nozzle = 220;
    const t = setup({ nozzle: () => nozzle });
    t.change(7, { status: 'COMPLETED' });
    expect(t.offAfter.waiting()).toEqual({ jobId: 7 });
    nozzle = 120;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.transport.published).toEqual([]);

    nozzle = 49;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.transport.published).toEqual(['OFF']);
    expect(t.offAfter.waiting()).toBeNull();
    expect(t.log.lines.find((line) => line.msg === 'The plug is switched off after the print')).toMatchObject(
      {
        level: 'info',
        job: 7,
        nozzle_c: 49,
      },
    );
    expect(t.log.lines.find((line) => line.msg === 'The plug was switched')).toMatchObject({
      state: 'off',
      by: 'after_print',
    });
  });

  it('switches off at once when the nozzle is cool already at the end', async () => {
    const t = setup({ nozzle: () => 40 });
    t.change(7, { status: 'COMPLETED' });
    await vi.advanceTimersByTimeAsync(10);
    expect(t.transport.published).toEqual(['OFF']);
  });

  it('switches off after 15 minutes at the latest, also when the nozzle has not cooled or is not reported', async () => {
    const t = setup({ nozzle: () => null });
    t.change(7, { status: 'COMPLETED' });
    await vi.advanceTimersByTimeAsync(AFTER_PRINT_MAX_WAIT_MS - 10_000);
    expect(t.transport.published).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.transport.published).toEqual(['OFF']);
    expect(t.log.lines.find((line) => line.msg === 'The plug is switched off after the print')).toMatchObject(
      {
        job: 7,
        reason: 'max_wait',
      },
    );
  });

  it.each(['FAILED', 'CANCELLED'] as const)(
    'never switches off after a job that ended %s',
    async (status) => {
      const t = setup({ nozzle: () => 30 });
      t.change(7, { status });
      await vi.advanceTimersByTimeAsync(AFTER_PRINT_MAX_WAIT_MS + 60_000);
      expect(t.transport.published).toEqual([]);
      expect(t.offAfter.waiting()).toBeNull();
      expect(t.messages()).toContain('Power off after the print skipped: the job did not complete');
    },
  );

  it('does nothing for a job without the switch', async () => {
    const t = setup({
      jobs: [{ id: 7, status: 'PRINTING', onHold: false, powerOffAfter: false }],
      nozzle: () => 30,
    });
    t.change(7, { status: 'COMPLETED' });
    await vi.advanceTimersByTimeAsync(AFTER_PRINT_MAX_WAIT_MS + 60_000);
    expect(t.transport.published).toEqual([]);
  });

  it('skips when the queue continues: a released job waiting, or another job active', async () => {
    const waiting = setup({
      jobs: [
        { id: 7, status: 'PRINTING', onHold: false, powerOffAfter: true },
        { id: 8, status: 'QUEUED', onHold: false, powerOffAfter: false },
      ],
      nozzle: () => 30,
    });
    waiting.change(7, { status: 'COMPLETED' });
    await vi.advanceTimersByTimeAsync(AFTER_PRINT_MAX_WAIT_MS + 60_000);
    expect(waiting.transport.published).toEqual([]);
    expect(waiting.messages()).toContain('Power off after the print skipped: the queue continues');

    // A job on hold does not count: it waits for a person, not for the printer.
    const onHold = setup({
      jobs: [
        { id: 7, status: 'PRINTING', onHold: false, powerOffAfter: true },
        { id: 8, status: 'QUEUED', onHold: true, powerOffAfter: false },
      ],
      nozzle: () => 30,
    });
    onHold.change(7, { status: 'COMPLETED' });
    await vi.advanceTimersByTimeAsync(10);
    expect(onHold.transport.published).toEqual(['OFF']);

    let nozzle = 200;
    const next = setup({ nozzle: () => nozzle });
    next.change(7, { status: 'COMPLETED' });
    next.add({ id: 9, status: 'UPLOADING', onHold: false, powerOffAfter: false });
    nozzle = 30;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(next.transport.published).toEqual([]);
    expect(next.messages()).toContain('Power off after the print skipped: the queue continues');
  });

  it('drops the wait when the switch is turned off meanwhile', async () => {
    let nozzle = 200;
    const t = setup({ nozzle: () => nozzle });
    t.change(7, { status: 'COMPLETED' });
    await vi.advanceTimersByTimeAsync(60_000);
    t.change(7, { powerOffAfter: false });
    nozzle = 30;
    await vi.advanceTimersByTimeAsync(AFTER_PRINT_MAX_WAIT_MS);
    expect(t.transport.published).toEqual([]);
    expect(t.messages()).toContain('Power off after the print dropped: switched off for the job');
  });

  it('never as the emergency stop: a printer printing again by then (from its screen) is left on', async () => {
    let state: 'idle' | 'printing' = 'idle';
    let nozzle = 200;
    const printer = () => reading({ state, nozzle });
    const t = setup({ printer });
    t.change(7, { status: 'COMPLETED' });
    state = 'printing';
    nozzle = 30;
    await vi.advanceTimersByTimeAsync(AFTER_PRINT_MAX_WAIT_MS);
    expect(t.transport.published).toEqual([]);
    expect(t.messages()).toContain('Power off after the print skipped: the printer may be printing again');
    // The service refuses such an off by itself too.
    await expect(t.service.switchTo('off', 'after_print')).rejects.toMatchObject({ status: 409 });
  });

  it('never during a firmware update: the wait is dropped, logged, and nothing is switched', async () => {
    const t = setup({ printer: () => reading({ state: 'finished', nozzle: 30, updating: true }) });
    t.change(7, { status: 'COMPLETED' });
    await vi.advanceTimersByTimeAsync(AFTER_PRINT_MAX_WAIT_MS);
    expect(t.transport.published).toEqual([]);
    expect(t.messages()).toContain('Power off after the print skipped: the off is refused');
    expect(t.offAfter.waiting()).toBeNull();
    await expect(t.service.switchTo('off', 'after_print')).rejects.toMatchObject({ status: 409 });
  });

  it('skips when the plug cannot be switched', async () => {
    const t = setup({ nozzle: () => 30 });
    t.transport.message('sem6000/printer/availability', 'offline');
    t.change(7, { status: 'COMPLETED' });
    await vi.advanceTimersByTimeAsync(10);
    expect(t.transport.published).toEqual([]);
    expect(t.messages()).toContain('Power off after the print skipped: the plug cannot be switched');
  });

  it('drops a wait under way when the bridge stops, logged', async () => {
    const t = setup({ nozzle: () => 200 });
    t.change(7, { status: 'COMPLETED' });
    t.offAfter.close();
    expect(t.offAfter.waiting()).toBeNull();
    expect(
      t.log.lines.find((line) => line.msg === 'Power off after the print dropped: the bridge stops'),
    ).toMatchObject({ job: 7 });
    await vi.advanceTimersByTimeAsync(AFTER_PRINT_MAX_WAIT_MS + 60_000);
    expect(t.transport.published).toEqual([]);
  });

  it('a job that goes back to the queue after a failed start is no end', async () => {
    const t = setup({
      jobs: [{ id: 7, status: 'STARTING', onHold: false, powerOffAfter: true }],
      nozzle: () => 30,
    });
    t.change(7, { status: 'QUEUED', onHold: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.transport.published).toEqual([]);
    expect(t.offAfter.waiting()).toBeNull();
  });
});
