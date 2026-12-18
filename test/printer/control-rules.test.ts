import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  fanStepMatches,
  filamentChangeTemperature,
  reportedAirduct,
  reportedFanStep,
  requireAirductAllowed,
  requireFanAllowed,
  requireGcodeAllowed,
  requireLoadAllowed,
  requireMoveAllowed,
  requireTemperatureAllowed,
  requireUnloadAllowed,
  stepPercent,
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

/** The rows every command that moves, heats or feeds shares; `printText` names its refusal during a print. */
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
    // Heating needs no clear plate: a part on the bed may stay warm.
    ['the plate occupied', plateOccupied, ALLOWED],
  ])('%s', (_name, context, expected) => {
    const result = outcome(() => requireTemperatureAllowed(context));
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject({ status: 409, text: expect.stringContaining(expected) as unknown });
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
    ['printing', printing, 'cooling', 'airduct mode changes only'],
    ['paused', paused, 'cooling', 'airduct mode changes only'],
    ['the state unknown', unknown, 'cooling', 'does not know what the printer is doing'],
    ['no airduct in the report', ctx({ airduct: null }), 'cooling', 'reports no airduct'],
    ['a mode not offered', ctx({ airduct: { current: 1, modes: [1] } }), 'cooling', 'does not offer'],
    ['no mode list: not refused for it', ctx({ airduct: { current: 1, modes: null } }), 'cooling', ALLOWED],
  ])('%s', (_name, context, mode, expected) => {
    const result = outcome(() => requireAirductAllowed(context, mode));
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject({ status: 409, text: expect.stringContaining(expected) as unknown });
  });
});

describe('move and home', () => {
  it.each<Row>([
    ...quietRows('axes move and home only'),
    ['the plate occupied', plateOccupied, 'build plate is clear'],
    ['the plate unknown (after a restart)', plateUnknown, 'build plate is clear'],
  ])('%s', (_name, context, expected) => {
    const result = outcome(() => requireMoveAllowed(context));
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
      'a slot being read',
      ctx({ slots: [slot({ state: 5, reading: true })] }),
      { status: 409, text: 'still reading' },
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

describe('what the raw report shows of fans and the airduct', () => {
  it('reads the fan steps the P2S reports as strings, and nothing else', () => {
    expect(reportedFanStep({ cooling_fan_speed: '15', big_fan1_speed: '7' }, 'part')).toBe(15);
    expect(reportedFanStep({ cooling_fan_speed: '15', big_fan1_speed: '7' }, 'aux')).toBe(7);
    expect(reportedFanStep({ cooling_fan_speed: 3 }, 'part')).toBe(3);
    expect(reportedFanStep({}, 'part')).toBeNull();
    expect(reportedFanStep({ cooling_fan_speed: '16' }, 'part')).toBeNull();
    expect(reportedFanStep({ cooling_fan_speed: 'x' }, 'part')).toBeNull();
  });

  it.each([
    [7, 50, true],
    [8, 50, true],
    [6, 50, false],
    [15, 100, true],
    [14, 100, true],
    [13, 100, false],
    [0, 0, true],
    [1, 0, true],
    [2, 0, false],
  ])('step %i shows %i %%: %s', (step, percent, matches) => {
    expect(fanStepMatches(step, percent)).toBe(matches);
  });

  it('turns steps into percent', () => {
    expect([0, 7, 8, 15].map(stepPercent)).toEqual([0, 47, 53, 100]);
  });

  it('reads the airduct of the recorded P2S: in heating (1), offering cooling (0) and heating', () => {
    const steps = replay('print-ams');
    const report = stepAt(steps, '22:30:00').state.report;
    expect(reportedAirduct(report)).toEqual({ current: 1, modes: [0, 1] });
    // The aux fan runs at 7 of 15 for a while after the start of the print.
    expect(reportedFanStep(report, 'aux')).toBe(7);
    expect(reportedAirduct({})).toBeNull();
    expect(reportedAirduct({ device: { airduct: { modeCur: 0 } } })).toEqual({ current: 0, modes: null });
  });
});
