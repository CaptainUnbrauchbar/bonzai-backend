// The spools in the slots in the database: the SQL for `slot_assignment` (migration 0007). No rules here –
// service.ts decides when an assignment begins and ends.

import type { Database } from '../../db/database.ts';
import type { SlotAssignmentSource } from '../../shared/slots.ts';

export type AssignmentRow = {
  ams_id: number;
  tray_id: number;
  spool_id: number;
  source: SlotAssignmentSource;
  tray_uuid: string | null;
  assigned_at: string;
  cali_idx: number | null;
  /** The nozzle diameter (mm) `cali_idx` was chosen for; `null` when unknown (migration 0018). */
  cali_nozzle: number | null;
};

const SELECT =
  'SELECT ams_id, tray_id, spool_id, source, tray_uuid, assigned_at, cali_idx, cali_nozzle FROM slot_assignment';

export type SlotAssignmentStore = ReturnType<typeof createSlotAssignmentStore>;

export function createSlotAssignmentStore(db: Database) {
  return {
    all(): AssignmentRow[] {
      return db.all<AssignmentRow>(`${SELECT} ORDER BY ams_id, tray_id`);
    },

    get(amsId: number, trayId: number): AssignmentRow | null {
      return db.get<AssignmentRow>(`${SELECT} WHERE ams_id = ? AND tray_id = ?`, amsId, trayId) ?? null;
    },

    /**
     * Puts a spool into a slot, in one transaction: whatever the slot held is replaced, and the spool leaves another
     * slot it sat in. Returns the rows that ended: the spool's in that other slot (`moved`) and the slot's own of
     * another spool (`replaced`).
     */
    put(row: AssignmentRow): { moved: AssignmentRow | null; replaced: AssignmentRow | null } {
      return db.transaction(() => {
        const previous =
          db.get<AssignmentRow>(
            `${SELECT} WHERE ams_id = ? AND tray_id = ? AND spool_id <> ?`,
            row.ams_id,
            row.tray_id,
            row.spool_id,
          ) ?? null;
        const elsewhere =
          db.get<AssignmentRow>(
            `${SELECT} WHERE spool_id = ? AND NOT (ams_id = ? AND tray_id = ?)`,
            row.spool_id,
            row.ams_id,
            row.tray_id,
          ) ?? null;
        db.run('DELETE FROM slot_assignment WHERE spool_id = ?', row.spool_id);
        db.run('DELETE FROM slot_assignment WHERE ams_id = ? AND tray_id = ?', row.ams_id, row.tray_id);
        db.run(
          'INSERT INTO slot_assignment (ams_id, tray_id, spool_id, source, tray_uuid, assigned_at, cali_idx, cali_nozzle) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          row.ams_id,
          row.tray_id,
          row.spool_id,
          row.source,
          row.tray_uuid,
          row.assigned_at,
          row.cali_idx,
          row.cali_nozzle,
        );
        return { moved: elsewhere, replaced: previous };
      });
    },

    /**
     * Keeps a new K-profile choice for a slot with a spool the bridge wrote (never a `bambu` row), with the nozzle
     * diameter it was chosen for. Returns whether a row took it.
     */
    setCaliIdx(amsId: number, trayId: number, caliIdx: number, caliNozzle: number | null): boolean {
      return (
        db.run(
          "UPDATE slot_assignment SET cali_idx = ?, cali_nozzle = ? WHERE ams_id = ? AND tray_id = ? AND source <> 'bambu'",
          caliIdx,
          caliNozzle,
          amsId,
          trayId,
        ).changes > 0
      );
    },

    /** Forgets the assignment of a slot; returns it, or `null` when the slot had none. */
    remove(amsId: number, trayId: number): AssignmentRow | null {
      return db.transaction(() => {
        const row =
          db.get<AssignmentRow>(`${SELECT} WHERE ams_id = ? AND tray_id = ?`, amsId, trayId) ?? null;
        if (row) db.run('DELETE FROM slot_assignment WHERE ams_id = ? AND tray_id = ?', amsId, trayId);
        return row;
      });
    },
  };
}
