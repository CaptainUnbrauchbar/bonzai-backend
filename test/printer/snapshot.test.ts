import { describe, expect, it } from 'vitest';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { emptyReading, notConnectedSource } from '../../src/services/printer/source.ts';
import {
  PRINTER_SNAPSHOT_VERSION,
  PrinterSnapshotSchema,
  type PrinterSnapshot,
} from '../../src/shared/printer.ts';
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
