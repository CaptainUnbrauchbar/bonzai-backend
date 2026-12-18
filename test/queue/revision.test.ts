// The queue's revision for the live feed (to-do `live-queue-message`): a new one for every kind of change of what
// `GET /api/queue` answers, none for a change that was refused and rolled back or a look at the printer that changed
// nothing, the queue read only after it told of a change, a forced one for a removed file, and new names after a
// restart. Then the `queue` messages on the live WebSocket: for the admin and the panel, never the slicer's key.

import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createWebSocketServer } from '../../src/lib/websocket.ts';
import { createPrinterLive, type PrinterLive } from '../../src/services/printer/live.ts';
import { createQueueRevision, type QueueRevision } from '../../src/services/queue/revision.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import {
  LiveTicketSchema,
  PrinterLiveMessageSchema,
  type PrinterLiveMessage,
} from '../../src/shared/live.ts';
import type { Role } from '../../src/shared/roles.ts';
import { APP_ORIGIN, as, testApp, testPrinter } from '../helpers.ts';

let db: Database;
let queue: QueueService;
let revision: QueueRevision;
let clock: number;

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  queue = createQueueService({ db, log: silentLogger });
  revision = createQueueRevision({ db, queue, startedAtMs: Date.parse('2026-12-18T12:00:00Z') });
  clock = 0;
});

afterEach(() => {
  revision.stop();
  db.close();
});

function look(gcodeState: string, printRef: string | null = null) {
  clock += 1000;
  queue.printerObserved({ at: clock, connected: true, gcodeState, printRef });
}

function addJob(plate = 1) {
  return queue.add({ filename: 'bracket.gcode.3mf', filePath: 'files/bracket.gcode.3mf', plate });
}

/** Runs `change` and says whether it gave a new revision. */
function changes(change: () => unknown): boolean {
  const before = revision.current().revision;
  try {
    change();
  } catch {
    // A refused change: what counts is whether the revision moved.
  }
  return revision.current().revision !== before;
}

describe('the revision of the queue', () => {
  it('names the state with a few counts of it', () => {
    expect(revision.current()).toEqual({
      revision: expect.stringMatching(/^[0-9a-z]+-1$/),
      changed_at: expect.any(String),
      summary: { plate: 'unknown', active_job_id: null, queued: 0, highest_job_id: null, ended_total: 0 },
    });
  });

  it('is new for every kind of change of what GET /api/queue answers', () => {
    look('IDLE');
    let job = addJob();
    expect(changes(() => addJob(2))).toBe(true);
    expect(changes(() => queue.setPreflight(job.id, 'passed'))).toBe(true);
    expect(changes(() => queue.release(job.id))).toBe(true);
    expect(changes(() => queue.hold(job.id))).toBe(true);
    expect(changes(() => queue.release(job.id))).toBe(true);
    expect(changes(() => queue.move(job.id, 'bottom'))).toBe(true);
    expect(changes(() => queue.setPlateType('textured_plate'))).toBe(true);
    expect(changes(() => queue.confirmPlate())).toBe(true);
    // The decision alone: the printer goes out of sight, and comes back.
    expect(
      changes(() =>
        queue.printerObserved({ at: (clock += 1000), connected: false, gcodeState: null, printRef: null }),
      ),
    ).toBe(true);
    expect(changes(() => look('IDLE'))).toBe(true);
    expect(
      changes(() =>
        queue.recheckQueued(() => ({
          phase: 'release',
          status: 'passed',
          blockers: [],
          warnings: [],
          print_mapping: null,
          filaments: [],
        })),
      ),
    ).toBe(true);
    // A print to its end.
    expect(changes(() => queue.beginStart())).toBe(true);
    job = queue.activeJob() ?? job;
    expect(changes(() => queue.startSent(job.id, 'ref'))).toBe(true);
    expect(changes(() => look('RUNNING', 'ref'))).toBe(true);
    expect(changes(() => look('FINISH', 'ref'))).toBe(true);
    expect(changes(() => queue.confirmPlate('good'))).toBe(true);
    expect(changes(() => queue.requeue(job.id))).toBe(true);
    const other = queue.jobs().find((candidate) => candidate.status === 'QUEUED' && candidate.id !== job.id);
    expect(changes(() => queue.remove(other?.id ?? 0))).toBe(true);
    expect(revision.current().summary).toMatchObject({ plate: 'clear', active_job_id: null, ended_total: 1 });
  });

  it('stays for a change that was refused and rolled back, and for a look at the printer that changed nothing', () => {
    look('IDLE');
    const job = addJob();
    expect(() => queue.release(job.id)).toThrow();
    expect(() => queue.cancel(job.id)).toThrow();
    expect(() => queue.hold(9999)).toThrow();
    const before = revision.current().revision;
    expect(changes(() => queue.hold(9999))).toBe(false);
    expect(changes(() => queue.remove(9999))).toBe(false);
    // Refused: its pre-flight has not passed; and a queued job cannot be cancelled.
    expect(changes(() => queue.release(job.id))).toBe(false);
    expect(changes(() => queue.cancel(job.id))).toBe(false);
    expect(changes(() => look('IDLE'))).toBe(false);
    expect(revision.current().revision).toBe(before);
  });

  it('reads the queue only after it told of a change', () => {
    const decision = vi.spyOn(queue, 'decision');
    revision.current();
    revision.current();
    expect(decision).toHaveBeenCalledTimes(1);
    look('IDLE');
    revision.current();
    revision.current();
    expect(decision).toHaveBeenCalledTimes(2);
  });

  it('is new after touch – a removed file shows in has_file, not in the rows', () => {
    const before = revision.current().revision;
    revision.touch();
    expect(revision.current().revision).not.toBe(before);
  });

  it('has other names after a restart, for the same state', () => {
    const before = revision.current().revision;
    const restarted = createQueueRevision({ db, queue, startedAtMs: Date.parse('2026-12-18T13:00:00Z') });
    expect(restarted.current().revision).not.toBe(before);
    restarted.stop();
  });

  it('follows nothing after stop', () => {
    const decision = vi.spyOn(queue, 'decision');
    revision.current();
    revision.stop();
    addJob();
    revision.current();
    expect(decision).toHaveBeenCalledTimes(1);
  });
});

describe('the queue messages on the live WebSocket', () => {
  type Running = { live: PrinterLive; server: ServerType };
  const running: Running[] = [];
  afterEach(async () => {
    for (const { live, server } of running.splice(0)) {
      await live.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function open(base: string, role: Role) {
    const res = await fetch(`http://${base}/api/printer/live/ticket`, {
      method: 'POST',
      headers: as(role, { Origin: APP_ORIGIN }),
    });
    const { ticket } = LiveTicketSchema.parse(await res.json());
    const socket = new WebSocket(`ws://${base}/api/printer/live?ticket=${ticket}`, {
      headers: { Origin: APP_ORIGIN },
    });
    const messages: PrinterLiveMessage[] = [];
    socket.on('message', (data) => messages.push(PrinterLiveMessageSchema.parse(JSON.parse(String(data)))));
    await new Promise((resolve) => socket.once('open', resolve));
    return { socket, messages };
  }

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 300 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(check()).toBe(true);
  };
  const queueOf = (messages: PrinterLiveMessage[]) =>
    messages.flatMap((message) => (message.type === 'queue' ? [message] : []));

  it('go to the admin and the panel – the revision first, then each change – and not to the slicer', async () => {
    const printer = testPrinter();
    const live = createPrinterLive({
      printer,
      log: silentLogger,
      queue: revision,
      minIntervalMs: 50,
      checkMs: 10,
    });
    const app = testApp({}, silentLogger, printer, { live, queue, nfc: null });
    const server = serve({
      fetch: app.fetch,
      hostname: '127.0.0.1',
      port: 0,
      websocket: { server: createWebSocketServer() },
    });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    running.push({ live, server });
    const base = `127.0.0.1:${(server.address() as AddressInfo).port}`;

    const admin = await open(base, 'admin');
    const panel = await open(base, 'panel');
    const slicer = await open(base, 'slicer');
    await until(
      () =>
        queueOf(admin.messages).length === 1 &&
        queueOf(panel.messages).length === 1 &&
        slicer.messages.length >= 1,
    );
    expect(admin.messages.map((message) => message.type)).toEqual(['snapshot', 'queue']);
    const first = queueOf(panel.messages)[0];

    const job = addJob();
    await until(() => queueOf(panel.messages).length === 2 && queueOf(admin.messages).length === 2);
    expect(queueOf(panel.messages)[1]).toMatchObject({ summary: { queued: 1, highest_job_id: job.id } });
    expect(queueOf(panel.messages)[1]?.revision).not.toBe(first?.revision);
    expect(queueOf(slicer.messages)).toEqual([]);
    for (const client of [admin, panel, slicer]) client.socket.close();
  });
});
