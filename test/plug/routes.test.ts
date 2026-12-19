import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offPlugStatus, PlugStatusSchema, PlugSwitchResultSchema } from '../../src/shared/plug.ts';
import { ErrorResponseSchema } from '../../src/shared/schemas.ts';
import { as, testApp } from '../helpers.ts';
import { plugService, queueWith, reading } from './fixtures.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T14:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

const switchTo = (state: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: as('panel', { 'Content-Type': 'application/json', ...headers }),
  body: JSON.stringify(state),
});

describe('the plug routes without a plug', () => {
  it('say that there is none, and refuse a switch with plug.not_configured', async () => {
    const app = testApp();
    const status = await app.request('/api/plug', { headers: as('panel') });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual(offPlugStatus());

    const refused = await app.request('/api/plug/switch', switchTo({ state: 'on' }));
    expect(refused.status).toBe(503);
    const body = ErrorResponseSchema.parse(await refused.json());
    expect(body.error.code).toBe('unavailable');
    expect(body.error.details?.[0]?.path).toBe('plug.not_configured');
  });
});

describe('the plug routes', () => {
  it('give the plug’s status', async () => {
    const { service, transport } = plugService();
    transport.ready();
    const res = await testApp({}, undefined, undefined, { plug: service }).request('/api/plug', {
      headers: as('admin'),
    });
    expect(res.status).toBe(200);
    expect(PlugStatusSchema.parse(await res.json())).toMatchObject({ state: 'on', power_w: 13.22 });
  });

  it('switch and answer 200 once the plug followed, 202 when it has not within 5 s', async () => {
    const { service, transport } = plugService();
    transport.ready();
    const app = testApp({}, undefined, undefined, { plug: service });

    const on = app.request('/api/plug/switch', switchTo({ state: 'off' }));
    await vi.advanceTimersByTimeAsync(10);
    transport.state('OFF', 0);
    const followed = await on;
    expect(followed.status).toBe(200);
    expect(PlugSwitchResultSchema.parse(await followed.json())).toMatchObject({
      requested: 'off',
      followed: true,
      plug: { state: 'off' },
    });

    const later = app.request('/api/plug/switch', switchTo({ state: 'on' }));
    await vi.advanceTimersByTimeAsync(5000);
    const published = await later;
    expect(published.status).toBe(202);
    expect(await published.json()).toMatchObject({
      requested: 'on',
      followed: false,
      plug: { state: 'off', switch: { pending: 'on' } },
    });
    expect(transport.published).toEqual(['OFF', 'ON']);
  });

  it('ask for the emergency stop under a print (409, the first hint in the language asked for), and take it', async () => {
    const { service, transport } = plugService({
      queue: queueWith({ active: 'PRINTING' }),
      printer: () => reading({ state: 'printing', nozzle: 220 }),
    });
    transport.ready(150);
    const app = testApp({}, undefined, undefined, { plug: service });
    const res = await app.request(
      '/api/plug/switch',
      switchTo({ state: 'off' }, { 'Accept-Language': 'de' }),
    );
    expect(res.status).toBe(409);
    expect(ErrorResponseSchema.parse(await res.json())).toEqual({
      error: {
        code: 'conflict',
        message: 'Der Drucker druckt – Ausschalten bricht den Druck ab.',
        details: [
          {
            path: 'plug.off_needs_emergency',
            message:
              'Der Drucker druckt vielleicht: Ausschalten ist ein Not-Aus – halte den Knopf 10 Sekunden lang.',
          },
          { path: 'plug.off_printing', message: 'Der Drucker druckt – Ausschalten bricht den Druck ab.' },
          {
            path: 'plug.off_job_active',
            message:
              'Ein Auftrag der Warteschlange wird gerade gesendet, gestartet oder gedruckt – Ausschalten bricht ihn ab.',
          },
          { path: 'plug.off_hot', message: 'Düse oder Bett ist noch heiß.' },
          {
            path: 'plug.off_power_high',
            message: 'Der Drucker zieht viel Strom – er heizt oder druckt vielleicht.',
          },
        ],
      },
    });
    expect(transport.published).toEqual([]);

    const emergency = app.request('/api/plug/switch', switchTo({ state: 'off', emergency: true }));
    await vi.advanceTimersByTimeAsync(10);
    transport.state('OFF', 0);
    expect((await emergency).status).toBe(200);
    expect(transport.published).toEqual(['OFF']);
  });

  it('switch a hot printer off with a normal off, its hints in the status', async () => {
    const { service, transport } = plugService({ printer: () => reading({ nozzle: 200 }) });
    transport.ready();
    const app = testApp({}, undefined, undefined, { plug: service });
    const status = PlugStatusSchema.parse(
      await (await app.request('/api/plug', { headers: as('panel') })).json(),
    );
    expect(status.switch).toMatchObject({ can_off: true, off_hold: 'normal', off_warnings: ['off_hot'] });
    const off = app.request('/api/plug/switch', switchTo({ state: 'off' }));
    await vi.advanceTimersByTimeAsync(10);
    transport.state('OFF', 0);
    expect((await off).status).toBe(200);
  });

  it.each([{}, { state: 'maybe' }, { state: 'on', force: true }, { state: 'off', emergency: 'yes' }, 'on'])(
    'refuse the body %j (400)',
    async (body) => {
      const { service, transport } = plugService();
      transport.ready();
      const res = await testApp({}, undefined, undefined, { plug: service }).request(
        '/api/plug/switch',
        switchTo(body),
      );
      expect(res.status).toBe(400);
      expect(transport.published).toEqual([]);
    },
  );
});
