import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  buildDetectPlateCommand,
  buildLightCommand,
  buildPrintControlCommand,
  buildPrintSpeedCommand,
  buildProjectFileCommand,
  DETECT_PLATE_GCODE,
  encodePrinterCommand,
  newTaskId,
  type ProjectFileParams,
} from '../../src/services/printer/commands.ts';
import { parseCommandReply } from '../../src/services/printer/report.ts';

const VALID_MD5 = '6C196557369032C6C4DD846594A41BD5';

const baseStart: ProjectFileParams = {
  fileName: 'bonzai-42-bracket.gcode.3mf',
  plate: 2,
  md5: VALID_MD5,
  taskId: '420000001',
  // As the pre-flight builds it: filament 2 unused; filament 3 in AMS 1 slot 2.
  mapping: {
    use_ams: true,
    ams_mapping: [0, -1, 6],
    ams_mapping2: [
      { ams_id: 0, slot_id: 0 },
      { ams_id: 255, slot_id: 255 },
      { ams_id: 1, slot_id: 2 },
    ],
  },
  bedType: 'textured_plate',
  bedLeveling: 'auto',
  flowCali: 'off',
  timelapse: true,
  layerInspect: true,
  vibrationCali: false,
};

describe('MQTT command builders (AP-24)', () => {
  it('builds an AMS project_file payload matching the P2S format', () => {
    const cmd = buildProjectFileCommand('20001', baseStart);

    expect(cmd.namespace).toBe('print');
    expect(cmd.command).toBe('project_file');
    expect(cmd.sequenceId).toBe('20001');
    expect(cmd.payload).toEqual({
      print: {
        sequence_id: '20001',
        command: 'project_file',
        param: 'Metadata/plate_2.gcode',
        url: 'ftp:///bonzai-42-bracket.gcode.3mf',
        file: 'bonzai-42-bracket.gcode.3mf',
        md5: VALID_MD5,
        subtask_name: 'bonzai-42-bracket',
        project_id: '0',
        profile_id: '0',
        task_id: '420000001',
        subtask_id: '0',
        bed_type: 'textured_plate',
        timelapse: true,
        bed_leveling: false,
        auto_bed_leveling: 2,
        flow_cali: false,
        extrude_cali_flag: 0,
        extrude_cali_manual_mode: 0,
        vibration_cali: false,
        layer_inspect: true,
        nozzle_offset_cali: 2,
        cfg: '0',
        use_ams: true,
        ams_mapping: [0, -1, 6],
        ams_mapping2: [
          { ams_id: 0, slot_id: 0 },
          { ams_id: 255, slot_id: 255 },
          { ams_id: 1, slot_id: 2 },
        ],
      },
    });
  });

  it('builds the external-spool project_file payload confirmed on the P2S', () => {
    const cmd = buildProjectFileCommand('20002', {
      ...baseStart,
      plate: 1,
      mapping: { use_ams: false, ams_mapping: [-1], ams_mapping2: [{ ams_id: 255, slot_id: 0 }] },
      bedLeveling: 'on',
      flowCali: 'on',
      timelapse: false,
      subtaskName: 'Custom Label',
    });

    expect(cmd.payload.print).toMatchObject({
      param: 'Metadata/plate_1.gcode',
      subtask_name: 'Custom Label',
      bed_leveling: true,
      auto_bed_leveling: 1,
      flow_cali: true,
      extrude_cali_flag: 1,
      timelapse: false,
      use_ams: false,
      ams_mapping: [-1],
      ams_mapping2: [{ ams_id: 255, slot_id: 0 }],
    });
  });

  it('sends the AMS HT mapping of the pre-flight as it is, never re-deriving ams_mapping2', () => {
    const cmd = buildProjectFileCommand('20003', {
      ...baseStart,
      mapping: { use_ams: true, ams_mapping: [128], ams_mapping2: [{ ams_id: 128, slot_id: 0 }] },
    });
    expect(cmd.payload.print).toMatchObject({
      ams_mapping: [128],
      ams_mapping2: [{ ams_id: 128, slot_id: 0 }],
    });
  });

  it('makes task ids of 9 digits that the builder accepts', () => {
    for (let i = 0; i < 50; i += 1) {
      const id = newTaskId();
      expect(id).toMatch(/^[1-9]\d{8}$/);
      expect(() => buildProjectFileCommand('1', { ...baseStart, taskId: id })).not.toThrow();
    }
  });

  it.each([
    ['plate < 1', { plate: 0 }],
    ['fractional plate', { plate: 1.5 }],
    ['path in fileName', { fileName: 'cache/model.gcode.3mf' }],
    ['backslash in fileName', { fileName: 'a\\b.gcode.3mf' }],
    ['traversal in fileName', { fileName: '..model.gcode.3mf' }],
    ['short md5', { md5: '1234' }],
    ['non-hex md5', { md5: 'Z'.repeat(32) }],
    ['empty taskId', { taskId: '   ' }],
    ['non-numeric taskId', { taskId: 'task-7' }],
    ['taskId with a leading zero', { taskId: '0123' }],
    ['taskId "0" (a print without id)', { taskId: '0' }],
    ['taskId of 10 digits', { taskId: '1234567890' }],
    ['empty AMS mapping', { mapping: { use_ams: true, ams_mapping: [], ams_mapping2: [] } }],
    [
      'all unused AMS trays',
      {
        mapping: {
          use_ams: true,
          ams_mapping: [-1, -1],
          ams_mapping2: [
            { ams_id: 255, slot_id: 255 },
            { ams_id: 255, slot_id: 255 },
          ],
        },
      },
    ],
    [
      'mappings of different lengths',
      { mapping: { use_ams: true, ams_mapping: [0, 1], ams_mapping2: [{ ams_id: 0, slot_id: 0 }] } },
    ],
    [
      'out-of-range tray',
      { mapping: { use_ams: true, ams_mapping: [256], ams_mapping2: [{ ams_id: 0, slot_id: 0 }] } },
    ],
  ])('rejects invalid project_file input (%s)', (_label, patch) => {
    expect(() => buildProjectFileCommand('1', { ...baseStart, ...patch })).toThrow(AppError);
  });

  it('builds pause, resume, stop, speed and light payloads as compact JSON without whitespace', () => {
    expect(buildPrintControlCommand('10', 'pause').payload).toEqual({
      print: { sequence_id: '10', command: 'pause', param: '' },
    });
    expect(buildPrintControlCommand('11', 'resume').payload).toEqual({
      print: { sequence_id: '11', command: 'resume', param: '' },
    });
    expect(buildPrintControlCommand('12', 'stop').payload).toEqual({
      print: { sequence_id: '12', command: 'stop', param: '' },
    });
    expect(buildPrintControlCommand('12b', 'ignore').payload).toEqual({
      print: { sequence_id: '12b', command: 'ignore', param: '' },
    });
    expect(buildDetectPlateCommand('12c')).toEqual({
      namespace: 'print',
      command: 'gcode_line',
      sequenceId: '12c',
      payload: {
        print: { sequence_id: '12c', command: 'gcode_line', param: DETECT_PLATE_GCODE },
      },
    });
    expect(DETECT_PLATE_GCODE).toBe('G28 A\nG90\nM83\nG1 Z50 F1800\nM400 P400\nM972 S19 P1 T50000\n');
    expect(buildPrintSpeedCommand('13', 'silent').payload).toEqual({
      print: { sequence_id: '13', command: 'print_speed', param: '1' },
    });
    expect(buildPrintSpeedCommand('14', 'standard').payload).toEqual({
      print: { sequence_id: '14', command: 'print_speed', param: '2' },
    });
    expect(buildPrintSpeedCommand('15', 'sport').payload).toEqual({
      print: { sequence_id: '15', command: 'print_speed', param: '3' },
    });
    expect(buildPrintSpeedCommand('16', 'ludicrous').payload).toEqual({
      print: { sequence_id: '16', command: 'print_speed', param: '4' },
    });
    const lightOff = buildLightCommand('17', false);
    expect(lightOff.payload).toEqual({
      system: {
        sequence_id: '17',
        command: 'ledctrl',
        led_node: 'chamber_light',
        led_mode: 'off',
        led_on_time: 500,
        led_off_time: 500,
        loop_times: 0,
        interval_time: 0,
      },
    });
    const encoded = encodePrinterCommand(lightOff.payload);
    expect(encoded).not.toMatch(/\s/);
  });
});

describe('parseCommandReply', () => {
  it('parses P2S print and system command replies and ignores status reports', () => {
    expect(
      parseCommandReply({
        print: {
          command: 'project_file',
          sequence_id: '51274',
          result: 'FAIL',
          reason: 'ERROR STATE',
          err_code: 84033549,
        },
      }),
    ).toEqual({
      namespace: 'print',
      command: 'project_file',
      sequence_id: '51274',
      ok: false,
      reason: 'ERROR STATE',
      error_code: 84033549,
      body: {
        command: 'project_file',
        sequence_id: '51274',
        result: 'FAIL',
        reason: 'ERROR STATE',
        err_code: 84033549,
      },
    });

    expect(
      parseCommandReply({
        system: { command: 'ledctrl', sequence_id: '34357', result: 'success', reason: '' },
      }),
    ).toEqual({
      namespace: 'system',
      command: 'ledctrl',
      sequence_id: '34357',
      ok: true,
      reason: null,
      error_code: null,
      body: { command: 'ledctrl', sequence_id: '34357', result: 'success', reason: '' },
    });

    expect(parseCommandReply({ print: { command: 'push_status', gcode_state: 'IDLE' } })).toBeNull();
    expect(parseCommandReply({ info: { command: 'get_version', module: [] } })).toBeNull();
  });
});
