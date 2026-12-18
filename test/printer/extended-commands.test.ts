import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  buildAirductCommand,
  buildFanCommand,
  buildGcodeLineCommand,
  buildLoadFilamentCommand,
  buildTemperatureCommand,
  buildUnloadFilamentCommand,
  encodePrinterCommand,
  fanPwm,
  GCODE_ALLOWLIST,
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
  it('sends the checked form: capitals, one blank, no leading zeros, the comment dropped', () => {
    const cmd = buildGcodeLineCommand(SEQ, 'M106 P1 S128 ; part fan at half');
    expect(cmd).toEqual({
      namespace: 'print',
      command: 'gcode_line',
      sequenceId: SEQ,
      payload: { print: { sequence_id: SEQ, command: 'gcode_line', param: 'M106 P1 S128\n' } },
    });
    // Compact JSON without whitespace outside the strings (scope section 4 item 2).
    expect(encodePrinterCommand(cmd.payload)).toBe(
      '{"print":{"sequence_id":"30001","command":"gcode_line","param":"M106 P1 S128\\n"}}',
    );
    expect(paramOf(buildGcodeLineCommand(SEQ, '  m0106   p1 s0128  '))).toBe('M106 P1 S128\n');
    expect(paramOf(buildGcodeLineCommand(SEQ, 'm18 x y;by hand'))).toBe('M18 X Y\n');
  });

  it.each([
    'M106 P1 S255',
    'M106 S0',
    'M106 P1',
    'M107',
    'M107 P1',
    'M400',
    'M17',
    'M17 Z',
    'M18 X Y',
    'M84 E',
    'M73 P0',
    'M73 P100 R9999',
    'M73 R0',
  ])('allows %s', (line) => {
    expect(() => buildGcodeLineCommand(SEQ, line)).not.toThrow();
  });

  it.each([
    ['a move without homing', 'G1 Z-20', 'never moves, homes or probes'],
    ['a rapid move', 'G0 X10', 'never moves, homes or probes'],
    ['an arc', 'G2 X1 Y1 I1', 'never moves, homes or probes'],
    ['homing', 'G28', 'never moves, homes or probes'],
    ['bed levelling', 'G29', 'never moves, homes or probes'],
    ['a dwell', 'G4 P100', 'never moves, homes or probes'],
    ['the nozzle heater', 'M104 S200', 'POST /api/printer/temperature'],
    ['a blocking nozzle wait', 'M109 S200', 'POST /api/printer/temperature'],
    ['the bed heater', 'M140 S110', 'POST /api/printer/temperature'],
    ['a blocking bed wait', 'M190 S60', 'POST /api/printer/temperature'],
    ['a PID tuning', 'M303 E0 S200', 'POST /api/printer/temperature'],
    // Factors the next print would inherit: the speed route exists, the flow factor belongs to the slicer.
    ['the speed factor', 'M220 S80', 'not on the allowlist'],
    ['a huge flow factor', 'M221 S5000', 'not on the allowlist'],
    ['a negative flow factor', 'M221 S-50', 'not on the allowlist'],
    ['saving settings', 'M500', 'not on the allowlist'],
    ['loading settings', 'M501', 'not on the allowlist'],
    ['factory settings', 'M502', 'not on the allowlist'],
    ['selecting a file', 'M23 /cube.gcode', 'not on the allowlist'],
    ['starting a file', 'M24', 'not on the allowlist'],
    ['a firmware update', 'M997', 'not on the allowlist'],
    ['a Bambu macro', 'M1002 gcode_claim_action : 0', 'not on the allowlist'],
    ['an AMS macro', 'M620 S0A', 'not on the allowlist'],
    ['another AMS macro', 'M623', 'not on the allowlist'],
    ['a tool change', 'T1', 'not on the allowlist'],
    ['no command at all', 'hello', 'not on the allowlist'],
    ['a line number', 'N1 M400', 'not on the allowlist'],
    ['a second command on the line', 'M400 G28', 'takes no parameters'],
    ['a fan index unproven on the P2S', 'M106 P2 S128', 'takes only P1, S0–255'],
    ['the chamber fan index', 'M106 P3 S128', 'takes only P1, S0–255'],
    ['another fan off', 'M107 P3', 'takes only P1'],
    ['a fan speed above 255', 'M106 P1 S256', 'takes only P1, S0–255'],
    ['a negative fan speed', 'M106 S-1', 'takes only P1, S0–255'],
    ['a fractional fan speed', 'M106 S127.5', 'takes only P1, S0–255'],
    ['an exponent', 'M106 S2.5e3', 'takes only P1, S0–255'],
    ['a hex value', 'M106 S0x10', 'takes only P1, S0–255'],
    ['a speed without a value', 'M106 S', 'takes only P1, S0–255'],
    ['words run together', 'M106 P1S255', 'takes only P1, S0–255'],
    ['a parameter the command does not take', 'M106 P1 S128 Z5', 'takes only P1, S0–255'],
    ['a parameter twice', 'M106 S80 S200', 'takes only P1, S0–255'],
    ['a parameter that is not a number', 'M106 Sx', 'takes only P1, S0–255'],
    ['a progress above 100', 'M73 P101', 'takes only P0–100, R0–9999'],
    ['remaining minutes above 9999', 'M73 R10000', 'takes only P0–100, R0–9999'],
    ['a motor off delay', 'M84 S30', 'takes only X, Y, Z, E'],
    ['an axis with a value', 'M18 X5', 'takes only X, Y, Z, E'],
    ['only a comment', '; only a comment', 'only a comment'],
  ])('refuses %s (%s)', (_name, line, rule) => {
    expect(refusal(() => buildGcodeLineCommand(SEQ, line))).toContain(rule);
  });

  it('names the allowed commands when it refuses one that is not listed', () => {
    expect(refusal(() => buildGcodeLineCommand(SEQ, 'M500'))).toBe(
      'M500 is not on the allowlist of the free line, which allows only commands that neither move nor heat: ' +
        `${Object.keys(GCODE_ALLOWLIST).join(', ')}.`,
    );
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

describe('the part cooling fan', () => {
  it.each([
    [0, 'M106 P1 S0\n'],
    [10, 'M106 P1 S26\n'],
    [50, 'M106 P1 S128\n'],
    [100, 'M106 P1 S255\n'],
  ] as const)('%i %% → %j', (percent, param) => {
    expect(paramOf(buildFanCommand(SEQ, 'part', percent))).toBe(param);
  });

  it('maps percent to 0–255, rounding up', () => {
    expect([0, 1, 10, 50, 99, 100].map(fanPwm)).toEqual([0, 3, 26, 128, 253, 255]);
  });

  it.each([
    ['a percentage above 100', 110],
    ['a negative one', -10],
    ['a fraction', 12.5],
    ['one between the screen steps', 55],
  ] as const)('refuses %s', (_name, percent) => {
    expect(refusal(() => buildFanCommand(SEQ, 'part', percent))).toContain('steps of 10 %');
  });

  it('builds no other fan: the P2S reports no auxiliary fan, and its chamber fan index is unknown', () => {
    expect(refusal(() => buildFanCommand(SEQ, 'aux' as never, 50))).toContain('part cooling fan');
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
