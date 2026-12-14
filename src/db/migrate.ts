// Schema changes are numbered SQL files in `migrations/` (`0001_name.sql`, `0002_…`), applied in order, each in
// one transaction, and recorded in the table `schema_migrations`. A migration that has been released is never
// changed: the runner keeps a checksum and refuses to start when a file differs from what was applied.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isoNow } from '../lib/time.ts';
import type { Database } from './database.ts';

export type Migration = { version: number; name: string; sql: string; checksum: string };

/** The migrations of the bridge. The path is the same from `src/db/` and from `dist/db/`. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/** Line endings do not count: the same file checked out on Windows and on Linux has the same checksum. */
function checksumOf(sql: string): string {
  return createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex');
}

/**
 * Reads the migration files of a folder in order. The numbers must start at 0001 and have no gaps; every other
 * `.sql` file name is an error, so that a typo cannot make a migration disappear. A missing folder has none.
 */
export function readMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  if (!existsSync(dir)) return [];

  const migrations = readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => {
      const match = FILE_NAME.exec(file);
      if (!match) throw new MigrationError(`${file}: a migration is named like 0001_short_name.sql`);
      const sql = readFileSync(join(dir, file), 'utf8');
      return { version: Number(match[1]), name: match[2] as string, sql, checksum: checksumOf(sql) };
    });

  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new MigrationError(
        `Migration ${String(index + 1).padStart(4, '0')} is missing or exists twice: the numbers must count up from 0001 without gaps`,
      );
    }
  });
  return migrations;
}

type AppliedRow = { version: number; name: string; checksum: string };

/**
 * Brings the database up to the given migrations and returns the ones it applied now.
 *
 * Refuses, without changing anything, when the database does not match the files: a migration that was changed
 * after it was applied, or a database that is newer than this version of the bridge.
 */
export function migrate(db: Database, migrations: Migration[] = readMigrations()): Migration[] {
  db.exec(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version INTEGER PRIMARY KEY,
       name TEXT NOT NULL,
       checksum TEXT NOT NULL,
       applied_at TEXT NOT NULL
     ) STRICT`,
  );

  const applied = db.all<AppliedRow>(
    'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
  );
  for (const row of applied) {
    const migration = migrations[row.version - 1];
    if (!migration) {
      throw new MigrationError(
        `The database has migration ${row.version} (${row.name}), which this version of the bridge does not know. ` +
          'It was written by a newer version; start that one, or restore a backup.',
      );
    }
    if (migration.name !== row.name || migration.checksum !== row.checksum) {
      throw new MigrationError(
        `Migration ${row.version} (${row.name}) was changed after it had been applied. ` +
          'A released migration must never change; add a new one instead.',
      );
    }
  }

  const pending = migrations.slice(applied.length);
  for (const migration of pending) {
    db.transaction(() => {
      db.exec(migration.sql);
      db.run(
        'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
        migration.version,
        migration.name,
        migration.checksum,
        isoNow(),
      );
    });
  }
  return pending;
}
