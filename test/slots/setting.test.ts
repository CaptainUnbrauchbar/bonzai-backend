// The pure parts of the slot assignment: what a spool means for its slot, and the rules of the watcher.

import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import { bambuSpoolIdOf, releaseReason, verificationOf } from '../../src/services/slots/rules.ts';
import { defaultNozzleTemperatures, slotSettingOfSpool } from '../../src/services/slots/setting.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { slot, spool } from './fixtures.ts';

const UUID = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';

describe('slotSettingOfSpool', () => {
  it('takes material, filament ID, colour and the temperatures of the spool', () => {
    expect(slotSettingOfSpool(spool())).toEqual({
      tray_type: 'PETG',
      tray_info_idx: 'GFG99',
      tray_color: '1A1A1AFF',
      nozzle_temp_min: 230,
      nozzle_temp_max: 250,
    });
  });

  it('falls back to the default of the material family without both temperatures', () => {
    expect(slotSettingOfSpool(spool({ nozzle_temp_max: null }))).toMatchObject({
      nozzle_temp_min: 220,
      nozzle_temp_max: 260,
    });
    expect(slotSettingOfSpool(spool({ nozzle_temp_min: 260, nozzle_temp_max: 240 }))).toMatchObject({
      nozzle_temp_min: 220,
    });
  });

  it.each([
    ['PLA', [190, 230]],
    ['PLA-CF', [190, 230]],
    ['PETG HF', [220, 260]],
    ['abs', [240, 270]],
    ['ASA', [240, 270]],
    ['TPU', [200, 250]],
    ['PA6-CF', [260, 290]],
    ['PC', [260, 290]],
    ['PCTG', [190, 250]],
    ['PVA', [190, 250]],
  ])('knows the default nozzle temperatures of %s', (material, range) => {
    expect(defaultNozzleTemperatures(material)).toEqual(range);
  });

  it.each([
    [{ material: null }, 'has no material'],
    [{ material: '  ' }, 'has no material'],
    [{ filament_id: null }, 'has no filament ID'],
    [{ color_hex: null }, 'has no colour'],
  ])('refuses a spool with %o', (change, words) => {
    let error: unknown = null;
    try {
      slotSettingOfSpool(spool(change));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(409);
    expect((error as AppError).text(API_MESSAGES.en)).toContain(words);
    expect((error as AppError).text(API_MESSAGES.de)).toContain('PETG Black');
  });
});

describe('the rules of the watcher', () => {
  const manual = { ams_id: 0, source: 'manual' as const, tray_uuid: null };
  const bambu = { ams_id: 0, source: 'bambu' as const, tray_uuid: UUID };

  it('releases an AMS slot reported empty, never on an unknown presence or an unreported slot', () => {
    expect(releaseReason(manual, slot(0, 0, { present: false, state: 10 }))).toBe('removed');
    expect(releaseReason(bambu, slot(0, 0, { present: false }))).toBe('removed');
    expect(releaseReason(manual, slot(0, 0, { present: null }))).toBeNull();
    expect(releaseReason(manual, undefined)).toBeNull();
    expect(releaseReason(manual, slot(0, 0))).toBeNull();
  });

  it('never releases the external holder by itself', () => {
    const external = { ams_id: 255, source: 'manual' as const, tray_uuid: null };

    expect(releaseReason(external, slot(255, 254, { present: false }))).toBeNull();
    expect(releaseReason(external, slot(255, 254, { bambu: true, tray_uuid: UUID }))).toBeNull();
  });

  it('releases a slot of another spool that now shows an original Bambu spool', () => {
    expect(releaseReason(manual, slot(0, 0, { bambu: true, tray_uuid: UUID }))).toBe('bambu_spool');
    expect(releaseReason(manual, slot(0, 0, { bambu: null }))).toBeNull();
  });

  it('releases a Bambu slot that shows another spool ID or no Bambu spool', () => {
    expect(releaseReason(bambu, slot(0, 0, { bambu: true, tray_uuid: UUID }))).toBeNull();
    expect(releaseReason(bambu, slot(0, 0, { bambu: true, tray_uuid: null }))).toBeNull();
    expect(releaseReason(bambu, slot(0, 0, { bambu: null, tray_uuid: null }))).toBeNull();
    expect(releaseReason(bambu, slot(0, 0, { bambu: true, tray_uuid: 'F'.repeat(32) }))).toBe('tray_changed');
    expect(releaseReason(bambu, slot(0, 0, { bambu: false }))).toBe('tray_changed');
  });

  it('waits until the AMS has read the slot before it decides on its tag fields', () => {
    for (const state of [1, 5, 17, 21, 27]) {
      expect(releaseReason(bambu, slot(0, 0, { state, bambu: false, tray_uuid: null }))).toBeNull();
      expect(releaseReason(manual, slot(0, 0, { state, bambu: true, tray_uuid: UUID }))).toBeNull();
    }
  });

  it('assigns by itself only an original Bambu spool in an AMS slot', () => {
    expect(bambuSpoolIdOf(slot(0, 1, { bambu: true, tray_uuid: UUID }))).toBe(UUID);
    expect(bambuSpoolIdOf(slot(0, 1, { bambu: true, tray_uuid: UUID, present: false }))).toBeNull();
    expect(bambuSpoolIdOf(slot(0, 1, { bambu: false }))).toBeNull();
    expect(bambuSpoolIdOf(slot(255, 254, { bambu: true, tray_uuid: UUID }))).toBeNull();
  });

  it('tells an emptied slot and a read from the tray state, never for the external holder', () => {
    expect(verificationOf(slot(0, 1, { present: false, state: 10 }))).toBe('emptied');
    for (const state of [1, 5, 17, 21]) expect(verificationOf(slot(0, 1, { state }))).toBe('read');
    for (const state of [3, 11, 27]) expect(verificationOf(slot(0, 1, { state }))).toBeNull();
    expect(verificationOf(slot(0, 1, { state: null, present: null }))).toBeNull();
    expect(verificationOf(slot(255, 254, { present: false }))).toBeNull();
  });
});
