import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { isoNow } from '../../src/lib/time.ts';
import { REPORT_STALE_MS } from '../../src/services/printer/control.ts';
import { TRAY_READ_STATES } from '../../src/services/printer/model.ts';
import { createPrinterService, type PrinterService } from '../../src/services/printer/snapshot.ts';
import { createPrinterStateStore, type PrinterStateStore } from '../../src/services/printer/state.ts';
import {
  createPreflightRechecker,
  type PreflightRechecker,
} from '../../src/services/queue/preflight-recheck.ts';
import { createQueueService, type QueueService } from '../../src/services/queue/service.ts';
import { type PrinterWiring, wirePrinterStoreToQueue } from '../../src/services/queue/wiring.ts';
import { preflightFingerprint } from '../../src/services/preflight/fingerprint.ts';
import type { SpoolRemainingInfo } from '../../src/services/preflight/mapping.ts';
import type { PrintAmsMapping } from '../../src/shared/preflight.ts';
import type { ParsedFilament } from '../../src/shared/threemf.ts';
import { capturingLogger } from '../helpers.ts';
import { readRecording, recordingFile } from '../printer/recordings.ts';

const SLOT_0: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [0],
  ams_mapping2: [{ ams_id: 0, slot_id: 0 }],
};
const SLOT_2: PrintAmsMapping = {
  use_ams: true,
  ams_mapping: [2],
  ams_mapping2: [{ ams_id: 0, slot_id: 2 }],
};

const WHITE_PLA: ParsedFilament = {
  id: 1,
  type: 'PLA',
  color_hex: '#FFFFFF',
  tray_info_idx: 'OFL99',
  used_grams: 12,
  used_meters: 4,
};

const WHITE_PETG: ParsedFilament = {
  id: 1,
  type: 'PETG',
  color_hex: '#FFFFFF',
  tray_info_idx: 'OFG99',
  used_grams: 15,
  used_meters: 5,
};

const P2S_VERSION = {
  info: {
    command: 'get_version',
    module: [{ name: 'ota', product_name: 'Bambu Lab P2S', sw_ver: '01.03.00.00' }],
  },
};

function amsWith(trays: Record<string, unknown>[], existBits: string) {
  return { tray_exist_bits: existBits, ams: [{ id: '0', tray: trays }] };
}

function statusReport(patch: Record<string, unknown> = {}) {
  return {
    print: {
      command: 'push_status',
      gcode_state: 'IDLE',
      sdcard: true,
      nozzle_diameter: 0.4,
      ams: amsWith(
        [{ id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF', tray_info_idx: 'GFA00', state: 11 }],
        '1',
      ),
      ...patch,
    },
  };
}

let db: Database;
let queue: QueueService;
let store: PrinterStateStore;
let printer: PrinterService;
/** The wiring of the test; its watch for silence is stopped after it. */
let handle: PrinterWiring | undefined;
let rechecker: PreflightRechecker | null;
let nowMs: number;
let monoMs: number;

function setup(
  options: {
    debounceMs?: number;
    startRechecker?: boolean;
    inFlux?: () => boolean;
    spools?: () => readonly SpoolRemainingInfo[];
    spoolChanges?: (listener: () => void) => () => void;
  } = {},
) {
  const { log, lines } = capturingLogger();
  nowMs = Date.parse('2026-12-18T10:00:00Z');
  monoMs = 1_000;
  db = openDatabase(':memory:');
  migrate(db);
  queue = createQueueService({ db, log, now: () => isoNow(new Date(nowMs)) });
  store = createPrinterStateStore({ kind: 'printer', startedAt: isoNow(new Date(nowMs)) });
  handle = wirePrinterStoreToQueue(store, queue, { log, monotonicMs: () => monoMs });
  printer = createPrinterService({
    source: store,
    plate: () => {
      const { state, since, type } = queue.plate();
      return { state, since, type };
    },
    now: () => isoNow(new Date(nowMs)),
    spoolRemaining: options.spools,
  });
  rechecker =
    options.startRechecker === false
      ? null
      : createPreflightRechecker({
          queue,
          printer,
          store,
          log,
          nowMs: () => nowMs,
          debounceMs: options.debounceMs ?? 200,
          inFlux: options.inFlux,
          spoolChanges: options.spoolChanges,
        });
  return { log, lines };
}

function advance(ms: number) {
  nowMs += ms;
  monoMs += ms;
  vi.advanceTimersByTime(ms);
}

/** The wiring of `setup()`. */
function wired(): PrinterWiring {
  if (!handle) throw new Error('setup() first');
  return handle;
}

function connect() {
  wired()({ type: 'connected', at: isoNow(new Date(nowMs)) });
}

function disconnect() {
  wired()({ type: 'disconnected', at: isoNow(new Date(nowMs)) });
}

function send(payload: unknown) {
  wired()({ type: 'message', at: isoNow(new Date(nowMs)), payload });
}

function addJob(
  name: string,
  overrides: {
    filaments?: ParsedFilament[];
    plateType?: string | null;
    nozzleDiameter?: number | null;
    printerModelId?: string | null;
    printerModel?: string | null;
  } = {},
) {
  return queue.add({
    filename: `${name}.gcode.3mf`,
    filePath: `files/${name}.gcode.3mf`,
    plate: 1,
    metadata: {
      md5: '6C196557369032C6C4DD846594A41BD5',
      printerModelId: overrides.printerModelId === undefined ? 'N7' : overrides.printerModelId,
      printerModel: overrides.printerModel === undefined ? 'Bambu Lab P2S' : overrides.printerModel,
      nozzleDiameter: overrides.nozzleDiameter === undefined ? 0.4 : overrides.nozzleDiameter,
      plateType: overrides.plateType === undefined ? 'textured_plate' : overrides.plateType,
      filaments: overrides.filaments ?? [WHITE_PLA],
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  handle?.stop();
  handle = undefined;
  rechecker?.close();
  rechecker = null;
  db?.close();
  vi.useRealTimers();
});

describe('automatic release pre-flight re-check', () => {
  it('does not run while the printer is out of sight, then checks every queued job once after the first fresh report', () => {
    setup();
    queue.setPlateType('textured_plate');
    const released = addJob('released');
    queue.setPreflight(released.id, 'passed', SLOT_0);
    queue.release(released.id);
    const blocked = addJob('blocked');
    queue.setPreflight(blocked.id, 'blocked');
    const pending = addJob('pending');

    // Printer offline: even changing the plate type does not run pre-flight or revoke releases.
    queue.setPlateType('cool_plate');
    advance(1_000);
    expect(queue.job(released.id)).toMatchObject({ onHold: false, preflight: 'passed' });
    expect(queue.job(blocked.id).preflight).toBe('blocked');
    expect(queue.job(pending.id).preflight).toBe('pending');

    // Connected without a status report: still not in sight.
    queue.setPlateType('textured_plate');
    connect();
    advance(1_000);
    expect(queue.job(pending.id).preflight).toBe('pending');

    // First fresh status report + get_version arrive within the debounce window: all queued jobs are checked once.
    send(statusReport());
    advance(50);
    send(P2S_VERSION);
    advance(199);
    expect(queue.job(pending.id).preflight).toBe('pending');

    advance(1);
    expect(queue.job(released.id)).toMatchObject({
      onHold: false,
      preflight: 'passed',
      printMapping: SLOT_0,
    });
    // Never released: on hold without a reason of the bridge.
    for (const id of [blocked.id, pending.id]) {
      expect(queue.job(id)).toMatchObject({
        onHold: true,
        preflight: 'passed',
        printMapping: SLOT_0,
        holdReason: null,
      });
    }
  });

  it('waits for the printer model after a start of the bridge, then checks every queued job once it is known', () => {
    const { lines } = setup();
    queue.setPlateType('textured_plate');
    const released = addJob('released');
    queue.setPreflight(released.id, 'passed', SLOT_0);
    queue.release(released.id);
    const pending = addJob('pending');

    // In sight, but the answer to get_version has not arrived: no check runs and the release stands.
    connect();
    send(statusReport());
    for (let i = 0; i < 5; i += 1) {
      advance(2_000);
      send(statusReport());
    }
    advance(1_000);
    expect(queue.job(released.id)).toMatchObject({
      onHold: false,
      preflight: 'passed',
      preflightResult: null,
    });
    expect(queue.job(pending.id).preflight).toBe('pending');
    const waiting = lines.filter(
      (line) => line.level === 'info' && line.msg.includes('waits for the printer model'),
    );
    expect(waiting).toHaveLength(1);

    // The model arrives: every queued job is checked once, and the released job stays released.
    send(P2S_VERSION);
    advance(200);
    expect(queue.job(released.id)).toMatchObject({
      onHold: false,
      preflight: 'passed',
      printMapping: SLOT_0,
    });
    expect(queue.job(released.id).preflightResult).not.toBeNull();
    expect(queue.job(pending.id)).toMatchObject({ onHold: true, preflight: 'passed', printMapping: SLOT_0 });
  });

  it('re-checks when the plate type changes, unblocking matching jobs without releasing them and holding mismatched released jobs', () => {
    setup();
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(200);

    const job = addJob('clip');
    advance(200);
    expect(queue.job(job.id)).toMatchObject({ onHold: true, preflight: 'blocked' });
    expect(queue.job(job.id).preflightResult?.blockers.map((b) => b.code)).toEqual(['bed_plate_type_unset']);

    // Setting the plate type makes it passed, staying on hold.
    queue.setPlateType('textured_plate');
    advance(200);
    expect(queue.job(job.id)).toMatchObject({ onHold: true, preflight: 'passed', printMapping: SLOT_0 });

    // Release it, then change the plate type via camera detection: it goes back on hold as blocked.
    queue.release(job.id);
    expect(queue.job(job.id).onHold).toBe(false);

    send(statusReport({ device: { plate: { cur_id: 'P0501' } } }));
    expect(queue.plate().type).toBe('eng_plate');
    advance(200);
    expect(queue.job(job.id)).toMatchObject({
      onHold: true,
      preflight: 'blocked',
      holdReason: 'preflight_blocked',
    });
    expect(queue.job(job.id).preflightResult?.blockers.map((b) => b.code)).toEqual(['plate_type_mismatch']);

    // The right plate again: it passes and stays on hold with its reason until a person releases it.
    send(statusReport({ device: { plate: { cur_id: 'P0101' } } }));
    expect(queue.plate().type).toBe('textured_plate');
    advance(200);
    expect(queue.job(job.id)).toMatchObject({
      onHold: true,
      preflight: 'passed',
      holdReason: 'preflight_blocked',
    });
    expect(queue.release(job.id)).toMatchObject({ onHold: false, holdReason: null });
  });

  it('puts a released job back on hold when its spool moves to another slot, while keeping unaffected released jobs released', () => {
    setup();
    queue.setPlateType('textured_plate');
    connect();
    send(P2S_VERSION);
    send(
      statusReport({
        ams: amsWith(
          [
            { id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF', tray_info_idx: 'GFA00', state: 11 },
            { id: '3', tray_type: 'PETG', tray_color: 'FFFFFFFF', tray_info_idx: 'GFG03', state: 11 },
          ],
          '9',
        ),
      }),
    );
    advance(200);

    const plaJob = addJob('pla', { filaments: [WHITE_PLA] });
    const petgJob = addJob('petg', { filaments: [WHITE_PETG] });
    advance(200);
    queue.release(plaJob.id);
    queue.release(petgJob.id);

    // Move white PLA from slot 0 to slot 2; slot 3 (PETG) is unchanged.
    send(
      statusReport({
        ams: amsWith(
          [
            { id: '2', tray_type: 'PLA', tray_color: 'FFFFFFFF', tray_info_idx: 'GFA00', state: 11 },
            { id: '3', tray_type: 'PETG', tray_color: 'FFFFFFFF', tray_info_idx: 'GFG03', state: 11 },
          ],
          'c',
        ),
      }),
    );
    advance(200);

    expect(queue.job(plaJob.id)).toMatchObject({
      onHold: true,
      preflight: 'passed',
      printMapping: SLOT_2,
      holdReason: 'mapping_changed',
    });
    expect(queue.job(petgJob.id)).toMatchObject({ onHold: false, preflight: 'passed', holdReason: null });
  });

  it('waits while the inputs are in flux (a slot being read), so a re-read takes no release back', () => {
    let reading = false;
    setup({ inFlux: () => reading });
    queue.setPlateType('textured_plate');
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(200);
    const job = addJob('pla', { filaments: [WHITE_PLA] });
    advance(200);
    queue.release(job.id);

    // `ams_get_rfid` on slot 0: the AMS reports the slot without its filament for about 20 s.
    reading = true;
    send(statusReport({ ams: amsWith([{ id: '0', state: 5 }], '1') }));
    advance(200);
    send(statusReport({ ams: amsWith([{ id: '0', state: 21 }], '1') }));
    advance(1_000);
    expect(queue.job(job.id)).toMatchObject({ onHold: false, preflight: 'passed' });

    // Read again with the same values: nothing to decide, the release stands.
    reading = false;
    send(statusReport());
    advance(200);
    expect(queue.job(job.id)).toMatchObject({ onHold: false, preflight: 'passed' });

    // A real change after the read is still decided.
    send(
      statusReport({
        ams: amsWith(
          [{ id: '0', tray_type: 'PETG', tray_color: 'FFFFFFFF', tray_info_idx: 'GFG03', state: 11 }],
          '1',
        ),
      }),
    );
    advance(200);
    expect(queue.job(job.id)).toMatchObject({ onHold: true });
  });

  it('re-checks when nozzle, external spool, filament id or printer model changes, and ignores unrelated status updates', () => {
    setup();
    queue.setPlateType('textured_plate');
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(200);

    const job = addJob('part');
    advance(200);
    const firstCheckedAt = queue.job(job.id).preflightResult?.checked_at;
    expect(firstCheckedAt).toBeDefined();

    // Unrelated report changes (temperature, progress, door, usb stick, remain): no re-check.
    advance(2_000);
    send(
      statusReport({
        nozzle_temper: 215,
        bed_temper: 60,
        gcode_state: 'RUNNING',
        mc_percent: 42,
        sdcard: false,
        ams: amsWith(
          [
            {
              id: '0',
              tray_type: 'PLA',
              tray_color: 'FFFFFFFF',
              tray_info_idx: 'GFA00',
              tag_uid: '0102030400000100',
              remain: 55,
              state: 11,
            },
          ],
          '1',
        ),
      }),
    );
    advance(500);
    expect(queue.job(job.id).preflightResult?.checked_at).toBe(firstCheckedAt);

    // Nozzle changes to 0.6 -> re-checks and blocks.
    advance(1_000);
    send(statusReport({ nozzle_diameter: 0.6 }));
    advance(200);
    expect(queue.job(job.id)).toMatchObject({ preflight: 'blocked' });
    expect(queue.job(job.id).preflightResult?.blockers.map((b) => b.code)).toEqual(['nozzle_mismatch']);
    const afterNozzle = queue.job(job.id).preflightResult?.checked_at;
    expect(afterNozzle).not.toBe(firstCheckedAt);

    // Nozzle back to 0.4 + filament_id changes -> re-checks and passes.
    advance(1_000);
    send(
      statusReport({
        nozzle_diameter: 0.4,
        ams: amsWith(
          [{ id: '0', tray_type: 'PLA', tray_color: 'FFFFFFFF', tray_info_idx: 'GFA99', state: 11 }],
          '1',
        ),
      }),
    );
    advance(200);
    expect(queue.job(job.id).preflight).toBe('passed');
    const afterFilamentId = queue.job(job.id).preflightResult?.checked_at;
    expect(afterFilamentId).not.toBe(afterNozzle);

    // External spool loaded -> re-checks (fingerprint includes external spool present/material/colour/filament_id).
    advance(1_000);
    send(
      statusReport({
        ams: amsWith([], '0'),
        vir_slot: [{ id: '255', tray_type: 'PLA', tray_color: 'FFFFFFFF', tray_info_idx: 'GFL99' }],
        device: { extruder: { info: [{ snow: 0xff00 }] } },
      }),
    );
    advance(200);
    expect(queue.job(job.id)).toMatchObject({
      preflight: 'passed',
      printMapping: { use_ams: false, ams_mapping: [-1], ams_mapping2: [{ ams_id: 255, slot_id: 0 }] },
    });
  });

  it('never revokes releases when the printer disconnects or goes stale, and re-checks when it comes back in sight', () => {
    setup();
    queue.setPlateType('textured_plate');
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(200);

    const job = addJob('keep-released');
    advance(200);
    queue.release(job.id);
    const checkedBeforeOutage = queue.job(job.id).preflightResult?.checked_at;
    expect(queue.job(job.id)).toMatchObject({ onHold: false, preflight: 'passed' });

    // Disconnect: changing the plate type while offline must not run pre-flight or revoke the release.
    advance(1_000);
    disconnect();
    queue.setPlateType('cool_plate');
    advance(1_000);
    expect(queue.job(job.id)).toMatchObject({ onHold: false, preflight: 'passed' });
    expect(queue.job(job.id).preflightResult?.checked_at).toBe(checkedBeforeOutage);

    // Restore plate type and reconnect: coming back in sight triggers a re-check even though the fingerprint matches.
    queue.setPlateType('textured_plate');
    advance(1_000);
    connect();
    // Partial report without gcode_state: still not in sight.
    send({ print: { command: 'push_status', nozzle_temper: 25 } });
    advance(500);
    expect(queue.job(job.id).preflightResult?.checked_at).toBe(checkedBeforeOutage);

    // Full report brings printer back in sight -> re-checks and keeps the job released.
    send(statusReport());
    advance(200);
    const checkedAfterReconnect = queue.job(job.id).preflightResult?.checked_at;
    expect(checkedAfterReconnect).not.toBe(checkedBeforeOutage);
    expect(queue.job(job.id)).toMatchObject({ onHold: false, preflight: 'passed' });

    // Silent half-open connection (> REPORT_STALE_MS without a report): plate change must NOT run pre-flight.
    advance(REPORT_STALE_MS + 1_000);
    queue.setPlateType('cool_plate');
    advance(500);
    expect(queue.job(job.id)).toMatchObject({ onHold: false, preflight: 'passed' });
    expect(queue.job(job.id).preflightResult?.checked_at).toBe(checkedAfterReconnect);

    // Next fresh report arrives after the silent gap -> printer back in sight, now detects plate mismatch!
    send(statusReport());
    advance(200);
    expect(queue.job(job.id)).toMatchObject({ onHold: true, preflight: 'blocked' });
    expect(queue.job(job.id).preflightResult?.blockers.map((b) => b.code)).toEqual(['plate_type_mismatch']);
  });

  it('coalesces a burst of changes into one re-check and never touches active or ended jobs', () => {
    setup();
    queue.setPlateType('textured_plate');
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(200);

    const active = addJob('printing');
    const waiting = addJob('waiting');
    advance(200);
    queue.release(active.id);
    queue.confirmPlate();
    queue.beginStart();
    expect(queue.job(active.id).status).toBe('UPLOADING');
    const activeBefore = queue.job(active.id);

    // Rapid plate toggles settle on eng_plate after a single trailing debounce.
    const checkedAtBefore = queue.job(waiting.id).preflightResult?.checked_at;
    advance(1_000);
    queue.setPlateType('cool_plate');
    advance(100);
    queue.setPlateType('eng_plate');
    advance(150);
    expect(queue.job(waiting.id).preflightResult?.checked_at).toBe(checkedAtBefore);

    advance(50);
    expect(queue.job(waiting.id).preflightResult?.blockers).toEqual([
      { code: 'plate_type_mismatch', scope: 'job', expected: 'textured_plate', actual: 'eng_plate' },
    ]);
    expect(queue.job(active.id)).toEqual(activeBefore);

    // Reverting to the last checked fingerprint before the debounce fires cancels the pending re-check.
    const afterEng = queue.job(waiting.id).preflightResult?.checked_at;
    advance(1_000);
    queue.setPlateType('cool_plate');
    advance(100);
    queue.setPlateType('eng_plate');
    advance(500);
    expect(queue.job(waiting.id).preflightResult?.checked_at).toBe(afterEng);
  });

  it('checks newly queued pending jobs while the printer is in sight without re-checking already-checked jobs', () => {
    setup();
    queue.setPlateType('textured_plate');
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(200);

    const first = addJob('first');
    advance(200);
    const firstCheckedAt = queue.job(first.id).preflightResult?.checked_at;
    expect(queue.job(first.id).preflight).toBe('passed');

    advance(2_000);
    const second = addJob('second');
    expect(queue.job(second.id).preflight).toBe('pending');
    advance(200);

    expect(queue.job(second.id)).toMatchObject({ onHold: true, preflight: 'passed', printMapping: SLOT_0 });
    expect(queue.job(first.id).preflightResult?.checked_at).toBe(firstCheckedAt);
  });

  it('reads no ended job row: a re-check with 300 ended jobs fetches only the open ones', () => {
    setup();
    db.run(
      `INSERT INTO jobs (filename, file_path, plate, status, created_at, updated_at, finished_at)
       WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
       SELECT 'old.gcode.3mf', 'files/old.gcode.3mf', 1, 'COMPLETED', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z',
              '2026-12-01T10:00:00Z' FROM n`,
    );
    queue.setPlateType('textured_plate');
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(200);

    const all = db.all.bind(db);
    let fetched = 0;
    db.all = ((sql: string, ...params: never[]) => {
      const rows = all(sql, ...params);
      fetched += rows.length;
      return rows;
    }) as Database['all'];
    const job = addJob('fresh');
    advance(200);

    expect(queue.job(job.id)).toMatchObject({ preflight: 'passed' });
    // The queued job a few times over (the check, the lists, the decision) – never the 300 ended ones.
    expect(fetched).toBeLessThan(50);
  });

  it('checks every queued job when the inputs changed unheard while a run for pending jobs waited', () => {
    const { log } = setup({ startRechecker: false });
    // Without the store the re-checker hears only the queue, like the simulation.
    rechecker = createPreflightRechecker({ queue, printer, log, nowMs: () => nowMs, debounceMs: 200 });
    queue.setPlateType('textured_plate');
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(200);

    const first = addJob('first');
    advance(200);
    expect(queue.job(first.id).preflight).toBe('passed');

    advance(1_000);
    const second = addJob('second');
    advance(100);
    // The nozzle changes in the store without notifying the queue or the re-checker.
    store.handle({
      type: 'message',
      at: isoNow(new Date(nowMs)),
      payload: statusReport({ nozzle_diameter: 0.6 }),
    });
    advance(100);

    for (const job of [first, second]) {
      expect(queue.job(job.id).preflight).toBe('blocked');
      expect(queue.job(job.id).preflightResult?.blockers.map((b) => b.code)).toEqual(['nozzle_mismatch']);
    }
  });

  it('tracks spool pull and Bambu RFID read in the real P2S slot-insert recording', () => {
    // Waits while a slot is read, as src/index.ts wires it: the pre-flight itself blocks during a read
    // (`ams_reading`), and a re-check then would put a released job back on hold.
    setup({
      debounceMs: 50,
      inFlux: () =>
        store
          .state()
          .status?.slots.some(
            (slot) => slot.reading === true || (slot.state !== null && TRAY_READ_STATES.has(slot.state)),
          ) ?? false,
    });
    queue.setPlateType('textured_plate');
    const petgJob = addJob('petg-part', { filaments: [WHITE_PETG] });

    const lines = readRecording(recordingFile('slot-insert')).filter((l) => l.topic.endsWith('/report'));
    connect();
    send(P2S_VERSION);

    const seenStates: string[] = [];
    for (const line of lines) {
      // Replay at current simulated wall-clock time so reportIsFresh stays true, matching replay.ts.
      nowMs += 1_000;
      monoMs += 1_000;
      send(line.payload);
      vi.advanceTimersByTime(100);
      const state = queue.job(petgJob.id).preflight;
      if (seenStates.at(-1) !== state) seenStates.push(state);
    }

    // Slot 3 starts with white PETG (passed), gets pulled (blocked), then re-inserted and RFID-read (passed again).
    expect(seenStates).toEqual(['passed', 'blocked', 'passed']);
    expect(queue.job(petgJob.id)).toMatchObject({
      onHold: true,
      preflight: 'passed',
      printMapping: { use_ams: true, ams_mapping: [3], ams_mapping2: [{ ams_id: 0, slot_id: 3 }] },
    });
  });

  it('stops cleanly on close and logs database errors once per streak without crashing', () => {
    const { log, lines } = setup({ startRechecker: false });
    let fail = true;
    const flakyQueue: QueueService = {
      ...queue,
      recheckQueued: (check, options) => {
        if (fail) throw new Error('database is locked');
        return queue.recheckQueued(check, options);
      },
    };
    rechecker = createPreflightRechecker({
      queue: flakyQueue,
      printer,
      store,
      log,
      nowMs: () => nowMs,
      debounceMs: 50,
    });
    queue.setPlateType('textured_plate');
    const job = addJob('resilient');
    connect();
    send(P2S_VERSION);
    send(statusReport());
    advance(50);

    // A second failure logs no duplicate error.
    send(statusReport({ nozzle_diameter: 0.6 }));
    advance(50);
    expect(lines.filter((line) => line.level === 'error')).toHaveLength(1);

    // Recovers once the queue succeeds again.
    fail = false;
    send(statusReport({ nozzle_diameter: 0.4 }));
    advance(50);
    expect(queue.job(job.id).preflight).toBe('passed');

    // After close, further changes trigger nothing.
    const checkedBeforeClose = queue.job(job.id).preflightResult?.checked_at;
    rechecker.close();
    advance(1_000);
    queue.setPlateType('cool_plate');
    advance(500);
    expect(queue.job(job.id).preflightResult?.checked_at).toBe(checkedBeforeClose);
  });

  it('works with silentLogger and resolves settled() once the pending timer finishes', async () => {
    setup({ startRechecker: false });
    rechecker = createPreflightRechecker({
      queue,
      printer,
      store,
      log: silentLogger,
      nowMs: () => nowMs,
      debounceMs: 100,
    });
    queue.setPlateType('textured_plate');
    const job = addJob('settle');
    connect();
    send(P2S_VERSION);
    send(statusReport());

    let done = false;
    const wait = rechecker.settled().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    advance(100);
    await wait;
    expect(done).toBe(true);
    expect(queue.job(job.id).preflight).toBe('passed');
  });
});

describe("the spools' remaining weight in the re-check (to-do preflight-spool-remaining)", () => {
  it('re-checks on a change of the copy, warns when a slot has less than the job takes, and keeps the release', () => {
    let left: SpoolRemainingInfo[] = [];
    const listeners = new Set<() => void>();
    const changed = (grams: number | null) => {
      left = grams === null ? [] : [{ target: { kind: 'ams', unit: 0, slot: 0 }, remaining_grams: grams }];
      for (const listener of listeners) listener();
    };
    setup({
      spools: () => left,
      spoolChanges: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    queue.setPlateType('textured_plate');
    const released = addJob('released'); // 12 g of white PLA
    queue.setPreflight(released.id, 'passed', SLOT_0);
    queue.release(released.id);
    const held = addJob('held');
    connect();
    send(statusReport());
    send(P2S_VERSION);
    advance(200);
    // A third-party spool without a weight in the copy: unknown, no warning.
    expect(queue.job(held.id).preflightResult?.warnings).toEqual([]);

    // A booking leaves 10 g on the spool: no printer report tells of it, the copy does.
    changed(10);
    advance(200);
    const warned = queue.job(held.id).preflightResult;
    expect(warned?.warnings).toEqual([
      {
        code: 'low_filament',
        scope: 'job',
        target: { kind: 'ams', unit: 0, slot: 0 },
        required_grams: 12,
        remaining_grams: 10,
        estimated: false,
      },
    ]);
    expect(queue.job(held.id)).toMatchObject({ onHold: true, preflight: 'passed' });
    // A warning, never a blocker: the released job stays released (to-do released-job-new-warning is open).
    expect(queue.job(released.id)).toMatchObject({ onHold: false, preflight: 'passed', holdReason: null });
    expect(queue.job(released.id).preflightResult?.warnings.map((w) => w.code)).toEqual(['low_filament']);

    // A few grams less: the result follows, what a release applies to does not change.
    nowMs += 1_000;
    changed(8);
    advance(200);
    const drifted = queue.job(held.id).preflightResult;
    expect(drifted?.warnings[0]).toMatchObject({ code: 'low_filament', remaining_grams: 8 });
    expect(drifted?.checked_at).not.toBe(warned?.checked_at);
    expect(preflightFingerprint(drifted ?? null)).toBe(preflightFingerprint(warned ?? null));

    // Weighed again with enough left: the warning goes.
    changed(400);
    advance(200);
    expect(queue.job(held.id).preflightResult?.warnings).toEqual([]);
  });
});
