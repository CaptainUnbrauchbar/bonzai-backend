import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createMockFtpsUploader } from '../../src/adapters/printer/ftps-mock.ts';
import { createMockPrinterPower } from '../../src/adapters/printer/power-mock.ts';
import { SIMULATION_TIMELINE } from '../../src/adapters/printer/simulation.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { isoNow } from '../../src/lib/time.ts';
import { createJobFileStore } from '../../src/services/queue/files.ts';
import { createQueueRunner } from '../../src/services/queue/runner.ts';
import { createQueueService } from '../../src/services/queue/service.ts';
import { watchSourceForQueue } from '../../src/services/queue/wiring.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';

const START = Date.parse('2026-12-17T12:00:00Z');

describe('the simulated printer’s power', () => {
  function powered(bootMs = 2_000) {
    let now = START;
    let on = true;
    const cuts = vi.fn();
    const power = createMockPrinterPower({ plugOn: () => on, bootMs, now: () => new Date(now) });
    power.onPowerCut(cuts);
    return {
      source: power.source,
      cuts,
      advance: (ms: number) => {
        now += ms;
      },
      plug: (value: boolean) => {
        on = value;
      },
    };
  }

  it('goes as at a power cut when the plug goes off: no connection, the last values kept, told once', () => {
    const sim = powered();
    // In the simulation's print, hot.
    sim.advance(SIMULATION_TIMELINE.printing + 30_000);
    const before = sim.source.current();
    expect(before).toMatchObject({ state: 'printing', connection: { reachable: true } });

    sim.plug(false);
    sim.advance(1_000);
    const off = sim.source.current();
    expect(off).toMatchObject({
      state: 'unknown',
      connection: { reachable: false, since: '2026-12-17T12:02:01Z' },
      temperatures: before.temperatures,
    });
    // Its clock does not run on without power: its looped print does not start, nothing changes.
    sim.advance(10 * 60_000);
    expect(sim.source.current()).toEqual(off);
    expect(sim.cuts).toHaveBeenCalledTimes(1);
  });

  it('boots when the plug goes on and then reports again, idle and cold, from the start of its cycle', () => {
    const sim = powered(20_000);
    sim.advance(SIMULATION_TIMELINE.printing + 30_000);
    sim.plug(false);
    sim.source.current();
    sim.advance(60_000);
    sim.plug(true);
    sim.source.current();

    sim.advance(19_999);
    expect(sim.source.current()).toMatchObject({ state: 'unknown', connection: { reachable: false } });
    sim.advance(1);
    const booted = sim.source.current();
    expect(booted).toMatchObject({ state: 'idle', job: null, connection: { reachable: true } });
    expect(booted.temperatures.nozzle.current).toBeLessThan(30);
    expect(booted.temperatures.bed.current).toBeLessThan(30);
    // A minute idle, then the simulation's own print, as after its first start.
    sim.advance(SIMULATION_TIMELINE.preparing);
    expect(sim.source.current().state).toBe('preparing');
  });

  it('an off during the boot starts it again', () => {
    const sim = powered(2_000);
    sim.plug(false);
    sim.source.current();
    sim.plug(true);
    sim.source.current();
    sim.advance(1_500);
    sim.plug(false);
    sim.source.current();
    sim.plug(true);
    sim.source.current();
    sim.advance(1_500);
    expect(sim.source.current().connection.reachable).toBe(false);
    sim.advance(500);
    expect(sim.source.current().connection.reachable).toBe(true);
    expect(sim.cuts).toHaveBeenCalledTimes(1);
  });
});

// MOCK_HARDWARE=true as src/index.ts wires it, with the simulated printer behind its power.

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
  let now = START;
  let plugOn = true;
  const clock = () => now;
  const dataDir = mkdtempSync(join(tmpdir(), 'bonzai-power-sim-'));
  const files = createJobFileStore(dataDir);
  const db = openDatabase(':memory:');
  migrate(db);
  const queue = createQueueService({ db, log: silentLogger, now: () => isoNow(new Date(now)) });
  const power = createMockPrinterPower({ plugOn: () => plugOn, bootMs: 5_000, now: () => new Date(now) });
  const simulated = createSimulatedPrinterControl({
    source: power.source,
    plate: () => queue.plate(),
    log: silentLogger,
    now: () => isoNow(new Date(now)),
    nowMs: clock,
    timeline: { prepareMs: 2_000, printMs: 100_000 },
  });
  power.onPowerCut(() => simulated.powerCut());
  const watcher = watchSourceForQueue(simulated.source, queue, {
    intervalMs: 10,
    monotonicMs: clock,
    printRefOf: simulated.printRefOf,
  });
  const runner = createQueueRunner({
    queue,
    control: simulated.control,
    uploader: createMockFtpsUploader({ now: () => new Date(now) }),
    files,
    printer: () => ({ reading: simulated.source.current(), stickReportedAt: null }),
    log: silentLogger,
    nowMs: clock,
    debounceMs: 1,
  });
  cleanups.push(async () => {
    await runner.close();
    watcher.stop();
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
    job,
    source: simulated.source,
    advance: (ms: number) => {
      now += ms;
    },
    plug: (value: boolean) => {
      plugOn = value;
    },
  };
}

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 10 });

describe('the queue with the simulated printer behind the simulated plug', () => {
  it('a print the plug cut: out of sight while off, lost once the printer is back idle', async () => {
    const sim = mockHardware();
    sim.advance(1_000);
    await waitFor(() => expect(sim.queue.printerView()?.activity).toBe('ready'));
    sim.queue.setPlateType('textured_plate');
    sim.queue.confirmPlate();
    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('PRINTING'));

    sim.plug(false);
    await waitFor(() => expect(sim.queue.printerView()?.connected).toBe(false));
    // Out of sight the queue keeps the job as it was: nothing tells it what happened yet.
    expect(sim.queue.job(sim.job.id).status).toBe('PRINTING');

    sim.plug(true);
    // The watcher reads the printer and so notices the plug; the boot counts from there.
    await new Promise((resolve) => setTimeout(resolve, 50));
    sim.advance(4_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sim.queue.printerView()?.connected).toBe(false);
    sim.advance(1_000);
    await waitFor(() => expect(sim.queue.printerView()?.connected).toBe(true));
    await waitFor(() =>
      expect(sim.queue.job(sim.job.id)).toMatchObject({
        status: 'FAILED',
        failureReason: 'printer_lost_print',
      }),
    );
    expect(sim.source.current()).toMatchObject({ state: 'idle', job: null });
    // The plate stays occupied: what was printed is still on it.
    expect(sim.queue.plate().state).toBe('occupied');
  });
});
