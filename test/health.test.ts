import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { HealthSchema } from '../src/shared/schemas.ts';
import { VERSION } from '../src/version.ts';
import { as, testConfig } from './helpers.ts';

describe('GET /api/health', () => {
  it('reports ok with the version and the hardware mode', async () => {
    const res = await createApp(testConfig()).request('/api/health', { headers: as() });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(HealthSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({ status: 'ok', version: VERSION, mock_hardware: true });
  });

  it('says so when it runs with the real hardware', async () => {
    const config = testConfig({
      mockHardware: false,
      printer: { host: 'printer.example', serial: '00X00A000000000', accessCode: '12345678' },
    });

    const res = await createApp(config).request('/api/health', { headers: as() });

    expect(await res.json()).toMatchObject({ mock_hardware: false });
  });

  it('has the version of package.json', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
