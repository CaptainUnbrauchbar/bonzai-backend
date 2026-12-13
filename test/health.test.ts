import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';

describe('GET /api/health', () => {
  it('reports ok', async () => {
    const res = await createApp().request('/api/health');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('answers unknown routes with 404', async () => {
    const res = await createApp().request('/api/does-not-exist');

    expect(res.status).toBe(404);
  });
});
