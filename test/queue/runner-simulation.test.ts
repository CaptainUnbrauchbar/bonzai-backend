import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createMockFtpsUploader } from '../../src/adapters/printer/ftps-mock.ts';
import { createPrinterSimulation, SIMULATION_TIMELINE } from '../../src/adapters/printer/simulation.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { isoNow } from '../../src/lib/time.ts';
import { createPrintHistory } from '../../src/services/history/service.ts';
import { createJobFileStore } from '../../src/services/queue/files.ts';
import { createQueueRunner } from '../../src/services/queue/runner.ts';
import { createQueueService } from '../../src/services/queue/service.ts';
import { watchSourceForQueue } from '../../src/services/queue/wiring.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';

// MOCK_HARDWARE=true as src/index.ts wires it: the simulation, the control mock, the FTPS mock, the runner and the
// print records. The clock of the simulation is the test's; the watcher looks every 10 ms.

const SLOT_0: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [0],
  ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
};

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

function mockHardware() {
  let now = Date.parse('2026-12-17T12:00:00Z');
  const clock = () => now;
  const dataDir = mkdtempSync(join(tmpdir(), 'bonzai-runner-sim-'));
  const files = createJobFileStore(dataDir);
  const db = openDatabase(':memory:');
  migrate(db);
  const history = createPrintHistory({ db, log: silentLogger, now: () => isoNow(new Date(now)) });
  const queue = createQueueService({
    db,
    log: silentLogger,
    now: () => isoNow(new Date(now)),
    onJobSaved: history.jobSaved,
  });
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation({ now: () => new Date(now) }),
    plate: () => queue.plate(),
    log: silentLogger,
    now: () => isoNow(new Date(now)),
    nowMs: clock,
    // Longer than the simulation's own printing phase (90 s), so the test sees the mock's print outlast it.
    timeline: { prepareMs: 2_000, printMs: 100_000 },
  });
  const watcher = watchSourceForQueue(simulated.source, queue, {
    intervalMs: 10,
    monotonicMs: clock,
    printRefOf: simulated.printRefOf,
  });
  const unwatch = history.watch({ queue, reading: () => simulated.source.current(), foreignPrints: true });
  const uploader = createMockFtpsUploader({ now: () => new Date(now) });
  const runner = createQueueRunner({
    queue,
    control: simulated.control,
    uploader,
    files,
    printer: () => ({ reading: simulated.source.current(), stickReportedAt: null }),
    log: silentLogger,
    nowMs: clock,
    debounceMs: 1,
  });
  cleanups.push(async () => {
    await runner.close();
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
    metadata: {
      md5: '6C196557369032C6C4DD846594A41BD5',
      printerModelId: 'N7',
      nozzleDiameter: 0.4,
      plateType: 'textured_plate',
      filaments: [
        { id: 1, type: 'PLA', color_hex: '#FFFFFF', tray_info_idx: 'GFA00', used_grams: 5, used_meters: 2 },
      ],
    },
  });
  queue.setPreflight(job.id, 'passed', SLOT_0);
  queue.release(job.id);

  return {
    queue,
    history,
    runner,
    uploader,
    job,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 10 });

describe('the queue runner with mock hardware (MOCK_HARDWARE=true)', () => {
  it('walks a released job STARTING → PRINTING → COMPLETED once the plate is confirmed', async () => {
    const sim = mockHardware();
    // The simulation is idle for its first minute: a person confirms the plate there.
    sim.advance(1_000);
    await waitFor(() => expect(sim.queue.printerView()?.activity).toBe('ready'));
    sim.queue.setPlateType('textured_plate');
    sim.queue.confirmPlate();

    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('PRINTING'));
    const printing = sim.queue.job(sim.job.id);
    expect(printing.printRef).toMatch(/^\d{9}$/);
    expect(printing.remoteName).toBe('bonzai-1-cube.gcode.3mf');
    expect((await sim.uploader.listRoot()).map((file) => file.name)).toEqual(['bonzai-1-cube.gcode.3mf']);
    expect(sim.queue.plate().state).toBe('occupied');

    // Past the simulation's own print time: the mock's print goes on under its task_id and finishes.
    sim.advance(SIMULATION_TIMELINE.printing);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sim.queue.job(sim.job.id).status).toBe('PRINTING');
    sim.advance(13_000);
    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('COMPLETED'));
    expect(sim.queue.plate().state).toBe('occupied');
    expect(sim.history.page(10).records).toEqual([
      expect.objectContaining({
        job_id: sim.job.id,
        result: 'completed',
        progress_percent: 100,
        filaments: [expect.objectContaining({ filament_id: 1, grams: 5, slot: { ams_id: 0, tray_id: 0 } })],
      }),
    ]);
    expect(sim.history.byJob(sim.job.id)?.duration_s).toBeGreaterThan(0);
  });

  it('cancels a printing job with the mock stop: CANCELLED', async () => {
    const sim = mockHardware();
    sim.advance(1_000);
    await waitFor(() => expect(sim.queue.printerView()?.activity).toBe('ready'));
    sim.queue.setPlateType('textured_plate');
    sim.queue.confirmPlate();
    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('PRINTING'));

    await sim.runner.cancel(sim.job.id);
    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('CANCELLED'));
    expect(sim.history.byJob(sim.job.id)).toMatchObject({ result: 'cancelled', failure_reason: null });
    expect(sim.history.byJob(sim.job.id)?.sent_at).not.toBeNull();
  });
});
