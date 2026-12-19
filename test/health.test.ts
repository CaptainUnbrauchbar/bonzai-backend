import { describe, expect, it } from 'vitest';
import { createHmsCatalogue } from '../src/services/hms/catalogue.ts';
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
    expect(body).toEqual({
      status: 'ok',
      version: VERSION,
      mock_hardware: true,
      panel_build: panelBuild(),
      hms_texts: { loaded: false, ref: null, hms: 0, print_error: 0 },
    });
  });

  it('says whether the HMS texts were loaded, from which commit and how many', async () => {
    const ref = 'b9dec343733da22eb3f4c82582781021917ff20e';
    const hms = createHmsCatalogue({
      format: 1,
      model: 'P2S',
      source: {
        name: 'ha-bambulab',
        url: 'https://github.com/greghesp/ha-bambulab',
        ref,
        date: null,
        notice: 'Texts of Bambu Lab, for the test only.',
      },
      hms: { '0300090000020001': ['A made-up HMS text.', 'Ein erfundener HMS-Text.'] },
      print_error: { '0300801E': ['A made-up print error text.', 'Ein erfundener Fehlertext.'] },
    });

    const res = await testApp({}, undefined, undefined, { hms }).request('/api/health', { headers: as() });
    const body = await res.json();

    expect(HealthSchema.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ hms_texts: { loaded: true, ref, hms: 1, print_error: 1 } });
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
