// The queue runner and a load window at the same time, with mock hardware as src/index.ts wires it: while the AMS
// reads the slot a scanned spool was pushed into and the bridge sets it up, the runner takes no job; afterwards it
// starts it. The rules of the start are untouched: the runner only sees a busy control.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppRequestError, type AppInventory } from '../../src/adapters/app/client.ts';
import { createFakeApp, FAKE_APP_SPOOLS } from '../../src/adapters/app/fake.ts';
import { emulatedMifareClassic, emulatedNtag } from '../../src/adapters/nfc/emulated-tag.ts';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createMockFtpsUploader } from '../../src/adapters/printer/ftps-mock.ts';
import { createPrinterSimulation } from '../../src/adapters/printer/simulation.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { isoNow } from '../../src/lib/time.ts';
import { fromHex } from '../../src/services/nfc/ndef.ts';
import { createJobFileStore } from '../../src/services/queue/files.ts';
import { createQueueRunner } from '../../src/services/queue/runner.ts';
import { createQueueService } from '../../src/services/queue/service.ts';
import { watchSourceForQueue } from '../../src/services/queue/wiring.ts';
import { createSlotService } from '../../src/services/slots/service.ts';
import { pollingSlotSource } from '../../src/services/slots/source.ts';
import { controlHeldByLoadWindow, createSpoolLoadService } from '../../src/services/spool-load/service.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';
import { testNfc } from '../helpers.ts';

const PETG = 2;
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

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 10 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `MOCK_HARDWARE=true` with a released job of white PLA from slot 0; the clock of the mock printer is the test's. */
async function mockHardware(app: AppInventory = createFakeApp().inventory) {
  let now = Date.parse('2026-12-17T12:00:00Z');
  const clock = () => now;
  const dataDir = mkdtempSync(join(tmpdir(), 'bonzai-load-runner-'));
  const files = createJobFileStore(dataDir);
  const db = openDatabase(':memory:');
  migrate(db);
  const queue = createQueueService({ db, log: silentLogger });
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation({ now: () => new Date(now) }),
    plate: () => queue.plate(),
    log: silentLogger,
    now: () => isoNow(new Date(now)),
    nowMs: clock,
    timeline: { prepareMs: 2_000, printMs: 100_000 },
    slotTimeline: { checkMs: 0, rereadMs: 0, insertReadMs: 20_000 },
  });
  const watcher = watchSourceForQueue(simulated.source, queue, {
    intervalMs: 10,
    monotonicMs: clock,
    printRefOf: simulated.printRefOf,
  });
  const spools = createSpoolService({
    db,
    app,
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
  });
  await spools.refresh();
  const source = pollingSlotSource(simulated.slots, 10);
  const slots = createSlotService({ db, source, control: simulated.control, spools, log: silentLogger });
  slots.start();
  const { nfc, mock: reader } = testNfc();
  const load = createSpoolLoadService({
    nfc,
    source,
    slots,
    spools,
    control: simulated.control,
    log: silentLogger,
  });
  load.start();
  const uploader = createMockFtpsUploader({ now: () => new Date(now) });
  const runner = createQueueRunner({
    queue,
    control: controlHeldByLoadWindow(simulated.control, load),
    uploader,
    files,
    printer: () => ({ reading: simulated.source.current(), stickReportedAt: null }),
    log: silentLogger,
    nowMs: clock,
    debounceMs: 1,
    busyPollMs: 10,
  });
  cleanups.push(async () => {
    await runner.close();
    watcher.stop();
    load.stop();
    slots.stop();
    await nfc.close();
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
    uploader,
    job,
    load,
    slots,
    simulated,
    nfc,
    reader,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('the queue runner while a scanned spool is loaded', () => {
  it('starts nothing while the AMS reads the slot and the bridge sets it up, and the job afterwards', async () => {
    const sim = await mockHardware();
    sim.advance(1_000);
    await waitFor(() => expect(sim.queue.printerView()?.activity).toBe('ready'));
    sim.queue.setPlateType('textured_plate');

    // The PETG spool is scanned and pushed into slot 3; the AMS reads it for 20 s of the mock's clock.
    sim.reader.placeTag(emulatedNtag({ uid: fromHex('04A1B2C3D4E5F6') }));
    await sim.nfc.idle();
    expect(sim.load.state().window).toMatchObject({ status: 'waiting', spool: { id: PETG } });
    sim.simulated.slotControls.insert({ amsId: 0, trayId: 3 });
    await waitFor(() => expect(sim.load.state().window?.status).toBe('reading'));

    // The plate is confirmed meanwhile: the queue would start the job, the runner holds it.
    sim.queue.confirmPlate();
    expect(sim.queue.decision().action).toBe('start');
    await pause(150);
    expect(sim.queue.job(sim.job.id).status).toBe('QUEUED');
    expect(await sim.uploader.listRoot()).toEqual([]);
    expect(sim.queue.plate().state).toBe('clear');

    // The read ends, the slot is written and assigned; then the job starts by itself.
    sim.advance(20_000);
    await waitFor(() => expect(sim.load.state().window?.status).toBe('assigned'));
    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('PRINTING'));
    expect(sim.slots.list().slots[3]?.assignment).toMatchObject({ spool_id: PETG, source: 'scan' });
    expect(sim.queue.plate().state).toBe('occupied');
  });

  it('is not held up by a window that only waits for an insertion', async () => {
    const sim = await mockHardware();
    sim.advance(1_000);
    await waitFor(() => expect(sim.queue.printerView()?.activity).toBe('ready'));
    sim.queue.setPlateType('textured_plate');
    sim.reader.placeTag(emulatedNtag({ uid: fromHex('04A1B2C3D4E5F6') }));
    await sim.nfc.idle();
    expect(sim.load.state().window?.status).toBe('waiting');

    sim.queue.confirmPlate();

    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('PRINTING'));
    expect(sim.load.state().window?.status).toBe('waiting');
  });

  it('starts the job once a learned Bambu spool is assigned, long before a slow app gives up the link', async () => {
    // A second original Bambu spool in the app, and an app that does not answer the link until the test says so.
    const BLUE_UUID = 'B1B2B3B4B5B6B7B8B9B0B1B2B3B4B5B6';
    const fake = createFakeApp({
      items: [
        ...FAKE_APP_SPOOLS,
        {
          name: 'PETG Basic Blue',
          quantity: 1000,
          attributes: {
            material: 'PETG',
            hersteller: 'Bambu Lab',
            farbe_name: 'Blue',
            farbe_hex: '#0A2CA5',
            nenngewicht_g: 1000,
            bambu_tray_uuid: BLUE_UUID,
            tray_info_idx: 'GFG00',
          },
        },
      ],
    });
    const BLUE = 4;
    let giveUp: (error: AppRequestError) => void = () => undefined;
    const answer = new Promise<never>((_resolve, reject) => (giveUp = reject));
    const links: number[] = [];
    const sim = await mockHardware({
      ...fake.inventory,
      getItem: (id) => {
        links.push(id);
        return answer;
      },
    });
    sim.advance(1_000);
    await waitFor(() => expect(sim.queue.printerView()?.activity).toBe('ready'));
    sim.queue.setPlateType('textured_plate');

    // The spool's unknown tag is scanned and the spool pushed into slot 3, where the AMS reads it.
    sim.reader.placeTag(emulatedMifareClassic({ uid: fromHex('A1B2C3D4') }));
    await sim.nfc.idle();
    expect(sim.load.state().window).toMatchObject({ mode: 'learn', status: 'waiting' });
    sim.simulated.slotControls.insert(
      { amsId: 0, trayId: 3 },
      { bambu: true, trayUuid: BLUE_UUID, tagUid: 'A1B2C3D4', material: 'PETG', colorHex: '#0A2CA5' },
    );
    await waitFor(() => expect(sim.load.state().window?.status).toBe('reading'));
    sim.queue.confirmPlate();
    await pause(100);
    expect(sim.queue.job(sim.job.id).status).toBe('QUEUED');

    // Read: the spool is assigned by its spool ID and the window over – the app has not answered the link.
    sim.advance(20_000);
    await waitFor(() => expect(sim.load.state().window?.status).toBe('assigned'));
    await waitFor(() => expect(sim.queue.job(sim.job.id).status).toBe('PRINTING'));
    expect(links).toEqual([BLUE]);
    expect(sim.load.state().window).toMatchObject({
      status: 'assigned',
      source: 'bambu',
      slot: { ams_id: 0, tray_id: 3 },
      spool: { id: BLUE },
      teach: { status: 'pending', verified: true },
    });
    expect(sim.load.inFlux()).toBe(false);

    // Much later the app's client gives up: the assignment and the print stay as they are.
    giveUp(new AppRequestError('timeout', null, null));
    await waitFor(() => expect(sim.load.state().window?.teach?.status).toBe('failed'));
    expect(sim.load.state().window).toMatchObject({ status: 'assigned', failure: null });
    expect(sim.slots.list().slots[3]?.assignment).toMatchObject({ spool_id: BLUE, source: 'bambu' });
    expect(sim.queue.job(sim.job.id).status).toBe('PRINTING');
  });
});
