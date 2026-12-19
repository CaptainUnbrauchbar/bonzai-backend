// Shared pieces of the smart plug's tests (AP-44): a transport the test drives by hand, a printer reading, a queue.

import { vi } from 'vitest';
import type { PlugTransport, PlugTransportEvent } from '../../src/adapters/plug/transport.ts';
import { plugTopics } from '../../src/adapters/plug/transport.ts';
import { silentLogger, type Logger } from '../../src/lib/log.ts';
import { createPlugService } from '../../src/services/plug/service.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import type { JobStatus } from '../../src/services/queue/machine.ts';
import type { QueueService } from '../../src/services/queue/service.ts';
import type { JobRecord } from '../../src/services/queue/store.ts';
import type { PrinterReading, PrinterStateName } from '../../src/shared/printer.ts';

export const TOPICS = plugTopics('sem6000/printer', 'sem6000/bridge/status');

/** A transport the test drives: what the broker would send, and what the service published. */
export function fakeTransport() {
  let handler: ((event: PlugTransportEvent) => void) | null = null;
  const published: string[] = [];
  let failPublish = false;
  let started = 0;
  let stopped = 0;
  const transport: PlugTransport = {
    start() {
      started += 1;
    },
    stop() {
      stopped += 1;
      return Promise.resolve();
    },
    publishSet(value) {
      if (failPublish) return Promise.reject(Object.assign(new Error('gone'), { code: 'NOT_CONNECTED' }));
      published.push(value);
      return Promise.resolve();
    },
  };
  const emit = (event: PlugTransportEvent) => handler?.(event);
  return {
    make: (onEvent: (event: PlugTransportEvent) => void) => {
      handler = onEvent;
      return transport;
    },
    published,
    get started() {
      return started;
    },
    get stopped() {
      return stopped;
    },
    failPublishing(value: boolean) {
      failPublish = value;
    },
    connect: () => emit({ type: 'connected' }),
    disconnect: () => emit({ type: 'disconnected' }),
    message: (topic: string, payload: string, retained = false) =>
      emit({ type: 'message', topic, payload, retained }),
    state: (state: 'ON' | 'OFF', power = 13.22, retained = false) =>
      emit({
        type: 'message',
        topic: TOPICS.state,
        payload: JSON.stringify({ state, power_w: power, voltage_v: 230, current_a: 0.185, freq_hz: 49 }),
        retained,
      }),
    /** The plug's state every 10 s for `count` reports, as the MQTT bridge sends it (fake timers). */
    reports(count: number, power = 13.22, state: 'ON' | 'OFF' = 'ON') {
      for (let i = 0; i < count; i += 1) {
        vi.advanceTimersByTime(10_000);
        this.state(state, power);
      }
    },
    energy: (kwh: number) =>
      emit({ type: 'message', topic: TOPICS.energy, payload: JSON.stringify({ today_kwh: kwh }) }),
    /** Connected, both online, the plug on at `power` and its counter at `kwh`. */
    ready(power = 13.22, kwh = 0.483) {
      emit({ type: 'connected' });
      emit({ type: 'message', topic: TOPICS.bridgeStatus, payload: 'online' });
      emit({ type: 'message', topic: TOPICS.availability, payload: 'online' });
      this.state('ON', power);
      this.energy(kwh);
    },
  };
}

/** A printer reading: in sight (a report just now) unless said otherwise, cold and idle by default. */
export function reading(
  values: {
    state?: PrinterStateName;
    nozzle?: number | null;
    bed?: number | null;
    reachable?: boolean;
    lastReportAgoMs?: number | null;
    nowMs?: number;
    /** `upgrade_state` as the model decodes it: running, or not known (`null`, the default). */
    updating?: boolean | null;
  } = {},
): PrinterReading {
  const nowMs = values.nowMs ?? Date.now();
  const base = emptyReading(new Date(nowMs).toISOString());
  const ago = values.lastReportAgoMs === undefined ? 1000 : values.lastReportAgoMs;
  return {
    ...base,
    connection: {
      reachable: values.reachable ?? true,
      since: new Date(nowMs - 3_600_000).toISOString(),
      last_report_at: ago === null ? null : new Date(nowMs - ago).toISOString(),
    },
    state: values.state ?? 'idle',
    temperatures: {
      nozzle: { current: values.nozzle === undefined ? 28 : values.nozzle, target: 0 },
      bed: { current: values.bed === undefined ? 25 : values.bed, target: 0 },
      chamber: null,
    },
    update: { running: values.updating ?? null, module: values.updating ? 'ota' : null },
  };
}

/** A queue with an active job of `active` (or none) and the queued jobs given. */
export function queueWith(state: { active?: JobStatus | null; queued?: { onHold: boolean }[] } = {}): {
  activeJob(): JobRecord | null;
  jobs(): JobRecord[];
  set(next: typeof state): void;
} {
  let current = state;
  return {
    activeJob: () => (current.active ? ({ id: 1, status: current.active } as unknown as JobRecord) : null),
    jobs: () =>
      (current.queued ?? []).map(
        (job, index) => ({ id: 10 + index, status: 'QUEUED', onHold: job.onHold }) as unknown as JobRecord,
      ),
    set(next) {
      current = next;
    },
  };
}

/** A plug service on a fake transport, with the clocks of Vitest's fake timers. */
export function plugService(
  options: {
    printer?: () => PrinterReading;
    queue?: Pick<QueueService, 'activeJob' | 'jobs'>;
    autoOffMinutes?: number | null;
    log?: Logger;
  } = {},
) {
  const transport = fakeTransport();
  const queue = options.queue ?? queueWith();
  const service = createPlugService({
    transport: transport.make,
    topics: TOPICS,
    simulated: false,
    queue,
    reading: options.printer ?? (() => reading()),
    autoOffMinutes: options.autoOffMinutes ?? null,
    log: options.log ?? silentLogger,
    now: () => Date.now(),
    monotonicMs: () => Date.now(),
  });
  service.start();
  return { service, transport, queue };
}
