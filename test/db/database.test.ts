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
});
