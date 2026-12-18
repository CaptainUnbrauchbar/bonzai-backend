// The channel end to end with mock hardware (MOCK_HARDWARE=true as src/index.ts wires it): the simulation, the
// control mock, the FTPS mock and the runner print a job of a request; the job events and the notices go through the
// outbox and the progress snapshots straight to the fake app, which checks every body against contract 1 as the app
// does.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createMockFtpsUploader } from '../../src/adapters/printer/ftps-mock.ts';
import { createPrinterSimulation, SIMULATION_TIMELINE } from '../../src/adapters/printer/simulation.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { isoNow } from '../../src/lib/time.ts';
import { createJobEvents } from '../../src/services/channel/events.ts';
import { createNoticeWatch } from '../../src/services/channel/notices.ts';
import { createProgressReporter } from '../../src/services/channel/progress.ts';
import { createPrintHistory } from '../../src/services/history/service.ts';
import { createHmsCatalogue } from '../../src/services/hms/catalogue.ts';
import { createOutbox } from '../../src/services/outbox/service.ts';
import { createJobFileStore } from '../../src/services/queue/files.ts';
import { createQueueRunner } from '../../src/services/queue/runner.ts';
import { createQueueService } from '../../src/services/queue/service.ts';
import { watchSourceForQueue } from '../../src/services/queue/wiring.ts';
import {
  EVENTS_PATH,
  EventsBodySchema,
  ProgressBodySchema,
  type EventsBody,
} from '../../src/shared/channel.ts';

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

function mockHardware() {
  let now = Date.parse('2026-12-17T12:00:00Z');
  const clock = () => now;
  const stamp = () => isoNow(new Date(now));
  const dataDir = mkdtempSync(join(tmpdir(), 'bonzai-channel-sim-'));
  const db = openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp({ checkChannel: true });
  const outbox = createOutbox({ db, log: silentLogger, delivery: fake.delivery });
  outbox.start();
  const history = createPrintHistory({ db, log: silentLogger, now: stamp });
  const events = createJobEvents({
    db,
    log: silentLogger,
    outbox,
    recordOf: (jobId) => history.byJob(jobId),
    now: stamp,
  });
  const queue = createQueueService({
    db,
    log: silentLogger,
    now: stamp,
    onJobSaved: (before, after) => {
      history.jobSaved(before, after);
      events.jobSaved(before, after);
    },
    onJobDeleted: events.jobDeleted,
  });
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation({ now: () => new Date(now) }),
    plate: () => queue.plate(),
    log: silentLogger,
    now: stamp,
    nowMs: clock,
    timeline: { prepareMs: 2_000, printMs: 100_000 },
  });
  const watcher = watchSourceForQueue(simulated.source, queue, {
    intervalMs: 10,
    monotonicMs: clock,
    printRefOf: simulated.printRefOf,
  });
  const unwatch = history.watch({ queue, reading: () => simulated.source.current(), foreignPrints: true });
  const progress = createProgressReporter({
    queue,
    reading: () => simulated.source.current(),
    delivery: fake.delivery,
    gate: { open: () => outbox.status().gate.state === 'open', ask: () => outbox.askGate() },
    log: silentLogger,
    now: () => new Date(now),
  });
  progress.start();
  const notices = createNoticeWatch({
    db,
    log: silentLogger,
    outbox,
    queue,
    reading: () => simulated.source.current(),
    hms: createHmsCatalogue(),
    now: stamp,
  });
  notices.start();
  const runner = createQueueRunner({
    queue,
    control: simulated.control,
    uploader: createMockFtpsUploader({ now: () => new Date(now) }),
    files: createJobFileStore(dataDir),
    printer: () => ({ reading: simulated.source.current(), stickReportedAt: null }),
    log: silentLogger,
    nowMs: clock,
    debounceMs: 1,
  });
  cleanups.push(async () => {
    await runner.close();
    await progress.stop();
    notices.stop();
    await outbox.stop();
    watcher.stop();
    unwatch();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  mkdirSync(join(dataDir, 'files'), { recursive: true });
  writeFileSync(join(dataDir, 'files/cube.gcode.3mf'), Buffer.alloc(2048, 7));
  const job = queue.add({
    filename: 'cube.gcode.3mf',
    filePath: 'files/cube.gcode.3mf',
    plate: 1,
    requestId: 7,
    metadata: {
      md5: '6C196557369032C6C4DD846594A41BD5',
      printerModelId: 'N7',
      nozzleDiameter: 0.4,
      plateType: 'textured_plate',
      estimatedTimeSeconds: 600,
      filaments: [
        { id: 1, type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'GFA00', used_grams: 5, used_meters: 2 },
      ],
    },
  });
  queue.setPreflight(job.id, 'passed', {
    use_ams: true,
    ams_mapping: [0],
    ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
  });
  queue.release(job.id);

  return {
    queue,
    fake,
    job,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 10 });

describe('the channel with mock hardware', () => {
  it('a job of a request printed: job_started, job_completed and print_finished delivered, the progress from preparing to finished', async () => {
    const sim = mockHardware();
    sim.advance(1_000);
    await waitFor(() => expect(sim.queue.printerView()?.activity).toBe('ready'));
    sim.queue.setPlateType('textured_plate');
    sim.queue.confirmPlate();
    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('PRINTING'));
    sim.advance(SIMULATION_TIMELINE.printing);
    await new Promise((resolve) => setTimeout(resolve, 50));
    sim.advance(13_000);
    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('COMPLETED'));

    const events = () =>
      sim.fake.controls
        .received()
        .filter((receipt) => receipt.path === EVENTS_PATH)
        .map((receipt) => receipt.body as EventsBody);
    await waitFor(() => expect(events()).toHaveLength(3));
    const job = { id: sim.job.id, request_id: 7, filename: 'cube.gcode.3mf', plate: 1 };
    // The notice of the end follows the job event of the same job: the app pairs them (one push per person).
    expect(events().map((body) => body.events[0])).toEqual([
      expect.objectContaining({ type: 'job_started', job, data: { estimated_seconds: 600 } }),
      expect.objectContaining({ type: 'job_completed', data: expect.objectContaining({ open_jobs: 0 }) }),
      expect.objectContaining({ type: 'print_finished', job, data: { name: null } }),
    ]);
    for (const body of events()) expect(EventsBodySchema.safeParse(body).success).toBe(true);

    await waitFor(() => expect(sim.fake.controls.progress().at(-1)?.body.state).toBe('finished'));
    const snapshots = sim.fake.controls.progress();
    expect(snapshots.every((snapshot) => snapshot.requestId === 7)).toBe(true);
    expect(snapshots.every((snapshot) => ProgressBodySchema.safeParse(snapshot.body).success)).toBe(true);
    expect(snapshots.map((snapshot) => snapshot.body.state)).toContain('printing');
    expect(snapshots.filter((snapshot) => snapshot.body.state === 'finished')).toHaveLength(1);
  });
});
