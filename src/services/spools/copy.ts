// The spool copy in the database: the SQL for `spool_copy` and `spool_sync` (migrations 0006, 0011). No rules here –
// service.ts decides when the copy changes.

import type { Database, SqlValue } from '../../db/database.ts';
import type { AppFailure } from '../../shared/spools.ts';
import type { CopyRow } from './mapping.ts';

const COLUMNS = [
  'app_id',
  'name',
  'material',
  'color_name',
  'color_hex',
  'maker',
  'diameter_mm',
  'nozzle_temp_min',
  'nozzle_temp_max',
  'bed_temp_min',
  'bed_temp_max',
  'quantity_g',
  'nominal_weight_g',
  'nfc_uid',
  'bambu_tray_uuid',
  'tray_info_idx',
  'filament_id',
  'slicer_preset',
  'updated_at',
  'synced_at',
] as const satisfies readonly (keyof CopyRow)[];

const SELECT = `SELECT ${COLUMNS.join(', ')} FROM spool_copy`;
const INSERT = `INSERT INTO spool_copy (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`;

const values = (row: CopyRow): SqlValue[] => COLUMNS.map((column) => row[column] ?? null);

export type SyncRecord = {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: AppFailure | null;
  lastErrorAt: string | null;
};

export type SpoolCopyStore = ReturnType<typeof createSpoolCopyStore>;

export function createSpoolCopyStore(db: Database) {
  return {
    /** Replaces the whole copy and notes the success, in one transaction. */
    replaceAll(rows: readonly CopyRow[], attemptAt: string, syncedAt: string): void {
      db.transaction(() => {
        db.run('DELETE FROM spool_copy');
        for (const row of rows) db.run(INSERT, ...values(row));
        db.run(
          'UPDATE spool_sync SET last_attempt_at = ?, last_success_at = ?, last_error = NULL, last_error_at = NULL WHERE id = 1',
          attemptAt,
          syncedAt,
        );
      });
    },

    /**
     * Writes one row from the app's answer to a create or a link. The app has just given this spool its tag UID or
     * AMS spool ID, so a row of the copy that still holds the same value is out of date and loses it.
     */
    upsert(row: CopyRow): void {
      db.transaction(() => {
        if (row.nfc_uid !== null) {
          db.run(
            'UPDATE spool_copy SET nfc_uid = NULL WHERE nfc_uid = ? AND app_id <> ?',
            row.nfc_uid,
            row.app_id,
          );
        }
        if (row.bambu_tray_uuid !== null) {
          db.run(
            'UPDATE spool_copy SET bambu_tray_uuid = NULL WHERE bambu_tray_uuid = ? AND app_id <> ?',
            row.bambu_tray_uuid,
            row.app_id,
          );
        }
        db.run('DELETE FROM spool_copy WHERE app_id = ?', row.app_id);
        db.run(INSERT, ...values(row));
      });
    },

    /**
     * What the app says is left on a spool after a booking (AP-34): the copy follows at once, without waiting for the
     * next refresh. A spool the copy does not have stays out of it.
     */
    setQuantity(appId: number, quantityG: number, syncedAt: string): void {
      db.run(
        'UPDATE spool_copy SET quantity_g = ?, synced_at = ? WHERE app_id = ?',
        quantityG,
        syncedAt,
        appId,
      );
    },

    recordFailure(attemptAt: string, failure: AppFailure): void {
      db.run(
        'UPDATE spool_sync SET last_attempt_at = ?, last_error = ?, last_error_at = ? WHERE id = 1',
        attemptAt,
        failure,
        attemptAt,
      );
    },

    sync(): SyncRecord {
      const row = db.get<{
        last_attempt_at: string | null;
        last_success_at: string | null;
        last_error: string | null;
        last_error_at: string | null;
      }>('SELECT last_attempt_at, last_success_at, last_error, last_error_at FROM spool_sync WHERE id = 1');
      return {
        lastAttemptAt: row?.last_attempt_at ?? null,
        lastSuccessAt: row?.last_success_at ?? null,
        lastError: (row?.last_error as AppFailure | null | undefined) ?? null,
        lastErrorAt: row?.last_error_at ?? null,
      };
    },

    count(): number {
      return db.get<{ n: number }>('SELECT count(*) AS n FROM spool_copy')?.n ?? 0;
    },

    byId(id: number): CopyRow | null {
      return db.get<CopyRow>(`${SELECT} WHERE app_id = ?`, id) ?? null;
    },

    byNfcUid(uid: string): CopyRow | null {
      return db.get<CopyRow>(`${SELECT} WHERE nfc_uid = ?`, uid) ?? null;
    },

    byTrayUuid(uuid: string): CopyRow | null {
      return db.get<CopyRow>(`${SELECT} WHERE bambu_tray_uuid = ?`, uuid) ?? null;
    },

    /** All rows by name; the search filters them in the service (a workshop has a few hundred spools at most). */
    all(): CopyRow[] {
      return db.all<CopyRow>(`${SELECT} ORDER BY name COLLATE NOCASE, app_id`);
    },
  };
}
