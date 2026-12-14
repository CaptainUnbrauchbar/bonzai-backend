import { existsSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { z } from 'zod';
import { de } from 'zod/locales';
import { createApp } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';
import type { Database } from './db/database.ts';
import { openBridgeDatabase } from './db/index.ts';
import { MigrationError } from './db/migrate.ts';

function readConfig(): Config {
  // A `.env` in the working directory, if there is one. Variables that are already set keep their value.
  if (existsSync('.env')) process.loadEnvFile('.env');
  try {
    return loadConfig(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

/** Opens the database and applies pending migrations. A database that does not fit the files stops the start. */
function openDatabase(dataDir: string): Database {
  try {
    const { db, applied } = openBridgeDatabase(dataDir);
    for (const migration of applied) {
      console.log(`Applied migration ${migration.version} (${migration.name})`);
    }
    return db;
  } catch (error) {
    if (!(error instanceof MigrationError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

const config = readConfig();
const db = openDatabase(config.dataDir);
process.once('exit', () => db.close());

// zod's built-in messages in the default language of the instance (zod itself is English). The schemas' own
// messages are translated per request (src/lib/openapi.ts).
if (config.defaultLanguage === 'de') z.config(de());

serve({ fetch: createApp(config).fetch, hostname: config.host, port: config.port }, (info) => {
  const mode = config.mockHardware ? ' (mock hardware)' : '';
  console.log(`bonzai-backend listening on http://${info.address}:${info.port}${mode}`);
});
