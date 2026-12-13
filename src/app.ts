import { Hono } from 'hono';

/** Builds the HTTP app without starting a server, so tests can call it directly. */
export function createApp(): Hono {
  const app = new Hono();

  app.get('/api/health', (c) => c.json({ status: 'ok' }));

  return app;
}
