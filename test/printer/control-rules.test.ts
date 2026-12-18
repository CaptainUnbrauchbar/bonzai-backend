import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  fanStepOf,
  filamentChangeTemperature,
  partFanShows,
  reportedAirduct,
  reportedChange,
  reportedPartFan,
  requireAirductAllowed,
  requireFanAllowed,
  requireGcodeAllowed,
  requireLoadAllowed,
  requireTemperatureAllowed,
  requireUnloadAllowed,
  type ControlContext,
} from '../../src/services/printer/control-rules.ts';
import type { SlotDetail } from '../../src/services/printer/model.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { replay, stepAt } from './recordings.ts';

// The rules of the extended control (AP-42), table by table: for every command the states it is allowed in, and why
// it is refused otherwise.

const slot = (patch: Partial<SlotDetail> = {}): SlotDetail => ({
  ams_id: 0,
  tray_id: 1,
  state: 11,
  present: true,
  tray_type: 'PLA',
  tray_info_idx: 'GFL99',
  tray_color: 'FFFFFFFF',
  nozzle_temp_min: 190,
  nozzle_temp_max: 230,
  tray_uuid: null,
  tag_uid: null,
  cali_idx: -1,
  remain: null,
  bambu: false,
  in_use: false,
  reading: false,
  hall_out: false,
  ...patch,
});

/** An idle printer with nothing loaded, a clear plate, the airduct of the P2S. */
const idle: ControlContext = {
  state: 'idle',
  filamentChanging: false,
  busy: false,
  queueActive: false,
  plate: 'clear',
  feed: { kind: 'none' },
  slots: [slot()],
  airduct: { current: 1, modes: [0, 1] },
};
const ctx = (patch: Partial<ControlContext>): ControlContext => ({ ...idle, ...patch });

/** `null` when allowed, otherwise the status and the English text of the refusal. */
function outcome(call: () => unknown): { status: number; text: string } | null {
  try {
    call();
    return null;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { status: error.status, text: error.text(API_MESSAGES.en) };
  }
}

const ALLOWED = null;
const printing = ctx({ state: 'printing' });
const preparing = ctx({ state: 'preparing' });
const paused = ctx({ state: 'paused' });
const unknown = ctx({ state: 'unknown' });
const changing = ctx({ filamentChanging: true });
const busy = ctx({ busy: true });
const queue = ctx({ queueActive: true });
const plateOccupied = ctx({ plate: 'occupied' });
const plateUnknown = ctx({ plate: 'unknown' });

type Row = [string, ControlContext, string | null];

/** The rows every command that heats or feeds shares; `printText` names its refusal during a print. */
const quietRows = (printText: string): Row[] => [
  ['idle', idle, ALLOWED],
  ['finished', ctx({ state: 'finished' }), ALLOWED],
  ['failed (after a stop)', ctx({ state: 'failed' }), ALLOWED],
  ['printing', printing, printText],
  ['preparing', preparing, printText],
  ['paused', paused, printText],
  ['the state unknown', unknown, 'does not know what the printer is doing'],
  ['a filament change', changing, 'filament change is still running'],
  ['another command waiting', busy, 'Another printer command'],
  ['a queue job under way', queue, 'job of the queue'],
];

describe('temperature', () => {
  it.each<Row>([
    ...quietRows('sets the temperatures itself'),
    // A part on a heated bed deforms, and a hot nozzle oozes onto it: heat only over a plate confirmed clear.
    ['the plate occupied', plateOccupied, 'confirm it clear first'],
    ['the plate unknown (after a restart)', plateUnknown, 'confirm it clear first'],
  ])('%s, a target above 0', (_name, context, expected) => {
    const result = outcome(() => requireTemperatureAllowed(context, 60));
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject({ status: 409, text: expect.stringContaining(expected) as unknown });
  });

  it.each<Row>([
    // Switching off makes the printer safe: it always passes outside a print, whatever else goes on.
    ['idle', idle, ALLOWED],
    ['finished', ctx({ state: 'finished' }), ALLOWED],
    ['failed (after a stop)', ctx({ state: 'failed' }), ALLOWED],
    ['a filament change', changing, ALLOWED],
    ['another command waiting', busy, ALLOWED],
    ['a queue job under way, not printing yet', queue, ALLOWED],
    ['the plate occupied', plateOccupied, ALLOWED],
    ['the plate unknown', plateUnknown, ALLOWED],
    ['printing', printing, 'sets the temperatures itself'],
    ['preparing', preparing, 'sets the temperatures itself'],
    ['paused', paused, 'sets the temperatures itself'],
    ['the state unknown', unknown, 'does not know what the printer is doing'],
  ])('%s, switching off', (_name, context, expected) => {
    const result = outcome(() => requireTemperatureAllowed(context, 0));
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject({ status: 409, text: expect.stringContaining(expected) as unknown });
  });

  it('says what to do when the plate is not clear', () => {
    expect(outcome(() => requireTemperatureAllowed(plateOccupied, 200))?.text).toBe(
      API_MESSAGES.en.extended.plateNotClearForHeat,
    );
    expect(API_MESSAGES.en.extended.plateNotClearForHeat).toContain(
      'Switching a heater off (0) is always possible',
    );
  });
});

describe('fan', () => {
  it.each<Row>([
    ['idle', idle, ALLOWED],
    ['printing: moves, heats and feeds nothing', printing, ALLOWED],
    ['paused', paused, ALLOWED],
    ['a filament change', changing, ALLOWED],
    ['another command waiting', busy, ALLOWED],
    ['a queue job under way', queue, ALLOWED],
    ['the state unknown', unknown, 'does not know what the printer is doing'],
  ])('%s', (_name, context, expected) => {
    const result = outcome(() => requireFanAllowed(context));
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject({ status: 409, text: expect.stringContaining(expected) as unknown });
  });
});

describe('airduct', () => {
  it.each<[string, ControlContext, 'cooling' | 'heating', string | null]>([
    ['idle, cooling', idle, 'cooling', ALLOWED],
    ['idle, heating (already on)', idle, 'heating', ALLOWED],
    ['finished', ctx({ state: 'finished' }), 'cooling', ALLOWED],
    ['printing', printing, 'cooling', 'air duct mode changes only'],
    ['paused', paused, 'cooling', 'air duct mode changes only'],
    ['the state unknown', unknown, 'cooling', 'does not know what the printer is doing'],
    // The same lock as the other commands.
    ['a filament change', changing, 'cooling', 'filament change is still running'],
    ['another command waiting', busy, 'cooling', 'Another printer command'],
    ['a queue job under way', queue, 'cooling', 'job of the queue'],
    ['no airduct in the report', ctx({ airduct: null }), 'cooling', 'reports no air duct'],
    ['a mode not offered', ctx({ airduct: { current: 1, modes: [1] } }), 'cooling', 'does not offer'],
    ['no mode list: not refused for it', ctx({ airduct: { current: 1, modes: null } }), 'cooling', ALLOWED],
  ])('%s', (_name, context, mode, expected) => {
    const result = outcome(() => requireAirductAllowed(context, mode));
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject({ status: 409, text: expect.stringContaining(expected) as unknown });
  });
});

describe('gcode_line', () => {
  it.each<Row>([
    ...quietRows('G-code line goes to the printer only'),
    ['the plate occupied', plateOccupied, 'a G-code line can move'],
    ['the plate unknown', plateUnknown, 'a G-code line can move'],
  ])('%s', (_name, context, expected) => {
    const result = outcome(() => requireGcodeAllowed(context));
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject({ status: 409, text: expect.stringContaining(expected) as unknown });
  });
});

describe('load', () => {
  const address = { amsId: 0, trayId: 1 };

  it.each<[string, ControlContext, { status: number; text: string } | null]>([
    ...quietRows('loaded or unloaded only').map(
      ([name, context, text]): [string, ControlContext, { status: number; text: string } | null] => [
        name,
        context,
        text === null ? null : { status: 409, text },
      ],
    ),
    // The printer's own screen loads with a part on the bed: the plate is no rule here.
    ['the plate occupied', plateOccupied, null],
    [
      'an AMS slot loaded',
      ctx({ feed: { kind: 'ams', unit: 0, slot: 2 } }),
      { status: 409, text: 'Unload it first' },
    ],
    [
      'the external spool loaded',
      ctx({ feed: { kind: 'external' } }),
      { status: 409, text: 'Unload it first' },
    ],
    [
      'the feed unknown',
      ctx({ feed: null }),
      { status: 409, text: 'does not know whether filament is loaded' },
    ],
    [
      'a slot the report does not name',
      ctx({ slots: [] }),
      { status: 404, text: 'reports no slot 1 on AMS 0' },
    ],
    [
      'an empty slot',
      ctx({ slots: [slot({ present: false, state: 10 })] }),
      { status: 409, text: 'no spool' },
    ],
    [
      'the slot being read',
      ctx({ slots: [slot({ state: 5, reading: true })] }),
      { status: 409, text: 'reading or moving a slot' },
    ],
    [
      'another slot being read',
      ctx({ slots: [slot(), slot({ tray_id: 2, state: 21, reading: true })] }),
      { status: 409, text: 'reading or moving a slot' },
    ],
    [
      'another slot just pushed in (read state, no read bit yet)',
      ctx({ slots: [slot(), slot({ tray_id: 2, state: 1, reading: false })] }),
      { status: 409, text: 'reading or moving a slot' },
    ],
    [
      'another slot rotating to estimate its fill level',
      ctx({ slots: [slot(), slot({ tray_id: 2, state: 27 })] }),
      { status: 409, text: 'reading or moving a slot' },
    ],
    [
      'a slot without temperatures',
      ctx({ slots: [slot({ nozzle_temp_min: null })] }),
      { status: 409, text: 'no nozzle temperatures' },
    ],
    [
      'a slot too hot for the nozzle',
      ctx({ slots: [slot({ nozzle_temp_min: 300, nozzle_temp_max: 320 })] }),
      { status: 409, text: 'hotter nozzle' },
    ],
  ])('%s', (_name, context, expected) => {
    const result = outcome(() => requireLoadAllowed(context, address));
    if (expected === null) expect(result).toBeNull();
    else
      expect(result).toMatchObject({
        status: expected.status,
        text: expect.stringContaining(expected.text) as unknown,
      });
  });

  it('answers the slot and the middle of its nozzle range', () => {
    expect(requireLoadAllowed(idle, address)).toMatchObject({ slot: { tray_id: 1 }, temperature: 210 });
  });

  it('refuses the external holder and an address that is no slot as bad input', () => {
    expect(outcome(() => requireLoadAllowed(idle, { amsId: 255, trayId: 254 }))).toMatchObject({
      status: 400,
    });
    expect(outcome(() => requireLoadAllowed(idle, { amsId: 0, trayId: 7 }))).toMatchObject({ status: 400 });
  });
});

describe('unload', () => {
  const loaded = ctx({ feed: { kind: 'ams', unit: 0, slot: 1 }, slots: [slot({ in_use: true, state: 27 })] });
  const loadedCtx = (patch: Partial<ControlContext>) => ({ ...loaded, ...patch });

  it.each<[string, ControlContext, string | null]>([
    ['idle with slot 1 loaded', loaded, ALLOWED],
    ['finished', loadedCtx({ state: 'finished' }), ALLOWED],
    ['printing', loadedCtx({ state: 'printing' }), 'loaded or unloaded only'],
    ['paused', loadedCtx({ state: 'paused' }), 'loaded or unloaded only'],
    ['the state unknown', loadedCtx({ state: 'unknown' }), 'does not know what the printer is doing'],
    ['a filament change', loadedCtx({ filamentChanging: true }), 'filament change is still running'],
    ['another command waiting', loadedCtx({ busy: true }), 'Another printer command'],
    ['a queue job under way', loadedCtx({ queueActive: true }), 'job of the queue'],
    ['nothing loaded', idle, 'No filament from the AMS'],
    [
      'another slot being read',
      loadedCtx({
        slots: [slot({ in_use: true, state: 27 }), slot({ tray_id: 2, state: 5, reading: true })],
      }),
      'reading or moving a slot',
    ],
    [
      'another slot rotating',
      loadedCtx({ slots: [slot({ in_use: true, state: 27 }), slot({ tray_id: 2, state: 27 })] }),
      'reading or moving a slot',
    ],
    ['the external spool loaded', loadedCtx({ feed: { kind: 'external' } }), 'pulled out by hand'],
    ['the feed unknown', loadedCtx({ feed: null }), 'does not know whether filament is loaded'],
    [
      'the loaded slot without temperatures',
      loadedCtx({ slots: [slot({ in_use: true, nozzle_temp_max: null })] }),
      'no nozzle temperatures',
    ],
  ])('%s', (_name, context, expected) => {
    const result = outcome(() => requireUnloadAllowed(context));
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject({ status: 409, text: expect.stringContaining(expected) as unknown });
  });

  it('answers the loaded slot and its change temperature', () => {
    expect(requireUnloadAllowed(loaded)).toEqual({ from: { amsId: 0, trayId: 1 }, temperature: 210 });
  });
});

describe('the change temperature: the middle of the slot range, as the P2S screen chose it', () => {
  it.each([
    [230, 260, 245],
    [230, 270, 250],
    [190, 230, 210],
    [200, 215, 208],
    [280, 320, 300],
  ])('%i–%i °C → %i °C', (min, max, temperature) => {
    expect(filamentChangeTemperature({ nozzle_temp_min: min, nozzle_temp_max: max })).toBe(temperature);
  });

  it.each([
    [null, 230],
    [190, null],
    [0, 0],
    [240, 220],
  ])('refuses %s–%s', (min, max) => {
    expect(
      outcome(() => filamentChangeTemperature({ nozzle_temp_min: min, nozzle_temp_max: max })),
    ).toMatchObject({
      status: 409,
    });
  });
});

describe('what the raw report shows of the part cooling fan, the air duct and a filament change', () => {
  const parts = (state: number, tar_state: number) => ({
    device: {
      airduct: {
        parts: [
          { func: 0, id: 16, state, tar_state },
          { func: 8, id: 32, state: 0, tar_state: 0 },
        ],
      },
    },
  });

  it('reads the fan’s target and speed from the parts entry id 16, and the older step', () => {
    expect(reportedPartFan({ ...parts(40, 100), cooling_fan_speed: '8' })).toEqual({
      target: 100,
      percent: 40,
      step: 8,
    });
    expect(reportedPartFan({ cooling_fan_speed: '15' })).toEqual({ target: null, percent: null, step: 15 });
    expect(reportedPartFan({ cooling_fan_speed: '16' })).toEqual({ target: null, percent: null, step: null });
    expect(reportedPartFan({})).toEqual({ target: null, percent: null, step: null });
  });

  it.each([
    // [what, reported, percent, the speed answered or null]
    ['the target at the request, the fan on its way', { target: 50, percent: 20, step: 3 }, 50, 20],
    ['the target at the request, the fan there', { target: 50, percent: 50, step: 8 }, 50, 50],
    [
      'the target elsewhere: a speed passed on a ramp proves nothing',
      { target: 100, percent: 50, step: 8 },
      50,
      null,
    ],
    ['the target one step off', { target: 60, percent: 60, step: 9 }, 50, null],
    ['no target, the speed at the request', { target: null, percent: 50, step: null }, 50, 50],
    ['no target, the speed elsewhere', { target: null, percent: 40, step: null }, 50, null],
    ['only the step: the one the request maps to', { target: null, percent: null, step: 8 }, 50, 53],
    ['only the step: one off (it lags and wobbles)', { target: null, percent: null, step: 7 }, 50, null],
    ['only the step: off at step 1 is not off', { target: null, percent: null, step: 1 }, 0, null],
    ['only the step: off', { target: null, percent: null, step: 0 }, 0, 0],
    ['nothing', { target: null, percent: null, step: null }, 50, null],
  ] as const)('%s', (_name, reported, percent, expected) => {
    const pwm = Math.ceil((255 * percent) / 100);
    expect(partFanShows(reported, percent, pwm)).toBe(expected);
  });

  it('maps an M106 value to the step of 0 to 15', () => {
    expect([0, 26, 128, 230, 255].map(fanStepOf)).toEqual([0, 2, 8, 14, 15]);
  });

  it('reads the recorded fan: the print sets 100 %, the report a second later shows the fan at 40 % on the way', () => {
    const steps = replay('print-ams');
    expect(reportedPartFan(stepAt(steps, '22:31:23').state.report)).toEqual({
      target: 100,
      percent: 40,
      step: 8,
    });
    expect(partFanShows(reportedPartFan(stepAt(steps, '22:31:23').state.report), 100, 255)).toBe(40);
  });

  it('reads the airduct of the recorded P2S: mode 1, listing 0 and 1', () => {
    const steps = replay('print-ams');
    const report = stepAt(steps, '22:30:00').state.report;
    expect(reportedAirduct(report)).toEqual({ current: 1, modes: [0, 1] });
    expect(reportedAirduct({})).toBeNull();
    expect(reportedAirduct({ device: { airduct: { modeCur: 0 } } })).toEqual({ current: 0, modes: null });
  });

  it('reads where a recorded filament change runs from and to', () => {
    const steps = replay('filament-change');
    // The screen's unload of slot 0, then its load of slot 3.
    expect(reportedChange(stepAt(steps, '23:26:31').state.report)).toEqual({ trayNow: 0, trayTar: 255 });
    expect(reportedChange(stepAt(steps, '23:28:56').state.report)).toMatchObject({ trayTar: 3 });
    expect(reportedChange({})).toEqual({ trayNow: null, trayTar: null });
  });
});
