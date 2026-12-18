import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/lib/log.ts';
import {
  createPrinterLive,
  LIVE_CLOSE,
  LIVE_DEFAULTS,
  type LiveClient,
  type LiveSession,
  type PrinterLiveOptions,
} from '../../src/services/printer/live.ts';
import type { PrinterService } from '../../src/services/printer/snapshot.ts';
import { emptyReading } from '../../src/services/printer/source.ts';
import { PrinterLiveMessageSchema, type PrinterLiveMessage } from '../../src/shared/live.ts';
import { PRINTER_SNAPSHOT_VERSION, type PrinterSnapshot } from '../../src/shared/printer.ts';

/**
 * A printer whose snapshot the test changes; `generated_at` follows the (fake) clock. The text of an HMS entry is its
 * code with the language, and `reads` counts the snapshots read per language (`default` without one).
 */
function fakePrinter() {
  let reading = emptyReading('2026-12-17T10:00:00Z');
  const reads = new Map<string, number>();
  const service: PrinterService = {
    snapshot: (language): PrinterSnapshot => {
      reads.set(language ?? 'default', (reads.get(language ?? 'default') ?? 0) + 1);
      return {
        schema_version: PRINTER_SNAPSHOT_VERSION,
        generated_at: new Date().toISOString(),
        source: 'simulation',
        ...structuredClone(reading),
        plate: { state: 'unknown', since: '2026-12-17T10:00:00Z', type: null },
        hms: (reading.hms ?? []).map((entry) => ({
          ...entry,
          message: `${entry.code} ${language ?? 'default'}`,
        })),
        stage: null,
        airduct_mode: null,
      };
    },
  };
  return {
    service,
    reads,
    setNozzle: (current: number) => {
      reading = { ...reading, temperatures: { ...reading.temperatures, nozzle: { current, target: 220 } } };
    },
    setHms: (codes: string[]) => {
      reading = { ...reading, hms: codes.map((code) => ({ code, severity: 'common' as const })) };
    },
  };
}

/** A connection that records what it got. */
function fakeClient() {
  const sent: PrinterLiveMessage[] = [];
  const events: string[] = [];
  let buffered = 0;
  const client: LiveClient = {
    send: (text) => {
      sent.push(PrinterLiveMessageSchema.parse(JSON.parse(text)));
    },
    ping: () => void events.push('ping'),
    close: (code) => void events.push(`close ${code}`),
    terminate: () => void events.push('terminate'),
    buffered: () => buffered,
  };
  const nozzles = () =>
    sent.flatMap((m) => (m.type === 'snapshot' ? [m.snapshot.temperatures.nozzle.current] : []));
  return { client, sent, events, nozzles, setBuffered: (bytes: number) => (buffered = bytes) };
}

function setup(options: Partial<PrinterLiveOptions> = {}) {
  const printer = fakePrinter();
  const live = createPrinterLive({ printer: printer.service, log: silentLogger, ...options });
  return { printer, live };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-17T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the live printer feed', () => {
  it('sends the snapshot first, right when a client connects', () => {
    const { live } = setup();
    const a = fakeClient();

    expect(live.open(a.client)).not.toBeNull();

    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]).toMatchObject({
      type: 'snapshot',
      snapshot: { schema_version: PRINTER_SNAPSHOT_VERSION },
    });
    expect(live.size).toBe(1);
  });

  it('sends nothing while the snapshot does not change, whatever its time says', () => {
    const { live } = setup();
    const a = fakeClient();
    live.open(a.client);

    vi.advanceTimersByTime(10_000);

    expect(a.sent).toHaveLength(1);
  });

  it('sends the first change after a quiet time within one check', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);
    vi.advanceTimersByTime(5_000);

    printer.setNozzle(100);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);

    expect(a.nozzles()).toEqual([null, 100]);
  });

  it('coalesces a burst of changes into at most one snapshot per second, and the last state arrives', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);
    vi.advanceTimersByTime(2_000);

    // A change every 100 ms for 2.5 s.
    for (let i = 1; i <= 25; i++) {
      printer.setNozzle(i);
      vi.advanceTimersByTime(100);
    }
    vi.advanceTimersByTime(2_000);

    const snapshots = a.sent.filter((m) => m.type === 'snapshot');
    // The first change within a check, then one per second: about 3 for 2.5 s, never one per change.
    expect(snapshots.length).toBeGreaterThanOrEqual(3);
    expect(snapshots.length).toBeLessThanOrEqual(5);
    expect(a.nozzles().at(-1)).toBe(25);
    const times = snapshots.map((m) => (m.type === 'snapshot' ? Date.parse(m.snapshot.generated_at) : 0));
    for (let i = 2; i < times.length; i++) {
      expect((times[i] ?? 0) - (times[i - 1] ?? 0)).toBeGreaterThanOrEqual(LIVE_DEFAULTS.minIntervalMs);
    }
  });

  it('throttles each client on its own: a new one gets the snapshot at once', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);
    vi.advanceTimersByTime(2_000);
    printer.setNozzle(50);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);
    printer.setNozzle(60);

    const b = fakeClient();
    live.open(b.client);

    expect(b.nozzles()).toEqual([60]);
    expect(a.nozzles()).toEqual([null, 50]);
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);
    expect(a.nozzles()).toEqual([null, 50, 60]);
    expect(b.nozzles()).toEqual([60]);
  });

  it('sends each client the snapshot in its own language, read once per language and check', () => {
    const { live, printer } = setup();
    const english = fakeClient();
    const german = fakeClient();
    const german2 = fakeClient();
    const plain = fakeClient();
    live.open(english.client, { language: 'en' });
    live.open(german.client, { language: 'de' });
    live.open(german2.client, { language: 'de' });
    live.open(plain.client);
    vi.advanceTimersByTime(5_000);
    printer.reads.clear();

    printer.setHms(['0300-9600-0003-0001']);
    vi.advanceTimersByTime(LIVE_DEFAULTS.checkMs);

    const lastMessage = (client: ReturnType<typeof fakeClient>) => {
      const last = client.sent.at(-1);
      return last?.type === 'snapshot' ? last.snapshot.hms?.[0]?.message : undefined;
    };
    expect(lastMessage(english)).toBe('0300-9600-0003-0001 en');
    expect(lastMessage(german)).toBe('0300-9600-0003-0001 de');
    expect(lastMessage(german2)).toBe('0300-9600-0003-0001 de');
    expect(lastMessage(plain)).toBe('0300-9600-0003-0001 default');
    expect(Object.fromEntries(printer.reads)).toEqual({ en: 1, de: 1, default: 1 });
  });

  it('reads no snapshot in a check in which no client is due', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client, { language: 'de' });
    printer.reads.clear();

    // Within the first second after the snapshot of the connection nobody is due.
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs - LIVE_DEFAULTS.checkMs);

    expect(printer.reads.size).toBe(0);
  });

  it('pings every 30 s and sends a heartbeat to a client that got nothing else', () => {
    const { live } = setup();
    const a = fakeClient();
    const session = live.open(a.client) as LiveSession;

    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs);

    expect(a.events).toEqual(['ping']);
    expect(a.sent.at(-1)).toEqual({ type: 'heartbeat', sent_at: '2026-12-17T12:00:30Z' });
    session.pong();
    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs);
    expect(a.events).toEqual(['ping', 'ping']);
    expect(a.sent.filter((m) => m.type === 'heartbeat')).toHaveLength(2);
  });

  it('sends no heartbeat to a client that got a snapshot in the meantime', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);

    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs - 5_000);
    printer.setNozzle(30);
    vi.advanceTimersByTime(5_000);

    expect(a.events).toEqual(['ping']);
    expect(a.sent.filter((m) => m.type === 'heartbeat')).toHaveLength(0);
  });

  it('cuts off a client that did not answer the last ping', () => {
    const { live } = setup();
    const a = fakeClient();
    const b = fakeClient();
    live.open(a.client);
    const sessionB = live.open(b.client) as LiveSession;

    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs);
    sessionB.pong();
    vi.advanceTimersByTime(LIVE_DEFAULTS.heartbeatMs);

    expect(a.events).toEqual(['ping', 'terminate']);
    expect(b.events).toEqual(['ping', 'ping']);
    expect(live.size).toBe(1);
  });

  it('cuts off a client that does not read', () => {
    const { live, printer } = setup();
    const a = fakeClient();
    live.open(a.client);

    a.setBuffered(LIVE_DEFAULTS.maxBufferedBytes + 1);
    printer.setNozzle(80);
    vi.advanceTimersByTime(LIVE_DEFAULTS.minIntervalMs);

    expect(a.events).toEqual(['terminate']);
    expect(live.size).toBe(0);
  });

  it('accepts no more than the cap of connections', () => {
    const { live } = setup({ maxClients: 2 });

    expect(live.open(fakeClient().client)).not.toBeNull();
    const second = live.open(fakeClient().client) as LiveSession;
    expect(live.accepting()).toBe(false);
    expect(live.open(fakeClient().client)).toBeNull();

    second.closed();
    expect(live.accepting()).toBe(true);
  });

  it('stops checking when the last client is gone', () => {
    const { live } = setup();
    const session = live.open(fakeClient().client) as LiveSession;
    expect(vi.getTimerCount()).toBe(2);

    session.closed();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes every connection with 1001 when the bridge stops, and takes no new one', async () => {
    const { live } = setup();
    const a = fakeClient();
    const b = fakeClient();
    const sessionA = live.open(a.client) as LiveSession;
    const sessionB = live.open(b.client) as LiveSession;

    const closing = live.close();
    expect(a.events).toEqual([`close ${LIVE_CLOSE.goingAway}`]);
    expect(b.events).toEqual([`close ${LIVE_CLOSE.goingAway}`]);
    sessionA.closed();
    sessionB.closed();
    await closing;

    expect(live.size).toBe(0);
    expect(live.accepting()).toBe(false);
    expect(live.open(fakeClient().client)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts off a client that does not answer the close in time', async () => {
    const { live } = setup();
    const a = fakeClient();
    live.open(a.client);

    const closing = live.close();
    await vi.advanceTimersByTimeAsync(LIVE_DEFAULTS.closeGraceMs);
    await closing;

    expect(a.events).toEqual([`close ${LIVE_CLOSE.goingAway}`, 'terminate']);
    expect(live.size).toBe(0);
  });

  it('stops at once without clients', async () => {
    const { live } = setup();

    await live.close();

    expect(live.accepting()).toBe(false);
  });
});
