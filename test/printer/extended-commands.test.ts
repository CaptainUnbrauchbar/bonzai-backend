import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  buildAirductCommand,
  buildFanCommand,
  buildGcodeLineCommand,
  buildHomeCommand,
  buildLoadFilamentCommand,
  buildMoveCommand,
  buildTemperatureCommand,
  buildUnloadFilamentCommand,
  encodePrinterCommand,
  fanPwm,
} from '../../src/services/printer/commands.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { readRecording, recordingFile } from './recordings.ts';

// The payload builders of the extended control (AP-42): pure, validated, compact JSON. Never sent to a printer here.

const SEQ = '30001';
const paramOf = (cmd: { payload: Record<string, Record<string, unknown>> }) => cmd.payload.print?.param;

/** The English text of the validation error a call throws. */
function refusal(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(400);
    return (error as AppError).text(API_MESSAGES.en);
  }
  throw new Error('expected a refusal');
}

describe('gcode_line: one free line', () => {
  it('sends the line as it is, with the line end the printer expects', () => {
    const cmd = buildGcodeLineCommand(SEQ, 'M104 S0 ; nozzle off');
    expect(cmd).toEqual({
      namespace: 'print',
      command: 'gcode_line',
      sequenceId: SEQ,
      payload: { print: { sequence_id: SEQ, command: 'gcode_line', param: 'M104 S0 ; nozzle off\n' } },
    });
    // Compact JSON without whitespace outside the strings (scope section 4 item 2).
    expect(encodePrinterCommand(cmd.payload)).toBe(
      '{"print":{"sequence_id":"30001","command":"gcode_line","param":"M104 S0 ; nozzle off\\n"}}',
    );
    // Leading blanks are kept: the line is not rewritten.
    expect(paramOf(buildGcodeLineCommand(SEQ, '  G4 P100'))).toBe('  G4 P100\n');
    expect(paramOf(buildGcodeLineCommand(SEQ, 'M'.repeat(120)))).toBe(`${'M'.repeat(120)}\n`);
  });

  it.each([
    ['empty', ''],
    ['only blanks', '   '],
    ['a line feed', 'G28\nG1 Z10'],
    ['a trailing line feed', 'G28\n'],
    ['a carriage return', 'G28\rM104 S0'],
    ['a tab', 'G1\tX10'],
    ['a NUL', 'M104 S0\u0000'],
    ['DEL', 'M104\u007f'],
    ['a Unicode line separator', 'G28\u2028M104 S0'],
    ['a next-line character', 'G28\u0085'],
    ['a non-ASCII letter', 'M117 Grüße'],
    ['121 characters', 'M'.repeat(121)],
  ])('refuses %s', (_name, line) => {
    expect(refusal(() => buildGcodeLineCommand(SEQ, line))).toContain('exactly one line');
  });
});

describe('temperatures', () => {
  it.each([
    ['nozzle', 0, 'M104 S0\n'],
    ['nozzle', 220, 'M104 S220\n'],
    ['nozzle', 300, 'M104 S300\n'],
    ['bed', 0, 'M140 S0\n'],
    ['bed', 60, 'M140 S60\n'],
    ['bed', 110, 'M140 S110\n'],
  ] as const)('%s %i °C → %j', (heater, target, param) => {
    expect(buildTemperatureCommand(SEQ, heater, target).payload).toEqual({
      print: { sequence_id: SEQ, command: 'gcode_line', param },
    });
  });

  it.each([
    ['nozzle', 301, 'nozzle target', '300 °C'],
    ['nozzle', -1, 'nozzle target', '300 °C'],
    ['nozzle', 215.5, 'nozzle target', '300 °C'],
    ['nozzle', Number.NaN, 'nozzle target', '300 °C'],
    ['bed', 111, 'bed target', '110 °C'],
    ['bed', 120, 'bed target', '110 °C'],
  ] as const)('refuses %s %d', (heater, target, words, limit) => {
    const text = refusal(() => buildTemperatureCommand(SEQ, heater, target));
    expect(text).toContain(words);
    expect(text).toContain(limit);
  });

  it('refuses a heater it does not know', () => {
    expect(refusal(() => buildTemperatureCommand(SEQ, 'chamber' as never, 40))).toContain(
      'nozzle or the bed',
    );
  });
});

describe('fans', () => {
  it.each([
    ['part', 0, 'M106 P1 S0\n'],
    ['part', 50, 'M106 P1 S128\n'],
    ['part', 100, 'M106 P1 S255\n'],
    ['aux', 30, 'M106 P2 S77\n'],
    ['aux', 100, 'M106 P2 S255\n'],
  ] as const)('%s %i %% → %j', (fan, percent, param) => {
    expect(paramOf(buildFanCommand(SEQ, fan, percent))).toBe(param);
  });

  it('maps percent to 0–255 the way ha-bambulab does (rounding up)', () => {
    expect([0, 1, 10, 50, 99, 100].map(fanPwm)).toEqual([0, 3, 26, 128, 253, 255]);
  });

  it.each([
    ['a percentage above 100', 'part', 101],
    ['a negative one', 'aux', -5],
    ['a fraction', 'part', 12.5],
  ] as const)('refuses %s', (_name, fan, percent) => {
    expect(refusal(() => buildFanCommand(SEQ, fan, percent))).toContain('whole percentage');
  });

  it('builds no chamber fan: the P2S has none of its own', () => {
    expect(refusal(() => buildFanCommand(SEQ, 'chamber' as never, 50))).toContain('part cooling fan');
  });
});

describe('airduct', () => {
  it.each([
    ['cooling', 0],
    ['heating', 1],
  ] as const)('%s → modeId %i, submode -1', (mode, modeId) => {
    expect(buildAirductCommand(SEQ, mode).payload).toEqual({
      print: { sequence_id: SEQ, command: 'set_airduct', modeId, submode: -1 },
    });
  });

  it('refuses another mode (the laser mode of other printers)', () => {
    expect(refusal(() => buildAirductCommand(SEQ, 'laser' as never))).toContain('cooling or heating');
  });
});

describe('moves and homing', () => {
  it('moves one axis relatively inside soft limits and restores the positioning mode', () => {
    expect(paramOf(buildMoveCommand(SEQ, 'x', 10))).toBe(
      'M211 S\nM211 X1 Y1 Z1\nM1002 push_ref_mode\nG91\nG1 X10.0 F3000\nM1002 pop_ref_mode\nM211 R\n',
    );
    expect(paramOf(buildMoveCommand(SEQ, 'y', -0.1))).toContain('G1 Y-0.1 F3000\n');
    expect(paramOf(buildMoveCommand(SEQ, 'z', 2.5))).toContain('G1 Z2.5 F600\n');
    expect(paramOf(buildMoveCommand(SEQ, 'z', -10))).toContain('G1 Z-10.0 F600\n');
  });

  it.each([
    ['zero', 0],
    ['more than 10 mm', 10.1],
    ['more than 10 mm back', -11],
    ['two decimals', 1.25],
    ['not a number', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
  ])('refuses a step of %s', (_name, distance) => {
    expect(refusal(() => buildMoveCommand(SEQ, 'x', distance))).toContain('0.1 to 10 mm');
  });

  it('refuses an axis it does not know', () => {
    expect(refusal(() => buildMoveCommand(SEQ, 'e' as never, 1))).toContain('X, Y or Z');
  });

  it('homes with G28', () => {
    expect(buildHomeCommand(SEQ).payload).toEqual({
      print: { sequence_id: SEQ, command: 'gcode_line', param: 'G28\n' },
    });
  });
});

describe('ams_change_filament', () => {
  it('loads an AMS slot by its global tray at the change temperature', () => {
    expect(buildLoadFilamentCommand(SEQ, { amsId: 0, trayId: 3 }, 245).payload).toEqual({
      print: {
        sequence_id: SEQ,
        command: 'ams_change_filament',
        ams_id: 0,
        slot_id: 3,
        target: 3,
        curr_temp: 245,
        tar_temp: 245,
      },
    });
    expect(buildLoadFilamentCommand(SEQ, { amsId: 1, trayId: 2 }, 220).payload.print).toMatchObject({
      ams_id: 1,
      slot_id: 2,
      target: 6,
    });
  });

  it('unloads with target and slot_id 255 under the loaded unit', () => {
    expect(buildUnloadFilamentCommand(SEQ, { amsId: 0, trayId: 1 }, 215).payload).toEqual({
      print: {
        sequence_id: SEQ,
        command: 'ams_change_filament',
        ams_id: 0,
        slot_id: 255,
        target: 255,
        curr_temp: 215,
        tar_temp: 215,
      },
    });
  });

  it('refuses the external holder, an unknown slot and a temperature the nozzle cannot reach', () => {
    expect(refusal(() => buildLoadFilamentCommand(SEQ, { amsId: 255, trayId: 254 }, 220))).toContain(
      'Only an AMS slot',
    );
    expect(refusal(() => buildLoadFilamentCommand(SEQ, { amsId: 0, trayId: 4 }, 220))).toContain(
      'neither an AMS slot',
    );
    expect(refusal(() => buildLoadFilamentCommand(SEQ, { amsId: 0, trayId: 0 }, 301))).toContain(
      'no nozzle temperatures',
    );
    expect(refusal(() => buildUnloadFilamentCommand(SEQ, { amsId: 255, trayId: 254 }, 220))).toContain(
      'Only an AMS slot',
    );
  });

  it("carries the fields the P2S's own screen used in the recording filament-change", () => {
    // The printer's echoes of the screen's commands (23:26:29 unload of slot 0, 23:28:53 load of slot 3, PETG
    // 230–260): our payloads name the same ams_id, slot_id, target and, for the load, tar_temp.
    const echoes = readRecording(recordingFile('filament-change'))
      .map((line) => (line.payload as { print?: Record<string, unknown> }).print)
      .filter((print) => print?.command === 'ams_change_filament');
    expect(echoes).toHaveLength(2);
    const [unload, load] = echoes as Record<string, unknown>[];

    const ours = {
      unload: buildUnloadFilamentCommand(SEQ, { amsId: 0, trayId: 0 }, 245).payload.print,
      load: buildLoadFilamentCommand(SEQ, { amsId: 0, trayId: 3 }, 245).payload.print,
    };
    for (const key of ['ams_id', 'slot_id', 'target'] as const) {
      expect(ours.unload?.[key], `unload ${key}`).toBe(unload?.[key]);
      expect(ours.load?.[key], `load ${key}`).toBe(load?.[key]);
    }
    expect(ours.load?.tar_temp).toBe(load?.tar_temp);
  });
});
