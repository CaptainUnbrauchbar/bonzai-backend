import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { testConfig } from './helpers.ts';

describe('GET /api/health', () => {
  it('reports ok', async () => {
    const res = await createApp(testConfig()).request('/api/health');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});
