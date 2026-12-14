import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  amsFilamentSetting,
  amsMapping2,
  caliGet,
  caliSel,
  getVersion,
  light,
  normaliseTrayColor,
  parseAmsMapping,
  printControl,
  projectFile,
  pushall,
} from './commands.ts';
import type { ProjectFile } from './commands.ts';
import { encodeCommand } from './mqtt-client.ts';

const base: ProjectFile = {
  plate: 2,
  fileName: 'cube.gcode.3mf',
  amsMapping: [1],
  bedLeveling: 'auto',
  flowCali: 'off',
  timelapse: false,
  layerInspect: true,
  vibrationCali: false,
  bedType: 'auto',
  md5: '0123456789abcdef0123456789ABCDEF',
  taskId: '123456789',
};

test('commands are JSON without whitespace', () => {
  const json = encodeCommand(projectFile('20001', base).payload);
  assert.equal(/\s/.test(json), false);
  assert.equal(
    encodeCommand(pushall('1').payload),
    '{"pushing":{"sequence_id":"1","command":"pushall","version":1,"push_target":1}}',
  );
});

test('only reading commands go without --yes', () => {
  assert.equal(pushall('1').needsYes, false);
  assert.equal(getVersion('1').needsYes, false);
  assert.equal(caliGet('1', '', '0.4').needsYes, false);
  for (const cmd of [
    light('1', 'on', 'chamber_light'),
    printControl('1', 'pause'),
    printControl('1', 'stop'),
    amsFilamentSetting('1', {
      amsId: 0,
      trayId: 1,
      trayInfoIdx: 'GFL99',
      trayColor: 'FFAA00',
      nozzleTempMin: 190,
      nozzleTempMax: 220,
      trayType: 'PLA',
    }),
    caliSel('1', { amsId: 0, slotId: 1, caliIdx: -1, filamentId: 'GFL99', nozzleDiameter: '0.4' }),
    projectFile('1', base),
  ]) {
    assert.equal(cmd.needsYes, true, cmd.command);
  }
});

test('ams_filament_setting carries exactly the seven fields of the scope', () => {
  const body = amsFilamentSetting('7', {
    amsId: 0,
    trayId: 1,
    trayInfoIdx: 'GFL99',
    trayColor: '#ffaa00',
    nozzleTempMin: 190,
    nozzleTempMax: 220,
    trayType: 'PLA',
  }).payload.print;
  assert.deepEqual(Object.keys(body ?? {}).sort(), [
    'ams_id',
    'command',
    'nozzle_temp_max',
    'nozzle_temp_min',
    'sequence_id',
    'tray_color',
    'tray_id',
    'tray_info_idx',
    'tray_type',
  ]);
  assert.equal(body?.tray_color, 'FFAA00FF');
});

test('tray colour accepts RRGGBB and RRGGBBAA', () => {
  assert.equal(normaliseTrayColor('ffaa00'), 'FFAA00FF');
  assert.equal(normaliseTrayColor('FFAA0080'), 'FFAA0080');
  assert.throws(() => normaliseTrayColor('FFF'));
});

test('extrusion_cali_sel tray_id follows the ha-bambulab rule', () => {
  const ams = caliSel('1', { amsId: 1, slotId: 2, caliIdx: 3, filamentId: 'GFL99', nozzleDiameter: '0.4' })
    .payload.print;
  assert.equal(ams?.tray_id, 6);
  assert.equal(ams?.slot_id, 2);
  const ext = caliSel('1', { amsId: 255, slotId: 3, caliIdx: -1, filamentId: 'GFL99', nozzleDiameter: '0.4' })
    .payload.print;
  assert.deepEqual([ext?.ams_id, ext?.slot_id, ext?.tray_id], [255, 0, 255]);
});

test('project_file: plate, url form, mapping and options', () => {
  const p = projectFile('20001', base).payload.print ?? {};
  assert.equal(p.param, 'Metadata/plate_2.gcode');
  assert.equal(p.url, 'ftp:///cube.gcode.3mf');
  assert.equal(p.subtask_name, 'cube');
  assert.equal(p.use_ams, true);
  assert.deepEqual(p.ams_mapping, [1]);
  assert.deepEqual(p.ams_mapping2, [{ ams_id: 0, slot_id: 1 }]);
  assert.equal(p.auto_bed_leveling, 2);
  assert.equal(p.bed_leveling, false);
  assert.equal(p.extrude_cali_flag, 0);
  const ext =
    projectFile('1', { ...base, amsMapping: null, url: 'ftp://cube.gcode.3mf' }).payload.print ?? {};
  assert.equal(ext.use_ams, false);
  assert.deepEqual(ext.ams_mapping, [-1]);
  assert.deepEqual(ext.ams_mapping2, [{ ams_id: 255, slot_id: 0 }]);
  assert.equal(ext.url, 'ftp://cube.gcode.3mf');
  assert.throws(() => projectFile('1', { ...base, fileName: 'dir/cube.gcode.3mf' }));
  assert.throws(() => projectFile('1', { ...base, plate: 0 }));
});

test('ams mapping parsing', () => {
  assert.deepEqual(parseAmsMapping('0, 1,-1'), [0, 1, -1]);
  assert.deepEqual(amsMapping2([0, 5, -1]), [
    { ams_id: 0, slot_id: 0 },
    { ams_id: 1, slot_id: 1 },
    { ams_id: 255, slot_id: 255 },
  ]);
  assert.throws(() => parseAmsMapping('a,b'));
  assert.throws(() => parseAmsMapping('-1,-1'));
});
