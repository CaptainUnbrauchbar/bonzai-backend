import { describe, expect, it } from 'vitest';
import {
  createSimulatedExtendedControl,
  MOCK_CHANGE_NOZZLE_C,
  MOCK_FILAMENT_TIMELINE,
} from '../../src/adapters/printer/control-mock-extended.ts';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import {
  createPrinterSimulation,
  simulatedReading,
  SIMULATION_TIMELINE as T,
} from '../../src/adapters/printer/simulation.ts';
import type { AppError } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import type { PlateView } from '../../src/services/printer/control.ts';
import { HEAT_HOLD_MS } from '../../src/shared/control.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';

// The extended control of the simulated printer (`MOCK_HARDWARE=true`): the real rules, answers that take the
// printer's time and come late now and then, and their effect on the simulated reading over time.

const START = Date.parse('2026-12-18T12:00:00Z');

function mock(options: { queueActive?: () => boolean; plate?: PlateView; lateEvery?: number } = {}) {
  let elapsed = 0;
  let plate: PlateView = options.plate ?? { state: 'clear', type: 'textured_plate' };
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation({ now: () => new Date(START + elapsed) }),
    plate: () => plate,
    log: silentLogger,
    now: () => new Date(START + elapsed).toISOString(),
    nowMs: () => START + elapsed,
    // The mock's waits move the clock: an answer takes as long as the printer's.
    sleep: async (ms) => {
      elapsed += ms;
    },
    queueActive: options.queueActive ?? (() => false),
    controlLateEvery: options.lateEvery ?? 0,
  });
  return {
    ...simulated,
    reading: () => simulated.source.current(),
    /** Seconds since the simulation started (its cycle: idle until 60 s, then a print). */
    at: (seconds: number) => {
      elapsed = seconds * 1000;
    },
    /** Seconds since the start, the mock's waits included. */
    seconds: () => elapsed / 1000,
    setPlate: (next: PlateView) => {
      plate = next;
    },
  };
}

describe('temperatures in the simulation', () => {
  it('take the target with the next report, approach it over time, cool when switched off', async () => {
    const m = mock();
    m.at(1);
    expect(await m.control.setTemperature('nozzle', 220)).toEqual({
      heater: 'nozzle',
      target: 220,
      reported_target: 220,
      // About a second later, as the printer's next report.
      confirmed_at: '2026-12-18T12:00:02.000Z',
      off_at: '2026-12-18T12:30:02.000Z',
    });
    expect(m.reading().temperatures.nozzle).toEqual({ current: 22, target: 220 });
    m.at(17);
    const after15 = m.reading().temperatures.nozzle.current ?? 0;
    expect(after15).toBeGreaterThan(140);
    expect(after15).toBeLessThan(160);
    m.at(47);
    expect(m.reading().temperatures.nozzle.current).toBeGreaterThan(205);

    expect(await m.control.setTemperature('nozzle', 0)).toMatchObject({ off_at: null });
    m.at(58);
    const cooling = m.reading().temperatures.nozzle;
    expect(cooling.target).toBe(0);
    expect(cooling.current).toBeLessThan(160);
    expect(cooling.current).toBeGreaterThan(22);
  });

  it('heat only over a clear plate and fall back to 0 after the bridge’s limit', async () => {
    // The simulation prints every 8 minutes; an idle printer that stays idle shows the 30 minutes.
    let elapsed = 1000;
    let plate: PlateView = { state: 'occupied', type: 'textured_plate' };
    const idle = simulatedReading(START, 1000);
    const ext = createSimulatedExtendedControl({
      reading: () => ext.overlay(idle),
      slots: () => [],
      plate: () => plate,
      queueActive: () => false,
      otherBusy: () => false,
      log: silentLogger,
      now: () => new Date(START + elapsed).toISOString(),
      nowMs: () => START + elapsed,
      sleep: async (ms) => {
        elapsed += ms;
      },
      lateEvery: 0,
    });
    await expect(ext.control.setTemperature('bed', 60)).rejects.toMatchObject({ status: 409 });
    expect(await ext.control.setTemperature('bed', 0)).toMatchObject({ target: 0, off_at: null });
    plate = { state: 'clear', type: 'textured_plate' };
    const result = await ext.control.setTemperature('bed', 60);
    expect(result.off_at).toBe(new Date(START + elapsed + HEAT_HOLD_MS).toISOString());
    elapsed += HEAT_HOLD_MS - 1000;
    expect(ext.overlay(idle).temperatures.bed.target).toBe(60);
    elapsed += 1000;
    expect(ext.overlay(idle).temperatures.bed.target).toBe(0);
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

  it('confirm every sixth command too late, with the real control’s 504, and show it all the same', async () => {
    const m = mock({ lateEvery: 6 });
    m.at(1);
    for (let i = 0; i < 5; i += 1) await m.control.setTemperature('nozzle', 0);
    const before = m.seconds();
    const error = await m.control.setTemperature('nozzle', 200).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 504, code: 'timeout' });
    expect((error as AppError).text(API_MESSAGES.en)).toContain('went to the printer');
    // It waited the real limit, and the printer took the target late.
    expect(m.seconds() - before).toBe(10);
    expect(m.reading().temperatures.nozzle.target).toBe(200);
  });
});

describe('the fan and the air duct in the simulation', () => {
  it('answer the fan’s measured speed on its way, also during a print', async () => {
    const m = mock();
    m.at(1);
    // A second after the command the fan is on its way from 0 to 50 %.
    expect(await m.control.setFan('part', 50)).toMatchObject({
      fan: 'part',
      percent: 50,
      reported_percent: 10,
    });
    expect(m.reading().fans?.part_cooling_percent).toBe(10);
    m.at(m.seconds() + 4);
    expect(m.reading().fans?.part_cooling_percent).toBe(50);
    await expect(m.control.setFan('part', 55)).rejects.toMatchObject({ status: 400 });
    m.at(T.printing / 1000 + 5);
    expect(await m.control.setFan('part', 100)).toMatchObject({ percent: 100 });
  });

  it('start the air duct in mode 1, as every recording, named unknown, and switch it outside a print', async () => {
    const m = mock();
    m.at(1);
    expect(m.extended.airduct()).toBe(1);
    expect(m.reading().airduct_mode).toEqual({ code: 1, name: 'unknown' });
    expect(await m.control.setAirduct('cooling')).toMatchObject({ mode: 'cooling', mode_id: 0 });
    expect(m.reading().airduct_mode).toEqual({ code: 0, name: 'unknown' });
    m.at(T.printing / 1000 + 5);
    await expect(m.control.setAirduct('heating')).rejects.toMatchObject({ status: 409 });
  });
});

describe('a G-code line in the simulation', () => {
  it('is answered as sent with the printer’s success, never as done, only confirmed and over a clear plate', async () => {
    const m = mock({ plate: { state: 'occupied', type: 'textured_plate' } });
    m.at(1);
    await expect(m.control.sendGcodeLine('M400', true)).rejects.toMatchObject({ status: 409 });
    m.setPlate({ state: 'clear', type: 'textured_plate' });
    await expect(m.control.sendGcodeLine('M400', false)).rejects.toMatchObject({ status: 400 });
    expect(await m.control.sendGcodeLine('M400', true)).toEqual({
      status: 'sent',
      command: 'gcode_line',
      sent_at: '2026-12-18T12:00:01.000Z',
      printer_reply: 'success',
    });
    await expect(m.control.sendGcodeLine('M400\nG28', true)).rejects.toMatchObject({ status: 400 });
    // The allowlist as in the real control.
    await expect(m.control.sendGcodeLine('G28', true)).rejects.toMatchObject({ status: 400 });
    await expect(m.control.sendGcodeLine('M104 S200', true)).rejects.toMatchObject({ status: 400 });
  });
});

describe('loading and unloading a slot in the simulation', () => {
  it('walks a load through the recorded AMS states and holds the other commands meanwhile', async () => {
    const m = mock();
    m.at(1);
    await m.control.setTemperature('nozzle', 200);
    const third = MOCK_FILAMENT_TIMELINE.loadMs / 3000;
    // Slot 1 holds the simulation's third-party PETG: the mock gives it the PETG range, 230–260 °C. The change
    // begins about 2 s after the command, as in the recording.
    expect(await m.control.loadFilament({ amsId: 0, trayId: 1 })).toEqual({
      status: 'started',
      action: 'load',
      ams_id: 0,
      tray_id: 1,
      started_at: '2026-12-18T12:00:04.000Z',
    });
    const start = m.seconds();
    expect(m.extended.amsStatus()).toBe(261);
    // The printer sets the nozzle itself: 255 °C, the change temperature in the last third, 0 at the end.
    expect(m.reading().temperatures.nozzle.target).toBe(MOCK_CHANGE_NOZZLE_C);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(false);
    expect(m.control.busy()).toBe(true);
    await expect(m.control.checkSlotFeed({ amsId: 0, trayId: 0 })).rejects.toMatchObject({ status: 409 });
    await expect(m.control.setTemperature('nozzle', 200)).rejects.toMatchObject({ status: 409 });
    await expect(m.control.unloadFilament()).rejects.toMatchObject({ status: 409 });

    m.at(start + third);
    expect(m.extended.amsStatus()).toBe(262);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(true);
    m.at(start + 2 * third);
    expect(m.extended.amsStatus()).toBe(263);
    expect(m.reading().temperatures.nozzle.target).toBe(245);
    m.at(start + 3 * third);
    expect(m.extended.amsStatus()).toBe(768);
    expect(m.control.busy()).toBe(false);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(true);
    // The target set before the change does not come back.
    expect(m.reading().temperatures.nozzle.target).toBe(0);
    // The slot assignment sees the loaded slot as the real AMS shows one: state 27 with its hall bit.
    expect(m.slots()?.slots.find((slot) => slot.tray_id === 1)).toMatchObject({ state: 27, hall_out: true });

    // Loaded: another load is refused, an unload walks back.
    await expect(m.control.loadFilament({ amsId: 0, trayId: 0 })).rejects.toMatchObject({ status: 409 });
    expect(await m.control.unloadFilament()).toMatchObject({ action: 'unload', ams_id: 0, tray_id: 1 });
    const unloadStart = m.seconds();
    expect(m.extended.amsStatus()).toBe(258);
    const unloadThird = MOCK_FILAMENT_TIMELINE.unloadMs / 3000;
    m.at(unloadStart + unloadThird);
    expect(m.extended.amsStatus()).toBe(259);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(true);
    m.at(unloadStart + 2 * unloadThird);
    expect(m.extended.amsStatus()).toBe(260);
    expect(m.reading().ams[0]?.trays[1]?.in_use).toBe(false);
    m.at(unloadStart + 3 * unloadThird);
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
    await expect(unwired.control.sendGcodeLine('M400', true)).rejects.toMatchObject({ status: 409 });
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
