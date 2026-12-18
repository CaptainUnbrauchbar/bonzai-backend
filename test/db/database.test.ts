import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database } from '../../src/db/database.ts';

let db: Database;

beforeEach(() => {
  db = openDatabase(':memory:');
  db.exec(`
    CREATE TABLE jobs (id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT;
    CREATE TABLE files (id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs (id)) STRICT;
  `);
});

afterEach(() => {
  db.close();
});

describe('openDatabase', () => {
  it('writes and reads rows with bound parameters', () => {
    const first = db.run('INSERT INTO jobs (name) VALUES (?)', 'benchy');
    db.run('INSERT INTO jobs (name) VALUES (?)', "Robert'); DROP TABLE jobs;--");

    expect(first).toEqual({ changes: 1, lastInsertRowid: 1 });
    expect(db.get('SELECT * FROM jobs WHERE id = ?', 1)).toStrictEqual({ id: 1, name: 'benchy' });
    expect(db.get('SELECT * FROM jobs WHERE id = ?', 99)).toBeUndefined();
    expect(db.all<{ name: string }>('SELECT name FROM jobs ORDER BY id').map((row) => row.name)).toEqual([
      'benchy',
      "Robert'); DROP TABLE jobs;--",
    ]);
  });

  it('enforces foreign keys', () => {
    expect(() => db.run('INSERT INTO files (job_id) VALUES (?)', 42)).toThrow(/FOREIGN KEY/);
  });

  it('keeps what a transaction wrote when it returns', () => {
    const id = db.transaction(() => {
      const job = db.run('INSERT INTO jobs (name) VALUES (?)', 'a');
      db.run('INSERT INTO files (job_id) VALUES (?)', job.lastInsertRowid);
      return job.lastInsertRowid;
    });

    expect(db.all('SELECT * FROM files')).toEqual([{ id: 1, job_id: id }]);
  });

  it('undoes everything a transaction wrote when it throws', () => {
    expect(() =>
      db.transaction(() => {
        db.run('INSERT INTO jobs (name) VALUES (?)', 'a');
        throw new Error('stop');
      }),
    ).toThrow('stop');

    expect(db.all('SELECT * FROM jobs')).toEqual([]);
    // The next transaction works again.
    db.transaction(() => db.run('INSERT INTO jobs (name) VALUES (?)', 'b'));
    expect(db.all('SELECT name FROM jobs')).toEqual([{ name: 'b' }]);
  });

  it('refuses a transaction inside a transaction', () => {
    expect(() => db.transaction(() => db.transaction(() => 1))).toThrow('Transactions do not nest');
    expect(db.transaction(() => 2)).toBe(2);
  });

  it('undoes a statement of the callback that SQLite refused, and the next transaction works', () => {
    expect(() =>
      db.transaction(() => {
        db.run('INSERT INTO jobs (name) VALUES (?)', 'a');
        db.run('INSERT INTO files (job_id) VALUES (?)', 99);
      }),
    ).toThrow(/FOREIGN KEY/);

    expect(db.all('SELECT * FROM jobs')).toEqual([]);
    db.transaction(() => db.run('INSERT INTO jobs (name) VALUES (?)', 'b'));
    expect(db.all('SELECT name FROM jobs')).toEqual([{ name: 'b' }]);
  });

  it('undoes a transaction whose commit fails, reports the commit error, and the next one works', () => {
    db.exec(`CREATE TABLE late (
      id INTEGER PRIMARY KEY,
      job_id INTEGER NOT NULL REFERENCES jobs (id) DEFERRABLE INITIALLY DEFERRED
    ) STRICT`);

    // A deferred foreign key is checked at COMMIT: the commit fails and leaves the transaction open.
    expect(() =>
      db.transaction(() => {
        db.run('INSERT INTO jobs (name) VALUES (?)', 'a');
        db.run('INSERT INTO late (job_id) VALUES (?)', 99);
      }),
    ).toThrow(/FOREIGN KEY/);

    expect(db.all('SELECT * FROM jobs')).toEqual([]);
    expect(db.all('SELECT * FROM late')).toEqual([]);
    db.transaction(() => db.run('INSERT INTO jobs (name) VALUES (?)', 'b'));
    expect(db.all('SELECT name FROM jobs')).toEqual([{ name: 'b' }]);
  });

  it('reports the callback error, not the rollback, when the transaction is gone already', () => {
    // As after a full disk, when SQLite has undone the transaction itself.
    expect(() =>
      db.transaction(() => {
        db.run('INSERT INTO jobs (name) VALUES (?)', 'a');
        db.exec('ROLLBACK');
        throw new Error('disk full');
      }),
    ).toThrow('disk full');
    // A callback that committed by itself: the helper's COMMIT fails, nothing stays open.
    expect(() =>
      db.transaction(() => {
        db.run('INSERT INTO jobs (name) VALUES (?)', 'kept');
        db.exec('COMMIT');
      }),
    ).toThrow(/no transaction is active/);

    expect(db.all('SELECT name FROM jobs')).toEqual([{ name: 'kept' }]);
    expect(db.transaction(() => db.run('INSERT INTO jobs (name) VALUES (?)', 'b')).changes).toBe(1);
  });

  it('keeps savepoints inside a transaction as the queue hook and the print records use them', () => {
    db.transaction(() => {
      db.run('INSERT INTO jobs (name) VALUES (?)', 'outer');
      // A hook whose writes are undone without stopping the change.
      db.exec('SAVEPOINT hook');
      db.run('INSERT INTO jobs (name) VALUES (?)', 'undone');
      db.exec('ROLLBACK TO hook');
      db.exec('RELEASE hook');
      // A hook whose writes are kept.
      db.exec('SAVEPOINT hook');
      db.run('INSERT INTO jobs (name) VALUES (?)', 'kept');
      db.exec('RELEASE hook');
      // A savepoint left open is committed with the transaction.
      db.exec('SAVEPOINT open');
      db.run('INSERT INTO jobs (name) VALUES (?)', 'open');
    });

    expect(db.all<{ name: string }>('SELECT name FROM jobs ORDER BY id').map((row) => row.name)).toEqual([
      'outer',
      'kept',
      'open',
    ]);
    expect(db.transaction(() => 3)).toBe(3);
  });

  it('refuses a transaction inside a savepoint opened outside it, and the savepoint keeps its work', () => {
    // As the print records do from the printer watch: a savepoint outside any transaction opens one.
    db.exec('SAVEPOINT outer');
    db.run('INSERT INTO jobs (name) VALUES (?)', 'outer');
    expect(db.inTransaction()).toBe(true);

    expect(() => db.transaction(() => db.run('INSERT INTO jobs (name) VALUES (?)', 'inner'))).toThrow(
      'A transaction is already open on this connection',
    );
    // Nothing undone, nothing added: the outer work goes on and its own RELEASE commits it.
    expect(db.inTransaction()).toBe(true);
    db.exec('RELEASE outer');

    expect(db.inTransaction()).toBe(false);
    expect(db.all('SELECT name FROM jobs')).toEqual([{ name: 'outer' }]);
    expect(db.transaction(() => 4)).toBe(4);
  });
});

describe('a database locked by another connection', () => {
  let dir: string;
  let first: Database;
  let second: Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bonzai-db-lock-'));
    const file = join(dir, 'bridge.sqlite');
    first = openDatabase(file);
    first.exec('CREATE TABLE jobs (id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT');
    second = openDatabase(file);
    // The tests wait a moment for the lock, not the bridge's 5 s.
    first.exec('PRAGMA busy_timeout = 50');
  });

  afterEach(() => {
    second.close();
    first.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails a transaction that cannot get the write lock in time, and the next one works', () => {
    second.exec('BEGIN IMMEDIATE');
    second.run('INSERT INTO jobs (name) VALUES (?)', 'theirs');

    expect(() => first.transaction(() => first.run('INSERT INTO jobs (name) VALUES (?)', 'lost'))).toThrow(
      /locked|busy/i,
    );
    // Still locked: the same refusal, not "Transactions do not nest".
    expect(() => first.transaction(() => 1)).toThrow(/locked|busy/i);

    second.exec('COMMIT');
    first.transaction(() => first.run('INSERT INTO jobs (name) VALUES (?)', 'mine'));
    expect(first.all<{ name: string }>('SELECT name FROM jobs ORDER BY id').map((row) => row.name)).toEqual([
      'theirs',
      'mine',
    ]);
  });

  it('lets a reader of the other connection go on reading while the first one writes (WAL)', () => {
    first.run('INSERT INTO jobs (name) VALUES (?)', 'before');
    second.exec('BEGIN');
    expect(second.all('SELECT name FROM jobs')).toEqual([{ name: 'before' }]);

    // A read transaction of another connection, as the nightly backup's, never holds the writer.
    first.transaction(() => first.run('INSERT INTO jobs (name) VALUES (?)', 'during'));
    expect(second.all('SELECT name FROM jobs')).toEqual([{ name: 'before' }]);
    second.exec('COMMIT');
    expect(second.all('SELECT name FROM jobs')).toEqual([{ name: 'before' }, { name: 'during' }]);
  });
});
