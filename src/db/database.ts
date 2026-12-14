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
   * Transactions do not nest.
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
      inTransaction = true;
      // IMMEDIATE takes the write lock at once instead of failing halfway through.
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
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
