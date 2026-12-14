import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';
import { DATABASE_FILE, openBridgeDatabase } from '../../src/db/index.ts';
import { migrate, MigrationError, readMigrations, type Migration } from '../../src/db/migrate.ts';

let dir: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridge-migrations-'));
  db = openDatabase(':memory:');
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const write = (file: string, sql: string) => writeFileSync(join(dir, file), sql);
const tables = () =>
  db
    .all<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .map((row) => row.name);
const versions = () =>
  db.all<{ version: number }>('SELECT version FROM schema_migrations').map((row) => row.version);

describe('readMigrations', () => {
  it('reads the files in order, whatever the order in the folder', () => {
    write('0002_plate.sql', 'CREATE TABLE plate (id INTEGER PRIMARY KEY) STRICT;');
    write('0001_jobs.sql', 'CREATE TABLE jobs (id INTEGER PRIMARY KEY) STRICT;');
    write('notes.txt', 'not a migration');

    expect(readMigrations(dir).map(({ version, name }) => [version, name])).toEqual([
      [1, 'jobs'],
      [2, 'plate'],
    ]);
  });

  it('has none for a folder that does not exist', () => {
    expect(readMigrations(join(dir, 'nowhere'))).toEqual([]);
  });

  it.each(['1_jobs.sql', '0001-jobs.sql', '0001_Jobs.sql', 'jobs.sql'])(
    'refuses the file name %s',
    (file) => {
      write(file, 'SELECT 1;');

      expect(() => readMigrations(dir)).toThrow(MigrationError);
    },
  );

  it('refuses a gap in the numbers', () => {
    write('0001_jobs.sql', 'SELECT 1;');
    write('0003_plate.sql', 'SELECT 1;');

    expect(() => readMigrations(dir)).toThrow(/Migration 0002 is missing/);
  });

  it('refuses the same number twice', () => {
    write('0001_jobs.sql', 'SELECT 1;');
    write('0001_plate.sql', 'SELECT 1;');

    expect(() => readMigrations(dir)).toThrow(MigrationError);
  });

  it('gives a file the same checksum with Windows and with Unix line endings', () => {
    write('0001_jobs.sql', 'CREATE TABLE jobs (\n  id INTEGER PRIMARY KEY\n) STRICT;\n');
    const unix = readMigrations(dir)[0]?.checksum;
    write('0001_jobs.sql', 'CREATE TABLE jobs (\r\n  id INTEGER PRIMARY KEY\r\n) STRICT;\r\n');

    expect(readMigrations(dir)[0]?.checksum).toBe(unix);
  });
});

describe('migrate', () => {
  const jobs: Migration = {
    version: 1,
    name: 'jobs',
    sql: 'CREATE TABLE jobs (id INTEGER PRIMARY KEY) STRICT;',
    checksum: 'a',
  };
  const plate: Migration = {
    version: 2,
    name: 'plate',
    sql: 'CREATE TABLE plate (id INTEGER PRIMARY KEY) STRICT;',
    checksum: 'b',
  };

  it('applies everything to an empty database and records it', () => {
    expect(migrate(db, [jobs, plate])).toEqual([jobs, plate]);

    expect(tables()).toEqual(['jobs', 'plate', 'schema_migrations']);
    expect(db.all('SELECT version, name, checksum FROM schema_migrations ORDER BY version')).toEqual([
      { version: 1, name: 'jobs', checksum: 'a' },
      { version: 2, name: 'plate', checksum: 'b' },
    ]);
    expect(db.get<{ applied_at: string }>('SELECT applied_at FROM schema_migrations')?.applied_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
    );
  });

  it('applies only what is new on the next start', () => {
    migrate(db, [jobs]);

    expect(migrate(db, [jobs, plate])).toEqual([plate]);
    expect(migrate(db, [jobs, plate])).toEqual([]);
    expect(versions()).toEqual([1, 2]);
  });

  it('works without any migration', () => {
    expect(migrate(db, [])).toEqual([]);
    expect(tables()).toEqual(['schema_migrations']);
  });

  it('undoes a migration that fails halfway and keeps the ones before it', () => {
    const broken: Migration = {
      version: 2,
      name: 'broken',
      sql: 'CREATE TABLE half (id INTEGER PRIMARY KEY) STRICT; CREATE TABLE jobs (id INTEGER PRIMARY KEY) STRICT;',
      checksum: 'x',
    };

    expect(() => migrate(db, [jobs, broken])).toThrow(/already exists/);

    expect(tables()).toEqual(['jobs', 'schema_migrations']);
    expect(versions()).toEqual([1]);
  });

  it('refuses a migration that was changed after it had been applied, and changes nothing', () => {
    migrate(db, [jobs]);
    const edited = {
      ...jobs,
      sql: 'CREATE TABLE jobs (id INTEGER PRIMARY KEY, name TEXT) STRICT;',
      checksum: 'changed',
    };

    expect(() => migrate(db, [edited, plate])).toThrow(/Migration 1 \(jobs\) was changed/);
    expect(tables()).toEqual(['jobs', 'schema_migrations']);
  });

  it('refuses a migration that was renamed after it had been applied', () => {
    migrate(db, [jobs]);

    expect(() => migrate(db, [{ ...jobs, name: 'machine_jobs' }])).toThrow(MigrationError);
  });

  it('refuses a database written by a newer version of the bridge', () => {
    migrate(db, [jobs, plate]);

    expect(() => migrate(db, [jobs])).toThrow(
      /migration 2 \(plate\), which this version of the bridge does not know/,
    );
  });
});

describe('the migrations of the bridge', () => {
  it('are well-formed and apply to an empty database', () => {
    const migrations = readMigrations();

    expect(migrate(db, migrations)).toEqual(migrations);
    expect(versions()).toEqual(migrations.map((migration) => migration.version));
  });
});

describe('openBridgeDatabase', () => {
  it('creates the data folder and the database file, and opens it again', () => {
    const dataDir = join(dir, 'nested', 'data');

    const first = openBridgeDatabase(dataDir);
    first.db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY) STRICT;');
    first.db.close();
    const second = openBridgeDatabase(dataDir);

    expect(second.db.all("SELECT name FROM sqlite_schema WHERE name = 'probe'")).toHaveLength(1);
    expect(second.applied).toEqual([]);
    second.db.close();
    expect(readMigrations(dataDir)).toEqual([]);
    expect(DATABASE_FILE).toBe('bridge.sqlite');
    mkdirSync(dataDir, { recursive: true });
  });
});
