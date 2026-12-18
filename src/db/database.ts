// The one place that knows the SQLite driver. Everything else uses the `Database` interface below, so that a
// change of driver (today the built-in `node:sqlite`) touches this file only.
//
// SQL stands in the services, always with bound parameters (`?`), never built by joining strings.

import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

export type SqlValue = null | number | bigint | string | Uint8Array;

export type RunResult = { changes: number; lastInsertRowid: number };

export interface Database {
  /** Runs one or more statements without parameters and without a result: schema changes, PRAGMAs. */
  exec(sql: string): void;
  run(sql: string, ...params: SqlValue[]): RunResult;
  get<Row extends object>(sql: string, ...params: SqlValue[]): Row | undefined;
  all<Row extends object>(sql: string, ...params: SqlValue[]): Row[];
  /**
   * Runs `work` in one transaction: everything it wrote is kept when it returns and undone when it throws.
   * Transactions do not nest (savepoints inside `work` do). A transaction that could not begin (the database is
   * locked by another connection longer than the busy timeout) or that failed in any way leaves nothing open: the
   * next one starts afresh.
   */
  transaction<T>(work: () => T): T;
  close(): void;
}

/**
 * Opens (and creates) the database file, or a database in memory for `:memory:`.
 *
 * WAL keeps readers and the writer out of each other's way and survives a power cut; foreign keys are off in
 * SQLite unless switched on per connection.
 */
export function openDatabase(file: string): Database {
  const db = new DatabaseSync(file);
  db.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
  );

  // Statements come from the code, so their number is small and fixed: prepare each one once.
  const statements = new Map<string, StatementSync>();
  const prepare = (sql: string): StatementSync => {
    let statement = statements.get(sql);
    if (!statement) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };
  const bind = (params: SqlValue[]): SQLInputValue[] => params;
  /** True exactly while a transaction of `transaction` is open: set after its BEGIN went through, cleared on every way out. */
  let inTransaction = false;

  return {
    exec(sql) {
      db.exec(sql);
    },
    run(sql, ...params) {
      const { changes, lastInsertRowid } = prepare(sql).run(...bind(params));
      return { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) };
    },
    get<Row extends object>(sql: string, ...params: SqlValue[]) {
      const row = prepare(sql).get(...bind(params));
      // The driver returns objects without a prototype; hand out plain ones.
      return row === undefined ? undefined : ({ ...row } as Row);
    },
    all<Row extends object>(sql: string, ...params: SqlValue[]) {
      return prepare(sql)
        .all(...bind(params))
        .map((row) => ({ ...row }) as Row);
    },
    transaction(work) {
      if (inTransaction) throw new Error('Transactions do not nest');
      // A transaction that something else left open on this connection (a savepoint outside this helper that was
      // never released, a rollback that failed) would make every BEGIN below fail until a restart of the bridge,
      // which would undo it as well: undo it here instead, so that the queue goes on.
      if (db.isTransaction) db.exec('ROLLBACK');
      // IMMEDIATE takes the write lock at once instead of failing halfway through. When the lock does not come within
      // the busy timeout, nothing is open, the error goes to the caller and the next transaction tries anew.
      db.exec('BEGIN IMMEDIATE');
      inTransaction = true;
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        // A failed COMMIT can leave the transaction open (it is undone here) or SQLite may have undone it already
        // (a full disk, an I/O error); `work` may have ended it itself. The caller gets the first error, not the
        // rollback's.
        if (db.isTransaction) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // What is left open is undone by the next transaction (above).
          }
        }
        throw error;
      } finally {
        inTransaction = false;
      }
    },
    close() {
      statements.clear();
      db.close();
    },
  };
}
