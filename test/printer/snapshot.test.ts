import { describe, expect, it } from 'vitest';
import { simulatedReading } from '../../src/adapters/printer/simulation.ts';
import { createHmsCatalogue } from '../../src/services/hms/catalogue.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { emptyReading, notConnectedSource } from '../../src/services/printer/source.ts';
import {
  PRINTER_SNAPSHOT_VERSION,
  PrinterSnapshotSchema,
  type PrinterSnapshot,
} from '../../src/shared/printer.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { HMS_READING, readingSource, TEST_TEXTS, testHmsFile } from '../hms/fixtures.ts';
import { as, testApp, testPrinter } from '../helpers.ts';

const plate = { state: 'occupied' as const, since: '2026-12-16T11:00:00Z', type: null };

describe('the printer snapshot', () => {
  it('puts version, time, source and the plate of the queue around the reading', () => {
    const service = createPrinterService({
      source: notConnectedSource(new Date('2026-12-16T10:00:00Z')),
      plate: () => plate,
      now: () => '2026-12-16T12:00:00Z',
    });

    const snapshot = service.snapshot();

    expect(PrinterSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(snapshot).toMatchObject({
      schema_version: PRINTER_SNAPSHOT_VERSION,
      generated_at: '2026-12-16T12:00:00Z',
      source: 'printer',
      plate,
    });
  });

  it('knows nothing about a printer it has no connection to, and says since when', () => {
    const reading = notConnectedSource(new Date('2026-12-16T10:00:00Z')).current();

    expect(reading).toEqual(emptyReading('2026-12-16T10:00:00Z'));
    expect(reading.connection).toEqual({
      reachable: false,
      since: '2026-12-16T10:00:00Z',
      last_report_at: null,
    });
    expect(reading.state).toBe('unknown');
    expect(reading.job).toBeNull();
    expect(reading.temperatures.nozzle).toEqual({ current: null, target: null });
    expect([reading.usb_stick, reading.door_open, reading.firmware.printer]).toEqual([null, null, null]);
  });

  it('refuses values the contract does not allow', () => {
    const valid = testPrinter().snapshot();
    const broken = (change: (snapshot: PrinterSnapshot) => void) => {
      const copy = structuredClone(valid);
      change(copy);
      return PrinterSnapshotSchema.safeParse(copy).success;
    };

    expect(broken(() => undefined)).toBe(true);
    expect(broken((s) => Object.assign(s, { state: 'RUNNING' }))).toBe(false);
    expect(broken((s) => Object.assign(s, { schema_version: PRINTER_SNAPSHOT_VERSION + 1 }))).toBe(false);
    expect(broken((s) => Object.assign(s.ams[0]?.trays[0] ?? {}, { color_hex: 'FFAA00FF' }))).toBe(false);
    expect(broken((s) => Object.assign(s.ams[0]?.trays[0] ?? {}, { color_hex: '#ffaa00' }))).toBe(false);
    expect(broken((s) => Object.assign(s.ams[0]?.trays[0] ?? {}, { color_hex: '#FFAA0080' }))).toBe(true);
    expect(broken((s) => Object.assign(s.ams[0]?.trays[0] ?? {}, { remain_percent: -1 }))).toBe(false);
    expect(broken((s) => Object.assign(s.plate, { state: 'empty' }))).toBe(false);
    expect(broken((s) => Object.assign(s.plate, { type: 'textured_plate' }))).toBe(true);
    expect(broken((s) => Object.assign(s.plate, { type: 'unknown_plate' }))).toBe(false);
  });
});

describe('GET /api/printer', () => {
  it('answers with the snapshot of the simulated printer', async () => {
    const res = await testApp().request('/api/printer', { headers: as() });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(PrinterSnapshotSchema.parse(body)).toMatchObject({
      schema_version: PRINTER_SNAPSHOT_VERSION,
      source: 'simulation',
      state: 'idle',
      connection: { reachable: true },
      plate: { state: 'unknown', type: null },
    });
  });

  it("is open to the touch panel and to the slicer (the page in OrcaSlicer's Device tab)", async () => {
    const app = testApp();

    expect((await app.request('/api/printer', { headers: as('panel') })).status).toBe(200);
    expect((await app.request('/api/printer', { headers: as('slicer') })).status).toBe(200);
  });

  it('is described in the OpenAPI document with its schema', async () => {
    const res = await testApp().request('/api/openapi.json', { headers: as() });
    const doc = (await res.json()) as {
      paths: Record<string, Record<string, { 'x-roles'?: string[]; tags?: string[] }>>;
      components: { schemas: Record<string, unknown> };
    };

    expect(doc.paths['/api/printer']?.get).toMatchObject({
      'x-roles': ['admin', 'panel', 'slicer'],
      tags: ['Printer'],
    });
    // A schema that may be null (the job, the external spool, the plate type) is written out where it is used.
    for (const name of [
      'PrinterSnapshot',
      'PrinterConnection',
      'Temperature',
      'AmsUnit',
      'AmsTray',
      'Plate',
      'HmsMessage',
    ]) {
      expect(doc.components.schemas, name).toHaveProperty(name);
    }
    const plateSchema = doc.components.schemas.Plate as {
      properties: { type: { enum?: unknown[] } };
    };
    expect(plateSchema.properties.type.enum).toEqual([
      'cool_plate',
      'eng_plate',
      'hot_plate',
      'textured_plate',
      'textured_cool_plate',
      'supertack_plate',
      null,
    ]);
  });
});

describe('the texts of the printer codes in the snapshot (AP-43)', () => {
  const service = (defaultLanguage: 'en' | 'de' = 'en') =>
    createPrinterService({
      source: readingSource(HMS_READING),
      plate: () => plate,
      now: () => '2026-12-18T12:00:00Z',
      hms: createHmsCatalogue(testHmsFile()),
      defaultLanguage,
    });

  it('gives every HMS entry its text in the language asked for, and null where there is none', () => {
    const snapshot = service().snapshot('de');

    expect(PrinterSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.hms).toEqual([
      { code: '0300-9600-0003-0001', severity: 'common', message: TEST_TEXTS.door.de },
      // No German text in the catalogue: the English one.
      { code: '07FF-2000-0002-0002', severity: 'serious', message: TEST_TEXTS.externalEmpty.en },
      // Unknown: the code alone.
      { code: '0C00-0300-0002-0001', severity: 'serious', message: null },
    ]);
    expect(service().snapshot('en').hms?.[0]?.message).toBe(TEST_TEXTS.door.en);
  });

  it('says what print_error means, next to the code, which stays as it was', () => {
    const snapshot = service().snapshot('de');

    expect(snapshot.print_error).toBe(83_918_929);
    expect(snapshot.print_error_message).toBe(TEST_TEXTS.wrongPlate.de);
  });

  it('takes the default language of the instance when none is asked for', () => {
    expect(service('de').snapshot().print_error_message).toBe(TEST_TEXTS.wrongPlate.de);
    expect(service('en').snapshot().print_error_message).toBe(TEST_TEXTS.wrongPlate.en);
  });

  it('has an empty list and no print_error text when the printer reports neither', () => {
    const quiet = createPrinterService({ source: readingSource(), plate: () => plate });

    expect(quiet.snapshot()).toMatchObject({ hms: [], print_error_message: null });
    expect(quiet.snapshot().print_error ?? null).toBeNull();
    // The simulation reports no HMS list at all.
    expect(testPrinter().snapshot()).toMatchObject({ hms: [], print_error_message: null });
  });

  it('knows our own texts of the codes confirmed on the P2S without a catalogue file', () => {
    const own = createPrinterService({
      source: readingSource({ print_error: 50_348_044 }),
      plate: () => plate,
    });

    expect(own.snapshot('de').print_error_message).toBe(API_MESSAGES.de.hms.printErrors['0300400C']);
  });

  it('answers GET /api/printer in the language of Accept-Language, else the default of the instance', async () => {
    const app = (defaultLanguage: 'en' | 'de') =>
      testApp({ defaultLanguage }, undefined, service(defaultLanguage));
    const read = async (res: Response) => PrinterSnapshotSchema.parse(await res.json());

    const german = await read(
      await app('en').request('/api/printer', { headers: as('admin', { 'Accept-Language': 'de-DE' }) }),
    );
    const plain = await read(await app('en').request('/api/printer', { headers: as('panel') }));
    const germanInstance = await read(await app('de').request('/api/printer', { headers: as('slicer') }));

    expect(german.hms?.[0]?.message).toBe(TEST_TEXTS.door.de);
    expect(german.print_error_message).toBe(TEST_TEXTS.wrongPlate.de);
    expect(plain.hms?.[0]?.message).toBe(TEST_TEXTS.door.en);
    expect(germanInstance.print_error_message).toBe(TEST_TEXTS.wrongPlate.de);
  });
});

describe('the OrcaSlicer preset per slot in the snapshot (AP-37)', () => {
  // The simulated AMS: slots 0–2 occupied, slot 3 empty; the external holder empty.
  const reading = simulatedReading(Date.parse('2026-12-18T10:00:00Z'), 0);
  const source = { kind: 'printer' as const, current: () => structuredClone(reading) };
  const names: Record<string, string> = {
    '0/0': 'Bambu PLA Basic @BBL P2S',
    '0/1': 'eSUN PETG @BBL P2S',
    '0/3': 'A spool that left',
    '255/254': 'Generic PLA @BBL P2S',
  };
  const lookup = () => (amsId: number, trayId: number) => names[`${amsId}/${trayId}`] ?? null;

  it('names the preset of the assigned spool per tray, next to filament_id, and none for an empty position', () => {
    const snapshot = createPrinterService({ source, plate: () => plate, slicerPresets: lookup }).snapshot();

    expect(PrinterSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.ams[0]?.trays.map((tray) => [tray.present, tray.slicer_preset])).toEqual([
      [true, 'Bambu PLA Basic @BBL P2S'],
      [true, 'eSUN PETG @BBL P2S'],
      [true, null],
      [false, null], // the lookup names one, but the position is empty
    ]);
    expect(snapshot.external_spool).toMatchObject({ present: false, slicer_preset: null });
  });

  it('names the external holder while its presence is unknown: it has no sensor', () => {
    const unknown = { ...reading, external_spool: { ...reading.external_spool!, present: null } };
    const snapshot = createPrinterService({
      source: { kind: 'printer', current: () => unknown },
      plate: () => plate,
      slicerPresets: lookup,
    }).snapshot();
    expect(snapshot.external_spool?.slicer_preset).toBe('Generic PLA @BBL P2S');
  });

  it('adds nothing but the name: every other field of a tray is the reading’s', () => {
    const snapshot = createPrinterService({ source, plate: () => plate, slicerPresets: lookup }).snapshot();
    const tray = snapshot.ams[0]?.trays[0];
    const { slicer_preset, ...rest } = tray!;
    expect(slicer_preset).toBe('Bambu PLA Basic @BBL P2S');
    expect(rest).toEqual(reading.ams[0]?.trays[0]);
  });

  it('names none without the slot assignment', () => {
    const snapshot = createPrinterService({ source, plate: () => plate }).snapshot();
    expect(snapshot.ams[0]?.trays.every((tray) => tray.slicer_preset === null)).toBe(true);
    expect(snapshot.external_spool?.slicer_preset).toBeNull();
  });
});
