// Opens the database of the bridge in the data folder and brings its schema up to date.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, type Database } from './database.ts';
import { migrate, type Migration } from './migrate.ts';

export const DATABASE_FILE = 'bridge.sqlite';

export function openBridgeDatabase(dataDir: string): { db: Database; applied: Migration[] } {
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(join(dataDir, DATABASE_FILE));
  try {
    return { db, applied: migrate(db) };
  } catch (error) {
    db.close();
    throw error;
  }
}
