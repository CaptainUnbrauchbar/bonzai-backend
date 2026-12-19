import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../src/lib/errors.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import { PENDING_MS } from '../../src/services/plug/service.ts';
import { PlugStatusSchema } from '../../src/shared/plug.ts';
import { capturingLogger } from '../helpers.ts';
import { plugService, queueWith, reading, TOPICS } from './fixtures.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-18T14:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
});

/** What a switch was refused with: status, code and the plug's own reason. */
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const body = error.toBody(API_MESSAGES.de);
    return { status: error.status, code: error.code, path: body.error.details?.[0]?.path, body };
  }
  throw new Error('the switch was not refused');
}

describe('the plug as the MQTT bridge reports it', () => {
  it('knows nothing before the broker and the MQTT bridge said anything', () => {
    const { service } = plugService();

    expect(service.status()).toEqual({
      configured: true,
      simulated: false,
      broker_connected: false,
      bridge_online: null,
      available: null,
      state: null,
      power_w: null,
      voltage_v: null,
      current_a: null,
      freq_hz: null,
      state_at: null,
      state_stale: true,
      today_kwh: null,
      energy_at: null,
      energy_stale: true,
      switch: {
        can_on: false,
        can_off: false,
        unavailable: 'broker_unreachable',
        off_blocked: null,
        off_hold: 'normal',
        off_warnings: [],
        pending: null,
      },
      auto_off: { enabled: false, minutes: null, due_at: null },
    });
  });

  it('takes the state, the values, the energy and both online states from their topics', () => {
    const { service, transport } = plugService();
    transport.ready(13.22, 0.483);

    const status = service.status();
    expect(PlugStatusSchema.parse(status)).toEqual(status);
    expect(status).toMatchObject({
      broker_connected: true,
      bridge_online: true,
      available: true,
      state: 'on',
      power_w: 13.22,
      voltage_v: 230,
      current_a: 0.185,
      freq_hz: 49,
      state_at: '2026-12-18T14:00:00Z',
      state_stale: false,
      today_kwh: 0.483,
      energy_at: '2026-12-18T14:00:00Z',
      energy_stale: false,
      switch: {
        can_on: true,
        can_off: true,
        unavailable: null,
        off_hold: 'normal',
        off_warnings: [],
        pending: null,
      },
    });
  });

  it('marks the state stale after 60 s and the energy after 5 min, and keeps showing them', () => {
    const { service, transport } = plugService();
    transport.ready();

    vi.advanceTimersByTime(60_000);
    expect(service.status()).toMatchObject({ state_stale: false, energy_stale: false });
    vi.advanceTimersByTime(1);
    expect(service.status()).toMatchObject({
      state: 'on',
      power_w: 13.22,
      state_stale: true,
      energy_stale: false,
    });
    expect(service.power()).toBeNull();
    vi.advanceTimersByTime(4 * 60_000);
    expect(service.status()).toMatchObject({ today_kwh: 0.483, energy_stale: true });
    expect(service.energy()).toBeNull();
  });

  it('reads online and offline in any case and as a JSON string; the MQTT bridge offline makes the plug unavailable', () => {
    const { service, transport } = plugService();
    transport.ready();
    transport.message(TOPICS.availability, '"OFFLINE"');
    expect(service.status()).toMatchObject({ available: false, switch: { unavailable: 'unavailable' } });
    transport.message(TOPICS.availability, 'Online');
    transport.message(TOPICS.bridgeStatus, 'offline');
    expect(service.status()).toMatchObject({
      available: true,
      bridge_online: false,
      switch: { can_on: false, can_off: false, unavailable: 'unavailable' },
    });
  });

  it('ignores a message that does not read, logged once for a run of them, and a value it lacks stays null', () => {
    const log = capturingLogger();
    const { service, transport } = plugService({ log: log.log });
    transport.ready();
    transport.message(TOPICS.state, 'not json');
    transport.message(TOPICS.state, '{"state":"MAYBE"}');
    transport.message(TOPICS.energy, '{"today_kwh":-1}');
    transport.message(TOPICS.availability, 'perhaps');

    expect(service.status()).toMatchObject({ state: 'on', today_kwh: 0.483, available: true });
    expect(
      log.lines.filter((line) => line.msg === 'A message of the plug could not be read; ignored'),
    ).toHaveLength(3);
    transport.message(TOPICS.state, '{"state":"off"}');
    expect(service.status()).toMatchObject({ state: 'off', power_w: null, voltage_v: null });
  });

  it('shows a retained state (the broker’s copy) as stale, never as a power report, until a live one comes', () => {
    const { service, transport } = plugService();
    transport.connect();
    transport.message(TOPICS.bridgeStatus, 'online');
    transport.state('ON', 140, true);
    expect(service.status()).toMatchObject({ state: 'on', power_w: 140, state_stale: true });
    expect(service.power()).toBeNull();
    transport.state('ON', 13.2);
    expect(service.status()).toMatchObject({ power_w: 13.2, state_stale: false });
  });

  it('does not take a retained energy counter as a reading, only a live one', () => {
    const { service, transport } = plugService();
    transport.connect();
    transport.message(TOPICS.energy, JSON.stringify({ today_kwh: 0.2 }), true);
    expect(service.status()).toMatchObject({ today_kwh: 0.2, energy_stale: true });
    expect(service.energy()).toBeNull();
    transport.message(TOPICS.energy, JSON.stringify({ today_kwh: 0.21 }));
    expect(service.energy()).toEqual({ today_kwh: 0.21, at: '2026-12-18T14:00:00Z' });
  });

  it('loses the broker: nothing can be switched, the values stay until they are stale', () => {
    const { service, transport } = plugService();
    transport.ready();
    transport.disconnect();
    expect(service.status()).toMatchObject({
      broker_connected: false,
      state: 'on',
      switch: { can_on: false, unavailable: 'broker_unreachable' },
    });
  });

  it('tells its listeners of every message and change of the connection', () => {
    const { service, transport } = plugService();
    const heard = vi.fn();
    service.subscribe(heard);
    transport.ready();
    expect(heard).toHaveBeenCalledTimes(5);
  });
});

describe('switching the plug', () => {
  it('publishes ON and answers followed once the plug reported it', async () => {
    const { service, transport } = plugService();
    transport.ready();
    transport.state('OFF', 0);

    const switching = service.switchTo('on', 'person');
    await vi.advanceTimersByTimeAsync(1000);
    expect(transport.published).toEqual(['ON']);
    expect(service.status().switch.pending).toBe('on');
    transport.state('ON', 13.2);
    const result = await switching;

    expect(result).toMatchObject({ requested: 'on', followed: true, plug: { state: 'on' } });
    expect(result.plug.switch.pending).toBeNull();
  });

  it('answers not followed after 5 s without the state, and names the switch pending for 30 s', async () => {
    const { service, transport } = plugService();
    transport.ready();

    const switching = service.switchTo('off', 'person');
    await vi.advanceTimersByTimeAsync(5000);
    const result = await switching;

    expect(transport.published).toEqual(['OFF']);
    expect(result).toMatchObject({ requested: 'off', followed: false, plug: { state: 'on' } });
    expect(result.plug.switch.pending).toBe('off');
    vi.advanceTimersByTime(PENDING_MS - 5000 + 1);
    expect(service.status().switch.pending).toBeNull();
  });

  it('does not take a report of the old state as followed', async () => {
    const { service, transport } = plugService();
    transport.ready();
    const switching = service.switchTo('off', 'person');
    await vi.advanceTimersByTimeAsync(100);
    transport.state('ON', 13.2);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await switching).followed).toBe(false);
  });

  it('switches on whatever the printer does', async () => {
    const { service, transport } = plugService({
      printer: () => reading({ state: 'printing', nozzle: 220, bed: 60 }),
      queue: queueWith({ active: 'PRINTING' }),
    });
    transport.ready();
    expect(service.status().switch).toMatchObject({
      can_on: true,
      can_off: true,
      off_hold: 'emergency',
      off_warnings: ['off_printing', 'off_job_active', 'off_hot'],
    });
    const switching = service.switchTo('on', 'person');
    await vi.advanceTimersByTimeAsync(10);
    transport.state('ON', 150);
    expect((await switching).followed).toBe(true);
  });

  it('switches off with a hot printer and a high draw in sight: a normal off with its hints', async () => {
    const { service, transport } = plugService({ printer: () => reading({ nozzle: 200, bed: 60 }) });
    transport.ready(140);
    expect(service.status().switch).toMatchObject({
      can_off: true,
      off_hold: 'normal',
      off_warnings: ['off_hot', 'off_power_high'],
    });
    const switching = service.switchTo('off', 'person');
    await vi.advanceTimersByTimeAsync(10);
    transport.state('OFF', 0);
    expect(await switching).toMatchObject({
      followed: true,
      plug: { state: 'off', switch: { can_off: false } },
    });
    expect(transport.published).toEqual(['OFF']);
  });

  it.each([
    ['a print from the screen', { printer: () => reading({ state: 'printing' }) }, 13.2, 'off_printing'],
    ['a queue job printing', { queue: queueWith({ active: 'PRINTING' }) }, 13.2, 'off_job_active'],
    [
      'a printer out of sight and a plug at 140 W',
      { printer: () => reading({ reachable: false, nozzle: null, bed: null }) },
      140,
      'off_power_high',
    ],
  ] as const)(
    'needs the emergency stop with %s: 409 without it, published with it',
    async (_what, options, power, warning) => {
      const log = capturingLogger();
      const { service, transport } = plugService({ ...options, log: log.log });
      transport.ready(power);
      expect(service.status().switch).toMatchObject({ off_hold: 'emergency' });
      expect(service.status().switch.off_warnings).toContain(warning);

      const refused = await refusal(service.switchTo('off', 'person'));
      expect(refused).toMatchObject({ status: 409, code: 'conflict', path: 'plug.off_needs_emergency' });
      expect(refused.body.error.details?.map((entry) => entry.path)).toEqual([
        'plug.off_needs_emergency',
        ...service.status().switch.off_warnings.map((code) => `plug.${code}`),
      ]);
      // The first hint's text is the message, for the panel and the app.
      expect(refused.body.error.message).toBe(refused.body.error.details?.[1]?.message);
      expect(transport.published).toEqual([]);

      const switching = service.switchTo('off', 'person', { emergency: true });
      await vi.advanceTimersByTimeAsync(10);
      transport.state('OFF', 0);
      expect((await switching).followed).toBe(true);
      expect(transport.published).toEqual(['OFF']);
      expect(
        log.lines.find((line) => line.msg === 'The plug is switched off as an emergency stop'),
      ).toMatchObject({
        level: 'warn',
        warnings: expect.arrayContaining([warning]),
      });
    },
  );

  it('takes emergency on an on and on a normal off, and ignores it', async () => {
    const { service, transport } = plugService();
    transport.ready();
    const off = service.switchTo('off', 'person', { emergency: true });
    await vi.advanceTimersByTimeAsync(10);
    transport.state('OFF', 0);
    expect((await off).followed).toBe(true);
    const on = service.switchTo('on', 'person', { emergency: true });
    await vi.advanceTimersByTimeAsync(10);
    transport.state('ON', 13.2);
    expect((await on).followed).toBe(true);
    expect(transport.published).toEqual(['OFF', 'ON']);
  });

  it('out of sight: off_unverified with fewer than 6 reports, off_power_high for 3 minutes after a high one – normal unless high', () => {
    const { service, transport } = plugService({
      printer: () => reading({ reachable: false, nozzle: null, bed: null, lastReportAgoMs: null }),
    });
    transport.ready(13.2);
    transport.reports(4, 13.2);
    expect(service.status().switch).toMatchObject({ off_hold: 'normal', off_warnings: ['off_unverified'] });
    transport.reports(1, 13.2);
    expect(service.status().switch).toMatchObject({ off_hold: 'normal', off_warnings: [] });

    transport.reports(1, 150);
    transport.reports(6, 45);
    expect(service.status().switch).toMatchObject({
      off_hold: 'emergency',
      off_warnings: ['off_power_high'],
    });
    // The high report leaves the window after 3 minutes.
    transport.reports(12, 45);
    expect(service.status().switch.off_hold).toBe('emergency');
    transport.reports(1, 45);
    expect(service.status().switch).toMatchObject({ off_hold: 'normal', off_warnings: [] });
  });

  it('a new start of the bridge begins with an empty window: off_unverified for the first minute out of sight', () => {
    const printer = () => reading({ reachable: false, nozzle: null, bed: null, lastReportAgoMs: null });
    const first = plugService({ printer });
    first.transport.ready(13.2);
    first.transport.reports(10, 13.2);
    expect(first.service.status().switch.off_warnings).toEqual([]);

    const second = plugService({ printer });
    second.transport.ready(13.2);
    expect(second.service.status().switch.off_warnings).toEqual(['off_unverified']);
  });

  it('a stale off of the plug is no proof: off_unverified out of sight, and the off goes all the same', async () => {
    const { service, transport } = plugService({
      printer: () => reading({ reachable: false, nozzle: null, bed: null, lastReportAgoMs: null }),
    });
    transport.ready();
    transport.state('OFF', 0);
    vi.advanceTimersByTime(120_000);
    expect(service.status()).toMatchObject({ state: 'off', state_stale: true });
    expect(service.status().switch).toMatchObject({ off_hold: 'normal', off_warnings: ['off_unverified'] });
    const switching = service.switchTo('off', 'person');
    await vi.advanceTimersByTimeAsync(5000);
    await switching;
    expect(transport.published).toEqual(['OFF']);
  });

  it('refuses any switch without the broker or with the plug offline (503), naming why', async () => {
    const { service, transport } = plugService();
    expect(await refusal(service.switchTo('on', 'person'))).toMatchObject({
      status: 503,
      code: 'unavailable',
      path: 'plug.broker_unreachable',
    });
    transport.ready();
    transport.message(TOPICS.availability, 'offline');
    expect(await refusal(service.switchTo('on', 'person'))).toMatchObject({
      status: 503,
      path: 'plug.unavailable',
    });
    expect(transport.published).toEqual([]);
  });

  it('answers 503 when the publish fails', async () => {
    const { service, transport } = plugService();
    transport.ready();
    transport.failPublishing(true);
    expect(await refusal(service.switchTo('on', 'person'))).toMatchObject({
      status: 503,
      path: 'plug.broker_unreachable',
    });
    expect(service.status().switch.pending).toBeNull();
  });

  it('logs every switch with who asked, and an off that needs the emergency stop', async () => {
    const log = capturingLogger();
    const { service, transport } = plugService({
      log: log.log,
      printer: () => reading({ state: 'printing', nozzle: 220 }),
    });
    transport.ready();
    await refusal(service.switchTo('off', 'person'));
    const switching = service.switchTo('on', 'person');
    await vi.advanceTimersByTimeAsync(5000);
    await switching;

    expect(log.lines.map((line) => [line.msg, line.state, line.by])).toEqual(
      expect.arrayContaining([
        ['An off of the plug needs the emergency stop', undefined, undefined],
        ['The plug was switched', 'on', 'person'],
      ]),
    );
  });
});

describe('a firmware update of the printer or an AMS', () => {
  const running = () => reading({ updating: true });

  it('refuses a normal off, the automatic one and the one after a print with plug.off_updating, in both languages', async () => {
    const log = capturingLogger();
    const { service, transport } = plugService({ printer: running, log: log.log });
    transport.ready();
    expect(service.status().switch).toMatchObject({
      can_off: true,
      off_blocked: 'off_updating',
      off_hold: 'emergency',
    });
    expect(PlugStatusSchema.parse(service.status())).toEqual(service.status());

    const refused = await refusal(service.switchTo('off', 'person'));
    expect(refused).toMatchObject({ status: 409, code: 'conflict', path: 'plug.off_updating' });
    expect(refused.body.error.message).toMatch(/Firmware-Update/);
    const english = await service.switchTo('off', 'person').catch((error: unknown) => error);
    expect((english as AppError).toBody(API_MESSAGES.en).error.message).toMatch(/firmware update/);
    await expect(service.switchTo('off', 'after_print')).rejects.toMatchObject({ status: 409 });
    await expect(service.switchTo('off', 'auto')).rejects.toMatchObject({ status: 409 });
    expect(transport.published).toEqual([]);
    expect(log.lines.find((line) => line.msg === 'An off of the plug was refused')).toMatchObject({
      level: 'warn',
      reason: 'off_updating',
    });
  });

  it('still lets a person switch off with the emergency stop: the update state could be wrong or stuck', async () => {
    const log = capturingLogger();
    const { service, transport } = plugService({ printer: running, log: log.log });
    transport.ready();
    transport.state('ON', 13.2);
    const off = service.switchTo('off', 'person', { emergency: true });
    await vi.advanceTimersByTimeAsync(10);
    transport.state('OFF', 0);
    expect((await off).followed).toBe(true);
    expect(transport.published).toEqual(['OFF']);
    expect(
      log.lines.find((line) => line.msg === 'The plug is switched off during a firmware update'),
    ).toMatchObject({ level: 'warn', by: 'person' });
  });

  it('still switches on, and allows the off again once the update is finished or not known', async () => {
    let current = reading({ updating: true });
    const { service, transport } = plugService({ printer: () => current });
    transport.ready();
    const on = service.switchTo('on', 'person');
    await vi.advanceTimersByTimeAsync(10);
    transport.state('ON', 13.2);
    expect((await on).followed).toBe(true);

    current = reading({ updating: false });
    expect(service.status().switch).toMatchObject({ can_off: true, off_blocked: null });
    current = reading({ updating: null });
    const off = service.switchTo('off', 'person');
    await vi.advanceTimersByTimeAsync(10);
    transport.state('OFF', 0);
    expect((await off).followed).toBe(true);
    expect(transport.published).toEqual(['ON', 'OFF']);
  });

  it('judges the printer out of sight by its last report: refused for 30 minutes, then allowed', () => {
    let current = reading({ updating: true });
    const { service, transport } = plugService({ printer: () => current });
    transport.ready();
    // The printer restarts: unreachable, its last report one minute old.
    current = reading({ updating: true, reachable: false, lastReportAgoMs: 60_000 });
    expect(service.status().switch).toMatchObject({ off_blocked: 'off_updating', off_hold: 'emergency' });
    current = reading({ updating: true, reachable: false, lastReportAgoMs: 31 * 60_000 });
    expect(service.status().switch).toMatchObject({ can_off: true, off_blocked: null });
  });

  it('is not judged by a plug that cannot be switched at all: that stays a 503', async () => {
    const { service, transport } = plugService({ printer: running });
    transport.ready();
    transport.message('sem6000/printer/availability', 'offline');
    expect(service.status().switch).toMatchObject({
      unavailable: 'unavailable',
      off_blocked: 'off_updating',
    });
    expect((await refusal(service.switchTo('off', 'person'))).status).toBe(503);
  });
});

describe('the automatic off', () => {
  it('switches off after the minutes of a cold idle printer without work, logged with the reason', async () => {
    const log = capturingLogger();
    const { service, transport } = plugService({ autoOffMinutes: 10, log: log.log });
    transport.ready();
    expect(service.status().auto_off).toEqual({
      enabled: true,
      minutes: 10,
      due_at: '2026-12-18T14:10:00Z',
    });

    // The MQTT bridge reports every 10 s, as the real one does.
    for (let second = 10; second < 600; second += 10) {
      vi.advanceTimersByTime(10_000);
      transport.state('ON', 13.2);
    }
    expect(transport.published).toEqual([]);
    vi.advanceTimersByTime(10_000);
    transport.state('ON', 13.2);
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.published).toEqual(['OFF']);
    expect(log.lines.find((line) => line.msg === 'The plug is switched off automatically')).toMatchObject({
      reason: 'the printer rested cold without work',
      minutes: 10,
    });
    expect(log.lines.find((line) => line.msg === 'The plug was switched')).toMatchObject({ by: 'auto' });
  });

  it('starts the time again when a condition breaks, and when a person switches on', async () => {
    let hot = false;
    const queue = queueWith();
    const { service, transport } = plugService({
      autoOffMinutes: 10,
      printer: () => reading(hot ? { nozzle: 200 } : {}),
      queue,
    });
    transport.ready();

    vi.advanceTimersByTime(9 * 60_000);
    transport.state('ON', 13.2);
    queue.set({ queued: [{ onHold: false }] });
    transport.state('ON', 13.2);
    expect(service.status().auto_off.due_at).toBeNull();
    queue.set({ queued: [{ onHold: true }] });
    transport.state('ON', 13.2);
    expect(service.status().auto_off.due_at).toBe('2026-12-18T14:19:00Z');

    vi.advanceTimersByTime(5 * 60_000);
    hot = true;
    transport.state('ON', 13.2);
    expect(service.status().auto_off.due_at).toBeNull();
    hot = false;
    transport.state('ON', 13.2);
    expect(service.status().auto_off.due_at).toBe('2026-12-18T14:24:00Z');

    vi.advanceTimersByTime(60_000);
    const switching = service.switchTo('on', 'person');
    await vi.advanceTimersByTimeAsync(10);
    transport.state('ON', 13.2);
    await switching;
    expect(service.status().auto_off.due_at).toBe('2026-12-18T14:25:00Z');
    expect(transport.published).toEqual(['ON']);
  });

  it('never switches off with the printer out of sight, the plug off, or values gone stale', async () => {
    let seen = false;
    const { service, transport } = plugService({
      autoOffMinutes: 5,
      printer: () => (seen ? reading() : reading({ reachable: false, nozzle: null, bed: null })),
    });
    transport.ready(10);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(transport.published).toEqual([]);
    seen = true;
    // The state went stale: no report for 30 minutes.
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(transport.published).toEqual([]);
    expect(service.status().auto_off.due_at).toBeNull();
  });

  it('never switches off during a firmware update, and goes on once it is over', async () => {
    let updating = true;
    const { service, transport } = plugService({
      autoOffMinutes: 5,
      printer: () => reading({ updating }),
    });
    transport.ready(10);
    for (let second = 0; second < 20 * 60; second += 10) {
      vi.advanceTimersByTime(10_000);
      transport.state('ON', 13.2);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.published).toEqual([]);
    expect(service.status().auto_off.due_at).toBeNull();
    updating = false;
    for (let second = 0; second < 6 * 60; second += 10) {
      vi.advanceTimersByTime(10_000);
      transport.state('ON', 13.2);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.published).toEqual(['OFF']);
  });

  it('is off unless set up', async () => {
    const { transport } = plugService();
    transport.ready();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(transport.published).toEqual([]);
  });
});

describe('the plug service’s life', () => {
  it('starts its transport once, stops it at the close, and a waiting switch ends unfollowed', async () => {
    const { service, transport } = plugService();
    transport.ready();
    service.start();
    expect(transport.started).toBe(1);
    const switching = service.switchTo('on', 'person');
    await vi.advanceTimersByTimeAsync(10);
    await service.close();
    expect((await switching).followed).toBe(false);
    expect(transport.stopped).toBe(1);
  });
});
