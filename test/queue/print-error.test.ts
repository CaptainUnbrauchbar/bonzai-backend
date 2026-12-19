// The printer's `print_error` that a job keeps (to-do `job-print-error-code`): what it holds after the printer has
// cleared the code, across a restart, and how the job answer serves it. All texts here are made up: Bambu Lab's HMS
// texts are never committed.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import type { HmsCatalogue } from '../../src/services/hms/catalogue.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { JobSchema } from '../../src/shared/queue.ts';
import { as, testApp } from '../helpers.ts';

/** `0x0300801E` and `0x0300400C`, as numbers. */
const CLOG = 50_364_446;
const STOPPED = 50_348_044;
const HMS_A = '0300-9600-0003-0001';
const HMS_B = '0700-2000-0002-0002';

let db: Database;
let queue: QueueService;
let clock: number;

const open = (): QueueService => createQueueService({ db, log: silentLogger });

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  clock = 0;
  queue = open();
});

afterEach(() => {
  db.close();
});

type Extra = { printError?: number | null; hmsCodes?: string[]; printRef?: string | null };

/** The printer reports a state, one second after the last report. */
function report(gcodeState: string, extra: Extra = {}): void {
  clock += 1000;
  queue.printerObserved({
    at: clock,
    connected: true,
    gcodeState,
    printRef: extra.printRef === undefined ? 'ref' : extra.printRef,
    printError: extra.printError ?? null,
    hmsCodes: extra.hmsCodes ?? [],
  });
}

/** A job that prints: released, plate confirmed, started, the printer shows it running. */
function printing(name = 'a'): number {
  const job = queue.add({ filename: `${name}.gcode.3mf`, filePath: `files/${name}.gcode.3mf`, plate: 1 });
  queue.setPreflight(job.id, 'passed');
  queue.release(job.id);
  report('IDLE', { printRef: null });
  queue.confirmPlate();
  const begun = queue.beginStart();
  if (!('started' in begun)) throw new Error('nothing started');
  queue.startSent(job.id, 'ref');
  report('RUNNING');
  expect(queue.job(job.id).status).toBe('PRINTING');
  return job.id;
}

const kept = (id: number) => ({ code: queue.job(id).printError, hms: queue.job(id).printErrorHms });

describe('the print_error a failed job keeps', () => {
  it('keeps the code seen while paused after the printer cleared it, and after a restart of the bridge', () => {
    const id = printing();
    report('PAUSE', { printError: CLOG, hmsCodes: [HMS_A] });
    expect(kept(id)).toEqual({ code: CLOG, hms: [HMS_A] });

    // The printer fails the print and has already cleared both.
    report('FAILED');
    expect(queue.job(id).status).toBe('FAILED');
    expect(queue.job(id).failureReason).toBe('print_failed');
    expect(kept(id)).toEqual({ code: CLOG, hms: [HMS_A] });

    // Later reports (the printer idle) change nothing; a new service on the same database finds it again.
    report('IDLE', { printRef: null });
    queue = open();
    expect(kept(id)).toEqual({ code: CLOG, hms: [HMS_A] });
    expect(queue.jobs().find((job) => job.id === id)?.printError).toBe(CLOG);
  });

  it('takes the code of the failure report itself, and the last code wins', () => {
    const id = printing();
    report('PAUSE', { printError: CLOG });
    report('PAUSE', { printError: CLOG });
    report('FAILED', { printError: STOPPED, hmsCodes: [HMS_B] });
    expect(kept(id)).toEqual({ code: STOPPED, hms: [HMS_B] });
  });

  it('keeps the HMS codes of the same code when a later look shows none, and takes new ones with a new code', () => {
    const id = printing();
    report('PAUSE', { printError: CLOG, hmsCodes: [HMS_A, HMS_B] });
    report('PAUSE', { printError: CLOG });
    expect(kept(id)).toEqual({ code: CLOG, hms: [HMS_A, HMS_B] });
    report('PAUSE', { printError: STOPPED });
    expect(kept(id)).toEqual({ code: STOPPED, hms: [] });
  });

  it('keeps the code of a print that ran on with it, and of a print the printer lost', () => {
    const id = printing();
    report('RUNNING', { printError: CLOG });
    report('IDLE', { printRef: null });
    expect(queue.job(id).failureReason).toBe('printer_lost_print');
    expect(kept(id).code).toBe(CLOG);

    report('IDLE', { printRef: null });
    queue.confirmPlate();
    const second = printing('b');
    report('PAUSE', { printError: CLOG });
    report('IDLE', { printRef: null });
    expect(queue.job(second).status).toBe('FAILED');
    expect(queue.job(second).failureReason).toBe('printer_lost_print');
    expect(kept(second).code).toBe(CLOG);
  });

  it('drops the code when the paused print runs again without one: a later failure does not name it', () => {
    const id = printing();
    report('PAUSE', { printError: CLOG, hmsCodes: [HMS_A] });
    report('RUNNING');
    expect(kept(id)).toEqual({ code: null, hms: [] });
    report('FAILED');
    expect(queue.job(id).status).toBe('FAILED');
    expect(queue.job(id).printError).toBeNull();
  });

  it('keeps nothing for a completed or a cancelled job', () => {
    const done = printing('done');
    report('PAUSE', { printError: CLOG, hmsCodes: [HMS_A] });
    report('RUNNING', { printError: CLOG });
    report('FINISH', { printError: CLOG });
    expect(queue.job(done).status).toBe('COMPLETED');
    expect(kept(done)).toEqual({ code: null, hms: [] });

    report('IDLE', { printRef: null });
    queue.confirmPlate();
    const stopped = printing('stopped');
    report('PAUSE', { printError: CLOG });
    queue.cancel(stopped);
    // The printer reports a stopped print as failed, with its code of the stop.
    report('FAILED', { printError: STOPPED });
    expect(queue.job(stopped).status).toBe('CANCELLED');
    expect(kept(stopped)).toEqual({ code: null, hms: [] });
  });

  it('does not take a code that may belong to another print: the one shown while the job is starting', () => {
    const job = queue.add({ filename: 'x.gcode.3mf', filePath: 'files/x.gcode.3mf', plate: 1 });
    queue.setPreflight(job.id, 'passed');
    queue.release(job.id);
    report('IDLE', { printRef: null });
    queue.confirmPlate();
    queue.beginStart();
    queue.startSent(job.id, 'ref');
    // The printer still shows how the previous print ended, with its code.
    report('FAILED', { printError: STOPPED, printRef: 'earlier' });
    expect(queue.job(job.id).status).toBe('STARTING');
    expect(kept(job.id).code).toBeNull();
    // A print of another name while the job runs: lost, and the foreign code is not the job's.
    report('RUNNING');
    report('PAUSE', { printError: CLOG, printRef: 'foreign' });
    expect(queue.job(job.id).status).toBe('FAILED');
    expect(queue.job(job.id).failureReason).toBe('printer_lost_print');
    expect(kept(job.id).code).toBeNull();
  });

  it('keeps nothing for a job that failed without the printer reporting a code', () => {
    const id = printing();
    report('FAILED');
    expect(queue.job(id).status).toBe('FAILED');
    expect(kept(id)).toEqual({ code: null, hms: [] });
  });
});

/** A catalogue of made-up texts, for the answer in two languages. */
const catalogue: HmsCatalogue = {
  hms: (code, language) =>
    code === HMS_A ? (language === 'de' ? 'Erfundener HMS-Text' : 'Made-up HMS text') : null,
  printError: (code, language) =>
    code === CLOG ? (language === 'de' ? 'Erfundener Fehlertext' : 'Made-up error text') : null,
  source: null,
  size: { hms: 1, print_error: 1 },
};

describe('the job answer', () => {
  const get = async (
    app: ReturnType<typeof testApp>,
    id: number,
    language?: string,
  ): Promise<ReturnType<typeof JobSchema.parse>> => {
    const response = await app.request(`/api/jobs/${id}`, {
      headers: as('panel', language ? { 'Accept-Language': language } : {}),
    });
    expect(response.status).toBe(200);
    return JobSchema.parse(await response.json());
  };

  it('serves the code of a failed job with its text in English and in German', async () => {
    const app = testApp({}, silentLogger, undefined, { queue, hms: catalogue });
    const id = printing();
    report('PAUSE', { printError: CLOG, hmsCodes: [HMS_A, HMS_B] });

    // While the print is paused the card has the printer's own code: the job serves none yet.
    expect((await get(app, id)).print_error).toBeNull();

    report('FAILED');
    const english = await get(app, id, 'en');
    expect(english.failure_reason).toBe('print_failed');
    expect(english.print_error).toEqual({
      code: CLOG,
      hex: '0300801E',
      message: 'Made-up error text',
      hms: [
        { code: HMS_A, message: 'Made-up HMS text' },
        { code: HMS_B, message: null },
      ],
    });
    const german = await get(app, id, 'de-DE,de;q=0.9');
    expect(german.print_error?.message).toBe('Erfundener Fehlertext');
    expect(german.print_error?.hms[0]?.message).toBe('Erfundener HMS-Text');
  });

  it('has the code without a text when the bridge has no catalogue, and none for other jobs', async () => {
    const app = testApp({}, silentLogger, undefined, { queue });
    const failed = printing('failed');
    report('PAUSE', { printError: CLOG });
    report('FAILED');
    expect((await get(app, failed)).print_error).toEqual({
      code: CLOG,
      hex: '0300801E',
      message: null,
      hms: [],
    });

    report('IDLE', { printRef: null });
    queue.confirmPlate();
    const done = printing('done');
    report('FINISH');
    const queued = queue.add({ filename: 'q.gcode.3mf', filePath: 'files/q.gcode.3mf', plate: 1 });
    expect((await get(app, done)).print_error).toBeNull();
    expect((await get(app, queued.id)).print_error).toBeNull();
  });
});
