import { existsSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { ConfigError, loadConfig, type Config } from './config.ts';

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

const config = readConfig();

serve({ fetch: createApp(config).fetch, hostname: config.host, port: config.port }, (info) => {
  const mode = config.mockHardware ? ' (mock hardware)' : '';
  console.log(`bonzai-backend listening on http://${info.address}:${info.port}${mode}`);
});
