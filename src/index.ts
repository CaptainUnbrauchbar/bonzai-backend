import { serve } from '@hono/node-server';
import { createApp } from './app.ts';

// Loopback by default: the API has no authentication yet, so it must not be reachable from the network.
const hostname = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8787);

serve({ fetch: createApp().fetch, hostname, port }, (info) => {
  console.log(`bonzai-backend listening on http://${info.address}:${info.port}`);
});
