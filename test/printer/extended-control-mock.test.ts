import { describe, expect, it } from 'vitest';
import { MOCK_FILAMENT_TIMELINE } from '../../src/adapters/printer/control-mock-extended.ts';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createPrinterSimulation, SIMULATION_TIMELINE as T } from '../../src/adapters/printer/simulation.ts';
import { silentLogger } from '../../src/lib/log.ts';
import type { PlateView } from '../../src/services/printer/control.ts';

// The extended control of the simulated printer (`MOCK_HARDWARE=true`): the real rules, plausible answers, and their
// effect on the simulated reading over time.

const START = Date.parse('2026-12-18T12:00:00Z');

function mock(options: { queueActive?: () => boolean; plate?: PlateView } = {}) {
  let elapsed = 0;
  let plate: PlateView = options.plate ?? { state: 'clear', type: 'textured_plate' };
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation({ now: () => new Date(START + elapsed) }),
    plate: () => plate,
    log: silentLogger,
    now: () => new Date(START + elapsed).toISOString(),
    nowMs: () => START + elapsed,
    queueActive: options.queueActive ?? (() => false),
  });
  return {
    ...simulated,
    reading: () => simulated.source.current(),
    /** Seconds since the simulation started (its cycle: idle until 60 s, then a print). */
    at: (seconds: number) => {
      elapsed = seconds * 1000;
    },
    setPlate: (next: PlateView) => {
      plate = next;
    },
  };
}

describe('temperatures in the simulation', () => {
  it('take the target at once and approach it over time, and cool when switched off', async () => {
    const m = mock();
    m.at(1);
    expect(await m.control.setTemperature('nozzle', 220)).toEqual({
      heater: 'nozzle',
      target: 220,
      confirmed_at: '2026-12-18T12:00:01.000Z',
    });
    expect(m.reading().temperatures.nozzle).toEqual({ current: 22, target: 220 });
    m.at(16);
    const after15 = m.reading().temperatures.nozzle.current ?? 0;
    expect(after15).toBeGreaterThan(140);
    expect(after15).toBeLessThan(160);
    m.at(46);
    expect(m.reading().temperatures.nozzle.current).toBeGreaterThan(205);

    await m.control.setTemperature('nozzle', 0);
    m.at(56);
    const cooling = m.reading().temperatures.nozzle;
    expect(cooling.target).toBe(0);
    expect(cooling.current).toBeLessThan(160);
    expect(cooling.current).toBeGreaterThan(22);
  });

  it('give way to the simulated print, which sets its own heaters, and refuse during it', async () => {
    const m = mock();
    m.at(10);
    await m.control.setTemperature('bed', 100);
    expect(m.reading().temperatures.bed.target).toBe(100);
    m.at(T.preparing / 1000 + 1);
    expect(m.reading().state).toBe('preparing');
    expect(m.reading().temperatures.bed.target).toBe(55);
    await expect(m.control.setTemperature('bed', 60)).rejects.toMatchObject({ status: 409 });
    // The print's end does not bring the old target back.
    m.at(T.finished / 1000 + 5);
    expect(m.reading().state).toBe('finished');
    expect(m.reading().temperatures.bed.target).toBe(0);
    await expect(m.control.setTemperature('bed', 111)).rejects.toMatchObject({ status: 400 });
  });
});

describe('fans and the airduct in the simulation', () => {
  it('keep what was set and answer in the printer’s steps, a fan also during a print', async () => {
    const m = mock();
    m.at(1);
    expect(await m.control.setFan('part', 50)).toMatchObject({
      fan: 'part',
      percent: 50,
      reported_percent: 53,
    });
    expect(m.extended.fans()).toEqual({ part: 50, aux: 0 });
    expect(await m.control.setAirduct('heating')).toMatchObject({ mode: 'heating' });
    expect(m.extended.airduct()).toBe('heating');
    m.at(T.printing / 1000 + 5);
    expect(await m.control.setFan('aux', 100)).toMatchObject({ reported_percent: 100 });
    await expect(m.control.setAirduct('cooling')).rejects.toMatchObject({ status: 409 });
  });
});

describe('moves, homing and a G-code line in the simulation', () => {
  it('are answered as sent, never as done, and only over a clear plate', async () => {
    const m = mock({ plate: { state: 'occupied', type: 'textured_plate' } });
    m.at(1);
    await expect(m.control.home()).rejects.toMatchObject({ status: 409 });
    await expect(m.control.sendGcodeLine('M400')).rejects.toMatchObject({ status: 409 });
    m.setPlate({ state: 'clear', type: 'textured_plate' });
    expect(await m.control.moveAxis('y', -5)).toEqual({
      status: 'sent',
      command: 'move',
      sent_at: '2026-12-18T12:00:01.000Z',
      printer_reply: 'success',
    });
    expect(await m.control.home()).toMatchObject({ status: 'sent', command: 'home' });
    expect(await m.control.sendGcodeLine('M400')).toMatchObject({ status: 'sent', command: 'gcode_line' });
    await expect(m.control.sendGcodeLine('M400\nG28')).rejects.toMatchObject({ status: 400 });
    await expect(m.control.moveAxis('x', 11)).rejects.toMatchObject({ status: 400 });
  });
});

describe('loading and unloading a slot in the simulation', () => {
  it('walks a load through the recorded AMS states and holds the other commands meanwhile', async () => {
    const m = mock();
    m.at(1);
    const third = MOCK_FILAMENT_TIMELINE.loadMs / 3000;
    // Slot 1 holds the simulation's third-party PETG: the mock gives it the PETG range, 230–260 °C.
    expect(await m.control.loadFilament({ amsId: 0, trayId: 1 })).toEqual({
      status: 'started',
      action: 'load',
      ams_id: 0,
      tray_id: 1,
      started_at: '2026-12-18T12:00:01.000Z',
    });
    expect(m.extended.amsStatus()).toBe(261);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(false);
    expect(m.control.busy()).toBe(true);
    await expect(m.control.checkSlotFeed({ amsId: 0, trayId: 0 })).rejects.toMatchObject({ status: 409 });
    await expect(m.control.setTemperature('nozzle', 200)).rejects.toMatchObject({ status: 409 });
    await expect(m.control.unloadFilament()).rejects.toMatchObject({ status: 409 });

    m.at(1 + third);
    expect(m.extended.amsStatus()).toBe(262);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(true);
    m.at(1 + 2 * third);
    expect(m.extended.amsStatus()).toBe(263);
    m.at(1 + 3 * third);
    expect(m.extended.amsStatus()).toBe(768);
    expect(m.control.busy()).toBe(false);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(true);
    // The slot assignment sees the loaded slot as the real AMS shows one: state 27 with its hall bit.
    expect(m.slots()?.slots.find((slot) => slot.tray_id === 1)).toMatchObject({ state: 27, hall_out: true });

    // Loaded: another load is refused, an unload walks back.
    await expect(m.control.loadFilament({ amsId: 0, trayId: 0 })).rejects.toMatchObject({ status: 409 });
    expect(await m.control.unloadFilament()).toMatchObject({ action: 'unload', ams_id: 0, tray_id: 1 });
    expect(m.extended.amsStatus()).toBe(258);
    const unloadThird = MOCK_FILAMENT_TIMELINE.unloadMs / 3000;
    m.at(1 + 3 * third + unloadThird);
    expect(m.extended.amsStatus()).toBe(259);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(true);
    m.at(1 + 3 * third + 2 * unloadThird);
    expect(m.extended.amsStatus()).toBe(260);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(false);
    m.at(1 + 3 * third + 3 * unloadThird);
    expect(m.extended.amsStatus()).toBe(0);
    expect(m.control.busy()).toBe(false);
  });

  it('refuses what the real control refuses', async () => {
    const m = mock();
    m.at(1);
    await expect(m.control.loadFilament({ amsId: 255, trayId: 254 })).rejects.toMatchObject({ status: 400 });
    await expect(m.control.loadFilament({ amsId: 0, trayId: 3 })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('no spool') as unknown,
    });
    await expect(m.control.unloadFilament()).rejects.toMatchObject({ status: 409 });
    m.at(T.printing / 1000 + 5);
    await expect(m.control.loadFilament({ amsId: 0, trayId: 1 })).rejects.toMatchObject({ status: 409 });
  });

  it('refuses while the queue has a job under way, and refuses always when it is not told about the queue', async () => {
    let active = true;
    const m = mock({ queueActive: () => active });
    m.at(1);
    await expect(m.control.loadFilament({ amsId: 0, trayId: 1 })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('job of the queue') as unknown,
    });
    active = false;
    await expect(m.control.loadFilament({ amsId: 0, trayId: 1 })).resolves.toMatchObject({
      status: 'started',
    });

    const unwired = createSimulatedPrinterControl({
      source: createPrinterSimulation({ now: () => new Date(START + 1000) }),
      plate: () => ({ state: 'clear', type: null }),
      log: silentLogger,
    });
    await expect(unwired.control.home()).rejects.toMatchObject({ status: 409 });
  });

  it('keeps the print start back while a change runs', async () => {
    const m = mock();
    m.at(1);
    await m.control.loadFilament({ amsId: 0, trayId: 1 });
    await expect(
      m.control.startPrint(
        {
          fileName: 'cube.gcode.3mf',
          plate: 1,
          md5: '6C196557369032C6C4DD846594A41BD5',
          taskId: '700000007',
          file: {
            printer_model_id: 'N7',
            printer_model: null,
            nozzle_diameter: 0.4,
            plate_type: 'textured_plate',
            filaments: [],
          },
          releasedMapping: null,
        },
        () => undefined,
      ),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Another printer command') as unknown,
    });
  });
});
