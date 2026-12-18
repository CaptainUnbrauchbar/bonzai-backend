// The printer side of the slot assignment (AP-33): the slot details of the state model against the recordings of
// spike B, the feed while the AMS reads a slot, the builders of `ams_filament_setting`, `extrusion_cali_get`,
// `extrusion_cali_sel`, `ams_select_slot` and `ams_get_rfid` against the recorded requests and echoes, the answer of
// `extrusion_cali_get` with its K profiles, and the choice of the K profile.

import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import {
  buildAmsFilamentSettingCommand,
  buildAmsGetRfidCommand,
  buildAmsSelectSlotCommand,
  buildExtrusionCaliGetCommand,
  buildExtrusionCaliSelCommand,
  encodePrinterCommand,
  formatNozzleDiameter,
  globalTrayId,
  type SlotSetting,
} from '../../src/services/printer/commands.ts';
import { chooseKProfile, parseKProfiles, type KProfile } from '../../src/services/printer/kprofile.ts';
import { decodeStatus, type Feed, type SlotDetail } from '../../src/services/printer/model.ts';
import { isObject, parseCommandReply } from '../../src/services/printer/report.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { readRecording, recordingFile, replay, stepAt, type Step } from './recordings.ts';

const slotOf = (slots: SlotDetail[], amsId: number, trayId: number) =>
  slots.find((slot) => slot.ams_id === amsId && slot.tray_id === trayId);

/** The first request of a `send-*` recording, as we sent it. */
function sentRequest(file: string): Record<string, unknown> {
  const line = readRecording(file).find((entry) => entry.topic.endsWith('/request'));
  if (!line || !isObject(line.payload)) throw new Error(`no request in ${file}`);
  return line.payload;
}

/** The printer's answer (echo) to a command in a recording. */
function recordedReply(label: string, command: string): Record<string, unknown> {
  const line = readRecording(recordingFile(label)).find(
    (entry) =>
      entry.topic.endsWith('/report') &&
      isObject(entry.payload) &&
      isObject(entry.payload.print) &&
      entry.payload.print.command === command,
  );
  if (!line || !isObject(line.payload) || !isObject(line.payload.print)) throw new Error(`no ${command}`);
  return line.payload.print;
}

const PLA_ORANGE: SlotSetting = {
  tray_type: 'PLA',
  tray_info_idx: 'GFL99',
  tray_color: 'FFAA00FF',
  nozzle_temp_min: 190,
  nozzle_temp_max: 220,
};

function errorText(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(400);
    return (error as AppError).text(API_MESSAGES.en);
  }
  throw new Error('did not throw');
}

describe('slot details on the recordings', () => {
  it('show every AMS slot and the external holder as reported (ams_filament_setting on slot 2)', () => {
    const steps = replay('2026-12-16T23-04-00-770Z-send-ams-filament-setting.ndjson.gz');
    const before = steps[0]?.state.status?.slots ?? [];
    const after = steps.at(-1)?.state.status?.slots ?? [];

    expect(before.map((slot) => [slot.ams_id, slot.tray_id])).toEqual([
      [0, 0],
      [0, 1],
      [0, 2],
      [0, 3],
      [255, 254],
    ]);
    expect(slotOf(before, 0, 2)).toEqual({
      ams_id: 0,
      tray_id: 2,
      state: 11,
      present: true,
      tray_type: 'TPU-AMS',
      tray_info_idx: 'GFU98',
      tray_color: '161616FF',
      nozzle_temp_min: 200,
      nozzle_temp_max: 250,
      tray_uuid: null,
      tag_uid: null,
      cali_idx: -1,
      remain: -1,
      bambu: false,
      in_use: false,
      reading: false,
      hall_out: false,
    });
    expect(slotOf(after, 0, 2)).toMatchObject({
      tray_type: 'PLA',
      tray_info_idx: 'GFL99',
      tray_color: 'FFAA00FF',
      nozzle_temp_min: 190,
      nozzle_temp_max: 220,
      cali_idx: -1,
    });
    // An empty slot: state 10, not present, no contents.
    expect(slotOf(after, 0, 1)).toMatchObject({ state: 10, present: false, tray_type: null, bambu: null });
    // The original Bambu spool, with its (scrubbed) tag fields.
    expect(slotOf(after, 0, 3)).toMatchObject({
      state: 11,
      present: true,
      tray_type: 'PETG',
      tray_uuid: 'TAG-2',
      tag_uid: 'TAG-1',
      remain: 74,
      bambu: true,
    });
    // The external holder from vir_slot id 255; its temperatures are strings there. Not fed: presence unknown.
    expect(slotOf(after, 255, 254)).toMatchObject({
      state: null,
      present: null,
      tray_type: 'PPA-CF',
      tray_info_idx: 'GFN97',
      tray_color: '161616FF',
      nozzle_temp_min: 280,
      nozzle_temp_max: 320,
      cali_idx: -1,
      bambu: false,
      in_use: false,
    });
  });

  it('follow the raw tray state while spools are pushed in and read (slot-insert)', () => {
    const steps = replay('slot-insert');
    const states = new Set(steps.map((step) => slotOf(step.state.status?.slots ?? [], 0, 1)?.state));

    for (const state of [10, 1, 17, 5, 21, 11]) expect(states.has(state), String(state)).toBe(true);
    // Once ready, the third-party spool shows the values the printer keeps for it.
    const ready = steps
      .map((step) => slotOf(step.state.status?.slots ?? [], 0, 1))
      .find((slot) => slot?.state === 11 && slot.tray_type !== null);
    expect(ready).toMatchObject({ present: true, tray_type: 'PCTG', bambu: false, tray_uuid: null });
  });

  it('mark the external holder present and in use while the printer feeds from it (print-external)', () => {
    const steps = replay('print-external');
    const fed = steps.find((step) => step.state.status?.feed?.kind === 'external');

    expect(slotOf(fed?.state.status?.slots ?? [], 255, 254)).toMatchObject({ present: true, in_use: true });
  });

  it('mark the slot that feeds the extruder (print-ams)', () => {
    const slots = stepAt(replay('print-ams'), '22:40:00').state.status?.slots ?? [];

    expect(slots.filter((slot) => slot.in_use).map((slot) => [slot.ams_id, slot.tray_id])).toEqual([[0, 0]]);
  });

  it('take vt_tray when there is no vir_slot', () => {
    const status = decodeStatus({
      vt_tray: { id: '254', tray_type: 'PLA', tray_color: 'FFFFFF', cali_idx: 2 },
    });

    expect(slotOf(status.slots, 255, 254)).toMatchObject({
      tray_type: 'PLA',
      tray_color: 'FFFFFF',
      cali_idx: 2,
    });
  });
});

describe('the feed while the AMS reads a slot', () => {
  const insert = replay('slot-insert');
  const feedAt = (steps: Step[], time: string): Feed | undefined => stepAt(steps, time).state.status?.feed;
  /** What the report itself names: snow of the extruder. */
  const rawSnow = (steps: Step[], time: string): unknown => {
    const print = stepAt(steps, time).line.payload as {
      print?: { device?: { extruder?: { info?: unknown[] } } };
    };
    return (print.print?.device?.extruder?.info?.[0] as { snow?: unknown } | undefined)?.snow;
  };

  it.each([
    // [time, raw snow, what happens]
    ['23:42:54', 0, 'a third-party spool pushed into slot 0: slot 0 at 21 with its read bit'],
    ['23:43:21', 0, 'the screen’s ams_get_rfid on slot 0: slot 0 at 21 with its read bit'],
    ['23:45:22', 1, 'a spool pushed into slot 1: slot 1 at 21 with its read bit'],
    ['23:45:24', 0, 'slot 1 read: snow names slot 0 (at 27, no read bit of its own) for a moment'],
    ['23:49:21', 0, 'slot 1 read again: snow names slot 0 for a moment'],
    ['23:50:54', 3, 'a Bambu spool pushed into slot 3: slot 3 at 21 with its read bit'],
  ])('is none at %s although snow is %s (%s)', (time, snow) => {
    expect(rawSnow(insert, time)).toBe(snow);
    expect(feedAt(insert, time)).toEqual({ kind: 'none' });
    expect((stepAt(insert, time).state.status?.slots ?? []).some((slot) => slot.in_use)).toBe(false);
  });

  it('keeps a loaded slot, which sits at 27 with its hall bit (filament-change, print-ams)', () => {
    const change = replay('filament-change');
    expect(feedAt(change, '23:24:43')).toEqual({ kind: 'ams', unit: 0, slot: 0 });
    expect(slotOf(stepAt(change, '23:24:43').state.status?.slots ?? [], 0, 0)).toMatchObject({
      state: 27,
      hall_out: true,
      reading: false,
      in_use: true,
    });
    expect(feedAt(change, '23:31:30')).toEqual({ kind: 'ams', unit: 0, slot: 3 });
    expect(feedAt(replay('print-ams'), '22:40:00')).toEqual({ kind: 'ams', unit: 0, slot: 0 });
  });

  it('still names the slot during the fill-level estimation after a Bambu read (no history to tell it from a load)', () => {
    expect(feedAt(insert, '23:51:06')).toEqual({ kind: 'ams', unit: 0, slot: 3 });
    expect(feedAt(insert, '23:51:30')).toEqual({ kind: 'none' });
  });

  it('decodes the read and hall bits of every slot', () => {
    const slots = stepAt(insert, '23:43:21').state.status?.slots ?? [];
    expect(slotOf(slots, 0, 0)).toMatchObject({ state: 21, reading: true, hall_out: true });
    expect(slotOf(slots, 0, 3)).toMatchObject({ state: 11, reading: false, hall_out: false });
    expect(slotOf(slots, 255, 254)).toMatchObject({ reading: null, hall_out: null });
  });

  /** A report as HARDWARE.md describes it: snow, the trays of AMS 0 and its read bits. */
  const report = (
    feed: { snow?: number; trayNow?: string },
    states: number[],
    readingBits = '0',
    gcodeState = 'IDLE',
  ) =>
    decodeStatus({
      gcode_state: gcodeState,
      ...(feed.snow === undefined ? {} : { device: { extruder: { info: [{ snow: feed.snow }] } } }),
      ams: {
        tray_exist_bits: 'f',
        tray_reading_bits: readingBits,
        ...(feed.trayNow === undefined ? {} : { tray_now: feed.trayNow }),
        ams: [{ id: '0', tray: states.map((state, id) => ({ id: String(id), state })) }],
      },
    });

  it('follows HARDWARE.md: a slot read is no feed, a loaded slot is one, a print is never masked', () => {
    // ams_get_rfid on slot 1: snow and tray_now point to it while it is read.
    expect(report({ snow: 1 }, [11, 5, 11, 11], '2').feed).toEqual({ kind: 'none' });
    expect(report({ snow: 1 }, [11, 1, 11, 11]).feed).toEqual({ kind: 'none' });
    expect(report({ trayNow: '1' }, [11, 21, 11, 11]).feed).toEqual({ kind: 'none' });
    // Another slot of the same AMS while one is read: the AMS reads only with an empty extruder.
    expect(report({ snow: 0 }, [27, 5, 11, 11], '2').feed).toEqual({ kind: 'none' });
    // Loaded: 27 without a read bit.
    expect(report({ snow: 1 }, [11, 27, 11, 11]).feed).toEqual({ kind: 'ams', unit: 0, slot: 1 });
    // During a print nothing is masked, nor is the external spool.
    expect(report({ snow: 1 }, [11, 5, 11, 11], '2', 'RUNNING').feed).toEqual({
      kind: 'ams',
      unit: 0,
      slot: 1,
    });
    expect(report({ snow: 0xff00 }, [11, 5, 11, 11], '2').feed).toEqual({ kind: 'external' });
    // A read on AMS 1 does not mask a slot of AMS 0 (bits 4–7 belong to AMS 1).
    expect(report({ snow: 1 }, [11, 27, 11, 11], '10').feed).toEqual({ kind: 'ams', unit: 0, slot: 1 });
  });
});

describe('ams_select_slot and ams_get_rfid', () => {
  it('carry exactly sequence_id, command, ams_id and slot_id (HARDWARE.md, as the printer echoes them)', () => {
    const echo = recordedReply('slot-insert', 'ams_get_rfid');
    const print = buildAmsGetRfidCommand('402', { amsId: 0, trayId: 0 }).payload.print;

    expect(print).toEqual({ sequence_id: '402', command: 'ams_get_rfid', ams_id: 0, slot_id: 0 });
    expect(echo).toMatchObject({ ams_id: 0, slot_id: 0, command: 'ams_get_rfid', sequence_id: '402' });
    expect(buildAmsSelectSlotCommand('7', { amsId: 1, trayId: 3 })).toEqual({
      namespace: 'print',
      command: 'ams_select_slot',
      sequenceId: '7',
      payload: { print: { sequence_id: '7', command: 'ams_select_slot', ams_id: 1, slot_id: 3 } },
    });
    expect(recordedReply('slot-insert', 'ams_select_slot')).toMatchObject({ ams_id: 0, slot_id: 0 });
  });

  it('address an AMS HT by its id', () => {
    expect(buildAmsGetRfidCommand('1', { amsId: 128, trayId: 0 }).payload.print).toMatchObject({
      ams_id: 128,
      slot_id: 0,
    });
  });

  it('refuse the external holder, which has no feeder and no reader, and addresses that are none', () => {
    expect(errorText(() => buildAmsSelectSlotCommand('1', { amsId: 255, trayId: 254 }))).toContain(
      'Only an AMS slot',
    );
    expect(errorText(() => buildAmsGetRfidCommand('1', { amsId: 255, trayId: 254 }))).toContain(
      'no tag reader',
    );
    expect(errorText(() => buildAmsGetRfidCommand('1', { amsId: 0, trayId: 4 }))).toContain('neither');
    expect(errorText(() => buildAmsGetRfidCommand('1', { amsId: 128, trayId: 1 }))).toContain('neither');
  });
});

describe('ams_filament_setting', () => {
  it.each([
    ['2026-12-16T23-04-00-770Z-send-ams-filament-setting.ndjson.gz', '20036', PLA_ORANGE],
    [
      '2026-12-16T23-06-44-408Z-send-ams-filament-setting.ndjson.gz',
      '43686',
      {
        tray_type: 'TPU-AMS',
        tray_info_idx: 'GFU98',
        tray_color: '161616FF',
        nozzle_temp_min: 200,
        nozzle_temp_max: 250,
      },
    ],
  ])('is the request recorded in %s, field by field and in order', (file, sequenceId, setting) => {
    const command = buildAmsFilamentSettingCommand(sequenceId, { amsId: 0, trayId: 2 }, setting);

    expect(encodePrinterCommand(command.payload)).toBe(JSON.stringify(sentRequest(file)));
    expect(command).toMatchObject({ namespace: 'print', command: 'ams_filament_setting', sequenceId });
  });

  it('writes the external holder as Bambu Studio did in print-external (the echo at 00:07:02)', () => {
    const echo = recordedReply('print-external', 'ams_filament_setting');
    const { result: _result, ...sent } = echo;
    const print = buildAmsFilamentSettingCommand(
      String(echo.sequence_id),
      { amsId: 255, trayId: 254 },
      {
        tray_type: String(echo.tray_type),
        tray_info_idx: String(echo.tray_info_idx),
        tray_color: String(echo.tray_color),
        nozzle_temp_min: Number(echo.nozzle_temp_min),
        nozzle_temp_max: Number(echo.nozzle_temp_max),
      },
    ).payload.print;

    expect(echo).toMatchObject({ ams_id: 255, tray_id: 0, slot_id: 0, result: 'success' });
    // The same fields and values; the printer echoes the colour in lower case.
    expect({ ...print, tray_color: String(print?.tray_color).toLowerCase() }).toEqual(sent);
  });

  it('keeps an AMS slot to the seven fields, without slot_id', () => {
    expect(
      buildAmsFilamentSettingCommand('1', { amsId: 1, trayId: 2 }, PLA_ORANGE).payload.print,
    ).not.toHaveProperty('slot_id');
  });

  it('addresses an AMS HT by its id', () => {
    expect(
      buildAmsFilamentSettingCommand('1', { amsId: 128, trayId: 0 }, PLA_ORANGE).payload.print,
    ).toMatchObject({ ams_id: 128, tray_id: 0 });
  });

  it('upper-cases the colour and trims the material', () => {
    const print = buildAmsFilamentSettingCommand(
      '1',
      { amsId: 1, trayId: 3 },
      { ...PLA_ORANGE, tray_type: ' PETG ', tray_color: 'ffaa00ff' },
    ).payload.print;

    expect(print).toMatchObject({ tray_type: 'PETG', tray_color: 'FFAA00FF' });
  });

  it.each([
    [{ amsId: 4, trayId: 0 }, 'neither an AMS slot'],
    [{ amsId: 0, trayId: 4 }, 'neither an AMS slot'],
    [{ amsId: 255, trayId: 0 }, 'neither an AMS slot'],
    [{ amsId: 128, trayId: 1 }, 'neither an AMS slot'],
    [{ amsId: 0.5, trayId: 0 }, 'neither an AMS slot'],
  ])('refuses the address %o', (address, text) => {
    expect(errorText(() => buildAmsFilamentSettingCommand('1', address, PLA_ORANGE))).toContain(text);
  });

  it.each([
    [{ tray_type: '' }, 'material'],
    [{ tray_type: 'PLA/PETG' }, 'material'],
    [{ tray_info_idx: 'G' }, 'filament ID'],
    [{ tray_color: 'FFAA00' }, 'colour'],
    [{ tray_color: '#FFAA00F' }, 'colour'],
    [{ nozzle_temp_min: 230, nozzle_temp_max: 190 }, 'temperatures'],
    [{ nozzle_temp_min: 190.5 }, 'temperatures'],
    [{ nozzle_temp_max: 600 }, 'temperatures'],
  ])('refuses the values %o', (change, text) => {
    expect(
      errorText(() =>
        buildAmsFilamentSettingCommand('1', { amsId: 0, trayId: 0 }, { ...PLA_ORANGE, ...change }),
      ),
    ).toContain(text);
  });
});

describe('extrusion_cali_get and its answer', () => {
  it('is the request recorded in send-cali-get', () => {
    const command = buildExtrusionCaliGetCommand('72012', 0.4);

    expect(encodePrinterCommand(command.payload)).toBe(
      JSON.stringify(sentRequest(recordingFile('send-cali-get'))),
    );
  });

  it('hands out the answer with its K profiles', () => {
    const answer = readRecording(recordingFile('send-cali-get')).find(
      (line) =>
        line.topic.endsWith('/report') &&
        isObject(line.payload) &&
        isObject(line.payload.print) &&
        line.payload.print.command === 'extrusion_cali_get',
    );
    const reply = parseCommandReply(answer?.payload);

    expect(reply).toMatchObject({ command: 'extrusion_cali_get', sequence_id: '72012', ok: true });
    expect(parseKProfiles(reply?.body ?? {})).toEqual([
      {
        cali_idx: 0,
        filament_id: 'GFG00',
        name: 'Bambu PETG Basic',
        k_value: '0.029000',
        nozzle_diameter: 0.4,
        extruder_id: 0,
      },
    ]);
  });

  it('leaves out entries it cannot use', () => {
    expect(
      parseKProfiles({
        filaments: [
          { cali_idx: -1, filament_id: 'GFA00' },
          { cali_idx: 3 },
          'junk',
          { cali_idx: '4', filament_id: 'GFA00', nozzle_diameter: '0.6' },
        ],
      }),
    ).toEqual([
      {
        cali_idx: 4,
        filament_id: 'GFA00',
        name: null,
        k_value: null,
        nozzle_diameter: 0.6,
        extruder_id: null,
      },
    ]);
    expect(parseKProfiles({})).toEqual([]);
  });

  it('formats the nozzle diameter as the printer writes it', () => {
    expect([0.2, 0.4, 0.6, 0.8].map(formatNozzleDiameter)).toEqual(['0.2', '0.4', '0.6', '0.8']);
    expect(errorText(() => formatNozzleDiameter(0))).toContain('nozzle diameter');
  });
});

describe('extrusion_cali_sel', () => {
  it('carries the global tray number, the slot and the profile as Bambu Studio sends them', () => {
    const command = buildExtrusionCaliSelCommand('9', {
      amsId: 1,
      trayId: 3,
      caliIdx: 2,
      filamentId: 'GFG00',
      nozzleDiameter: 0.4,
    });

    expect(encodePrinterCommand(command.payload)).toBe(
      '{"print":{"sequence_id":"9","command":"extrusion_cali_sel","tray_id":7,"ams_id":1,"slot_id":3,' +
        '"cali_idx":2,"filament_id":"GFG00","nozzle_diameter":"0.4"}}',
    );
  });

  it('names the external holder 254 with slot 0, and takes -1 for the printer default', () => {
    const print = buildExtrusionCaliSelCommand('9', {
      amsId: 255,
      trayId: 254,
      caliIdx: -1,
      filamentId: 'GFL99',
      nozzleDiameter: 0.4,
    }).payload.print;

    expect(print).toMatchObject({ tray_id: 254, ams_id: 255, slot_id: 0, cali_idx: -1 });
    // As Bambu Studio sent it in print-external (the echo at 00:07:02).
    const {
      result: _result,
      reason: _reason,
      ...sent
    } = recordedReply('print-external', 'extrusion_cali_sel');
    const studio = buildExtrusionCaliSelCommand(String(sent.sequence_id), {
      amsId: 255,
      trayId: 254,
      caliIdx: Number(sent.cali_idx),
      filamentId: String(sent.filament_id),
      nozzleDiameter: Number(sent.nozzle_diameter),
    }).payload.print;
    expect(studio).toEqual(sent);
    expect(globalTrayId({ amsId: 128, trayId: 0 })).toBe(128);
    expect(globalTrayId({ amsId: 0, trayId: 2 })).toBe(2);
  });

  it('refuses a K profile below -1 and a filament ID that is none', () => {
    const base = { amsId: 0, trayId: 0, caliIdx: 0, filamentId: 'GFL99', nozzleDiameter: 0.4 };

    expect(errorText(() => buildExtrusionCaliSelCommand('1', { ...base, caliIdx: -2 }))).toContain(
      'K profile',
    );
    expect(errorText(() => buildExtrusionCaliSelCommand('1', { ...base, filamentId: '' }))).toContain(
      'filament ID',
    );
  });
});

describe('chooseKProfile', () => {
  const profile = (
    cali_idx: number,
    filament_id: string,
    nozzle_diameter: number | null,
    name = 'P',
  ): KProfile => ({
    cali_idx,
    filament_id,
    name,
    k_value: '0.02',
    nozzle_diameter,
    extruder_id: 0,
  });
  const profiles = [
    profile(0, 'GFG00', 0.4, 'Bambu PETG Basic'),
    profile(1, 'GFG00', 0.6, 'Bambu PETG Basic 0.6'),
    profile(2, 'GFL99', 0.4, 'Generic PLA A'),
    profile(3, 'GFL99', 0.4, 'Generic PLA B'),
    profile(4, 'GFA00', null),
  ];

  it('takes the one profile with the filament ID and the nozzle', () => {
    expect(chooseKProfile(profiles, 'GFG00', 0.4)).toEqual({
      cali_idx: 0,
      reason: 'matched',
      name: 'Bambu PETG Basic',
    });
    expect(chooseKProfile(profiles, 'gfg00', 0.6)).toMatchObject({ cali_idx: 1, reason: 'matched' });
  });

  it('falls back to the printer default for none or several', () => {
    expect(chooseKProfile(profiles, 'GFU98', 0.4)).toEqual({ cali_idx: -1, reason: 'none', name: null });
    expect(chooseKProfile(profiles, 'GFG00', 0.2)).toMatchObject({ cali_idx: -1, reason: 'none' });
    expect(chooseKProfile(profiles, 'GFA00', 0.4)).toMatchObject({ cali_idx: -1, reason: 'none' });
    expect(chooseKProfile(profiles, 'GFL99', 0.4)).toEqual({ cali_idx: -1, reason: 'ambiguous', name: null });
    expect(chooseKProfile(profiles, 'GFG00', null)).toMatchObject({ cali_idx: -1, reason: 'none' });
    expect(chooseKProfile([], 'GFG00', 0.4)).toMatchObject({ cali_idx: -1, reason: 'none' });
  });
});
