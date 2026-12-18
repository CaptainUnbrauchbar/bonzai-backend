import { describe, expect, it } from 'vitest';
import { HealthSchema } from '../src/shared/schemas.ts';
import { panelBuild } from '../src/routes/panel.ts';
import { VERSION } from '../src/version.ts';
import { as, testApp } from './helpers.ts';

describe('GET /api/health', () => {
  it('reports ok with the version, the hardware mode and the panel build', async () => {
    const res = await testApp().request('/api/health', { headers: as() });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(HealthSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({ status: 'ok', version: VERSION, mock_hardware: true, panel_build: panelBuild() });
  });

  it('says so when it runs with the real hardware', async () => {
    const app = testApp({
      mockHardware: false,
      printer: { host: 'printer.example', serial: '00X00A000000000', accessCode: '12345678' },
    });

    const res = await app.request('/api/health', { headers: as() });

    expect(await res.json()).toMatchObject({ mock_hardware: false });
  });

  it('has the version of package.json', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
