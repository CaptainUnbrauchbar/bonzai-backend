import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSimulatedPlugTransport,
  SIMULATED_PLUG,
  type SimulatedPrinterLoad,
} from '../../src/adapters/plug/simulation.ts';
import type { PlugTransportEvent } from '../../src/adapters/plug/transport.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createPlugService } from '../../src/services/plug/service.ts';
import { queueWith, reading, TOPICS } from './fixtures.ts';

beforeEach(() => {
  // Local time near midnight is what the counter's reset follows; the test only needs a fixed start.
  vi.useFakeTimers({ now: new Date(2026, 11, 18, 23, 50, 0) });
});

afterEach(() => {
  vi.useRealTimers();
});

function simulated(load: () => SimulatedPrinterLoad = () => 'idle') {
  const events: PlugTransportEvent[] = [];
  const transport = createSimulatedPlugTransport({
    topics: TOPICS,
    onEvent: (event) => events.push(event),
    load,
  });
  const last = (topic: string) => {
    const found = events.filter((event) => event.type === 'message' && event.topic === topic).at(-1);
    return found?.type === 'message' ? (JSON.parse(found.payload) as Record<string, unknown>) : null;
  };
  return { transport, events, last };
}

describe('the simulated plug', () => {
  it('connects at once and says that it and the plug are online, then the state and the energy', () => {
    const { transport, events } = simulated();
    transport.start();
    expect(events.map((event) => (event.type === 'message' ? event.topic : event.type))).toEqual([
      'connected',
      TOPICS.bridgeStatus,
      TOPICS.availability,
      TOPICS.state,
      TOPICS.energy,
    ]);
    void transport.stop();
  });

  it('draws about 13 W idle, 100 W heating, 150 W printing, nothing when off; reports every 10 s', async () => {
    let load: SimulatedPrinterLoad = 'idle';
    const { transport, last, events } = simulated(() => load);
    transport.start();
    expect(last(TOPICS.state)).toMatchObject({ state: 'ON', power_w: SIMULATED_PLUG.idleW, voltage_v: 230 });
    load = 'printing';
    vi.advanceTimersByTime(10_000);
    expect(last(TOPICS.state)).toMatchObject({ power_w: 150 });
    load = 'heating';
    vi.advanceTimersByTime(10_000);
    expect(last(TOPICS.state)).toMatchObject({ power_w: 100 });

    const before = events.length;
    await transport.publishSet('OFF');
    vi.advanceTimersByTime(SIMULATED_PLUG.switchMs - 1);
    expect(events.length).toBe(before);
    vi.advanceTimersByTime(1);
    expect(last(TOPICS.state)).toMatchObject({ state: 'OFF', power_w: 0, current_a: 0 });
    expect(transport.on).toBe(false);
    void transport.stop();
  });

  it('counts the energy of today and starts again at local midnight', () => {
    const { transport, last } = simulated(() => 'printing');
    transport.start();
    vi.advanceTimersByTime(8 * 60_000);
    // 150 W for 8 minutes: 0.02 kWh.
    expect(last(TOPICS.energy)).toEqual({ today_kwh: 0.02 });
    vi.advanceTimersByTime(3 * 60_000);
    expect(last(TOPICS.energy)?.today_kwh).toBeLessThan(0.01);
    void transport.stop();
  });

  it('refuses a switch while stopped and sends nothing after the stop', async () => {
    const { transport, events } = simulated();
    await expect(transport.publishSet('ON')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    transport.start();
    await transport.publishSet('OFF');
    await transport.stop();
    const count = events.length;
    vi.advanceTimersByTime(120_000);
    expect(events.length).toBe(count);
  });

  it('serves the plug service as the real MQTT bridge would: a switch follows within a second', async () => {
    const service = createPlugService({
      transport: (onEvent) => createSimulatedPlugTransport({ topics: TOPICS, onEvent, load: () => 'idle' }),
      topics: TOPICS,
      simulated: true,
      queue: queueWith(),
      reading: () => reading(),
      autoOffMinutes: null,
      log: silentLogger,
      now: () => Date.now(),
      monotonicMs: () => Date.now(),
    });
    service.start();
    expect(service.status()).toMatchObject({ simulated: true, state: 'on', available: true });
    const switching = service.switchTo('off', 'person');
    await vi.advanceTimersByTimeAsync(SIMULATED_PLUG.switchMs);
    expect(await switching).toMatchObject({ followed: true, plug: { state: 'off', power_w: 0 } });
    await service.close();
  });
});
