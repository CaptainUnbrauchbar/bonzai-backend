// Values for the tests of the slot assignment.

import type { SlotDetail } from '../../src/services/printer/model.ts';
import type { Spool } from '../../src/shared/spools.ts';

/** A spool of the copy: the fake app's PETG Black, with a few values changed for the tests. */
export const spool = (change: Partial<Spool> = {}): Spool => ({
  id: 7,
  name: 'PETG Black',
  material: 'petg ',
  color_name: 'Black',
  color_hex: '#1a1a1a',
  maker: 'eSUN',
  diameter_mm: 1.75,
  nozzle_temp_min: 229.6,
  nozzle_temp_max: 250,
  bed_temp_min: null,
  bed_temp_max: null,
  quantity_g: 930,
  nominal_weight_g: 1000,
  nfc_uid: null,
  bambu_tray_uuid: null,
  tray_info_idx: 'GFG99',
  filament_id: 'GFG99',
  updated_at: '2026-12-18T10:00:00Z',
  synced_at: '2026-12-18T12:00:00Z',
  ...change,
});

/** A slot as a report shows it: a ready third-party PLA spool unless changed. */
export const slot = (amsId: number, trayId: number, change: Partial<SlotDetail> = {}): SlotDetail => ({
  ams_id: amsId,
  tray_id: trayId,
  state: amsId === 255 ? null : 11,
  present: amsId === 255 ? null : true,
  tray_type: 'PLA',
  tray_info_idx: 'GFL99',
  tray_color: 'FFFFFFFF',
  nozzle_temp_min: 190,
  nozzle_temp_max: 230,
  tray_uuid: null,
  tag_uid: null,
  cali_idx: -1,
  remain: -1,
  bambu: false,
  in_use: false,
  reading: amsId === 255 ? null : false,
  hall_out: amsId === 255 ? null : false,
  ...change,
});
