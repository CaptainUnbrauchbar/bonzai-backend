import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShutdown } from '../src/lib/shutdown.ts';
import { capturingLogger } from './helpers.ts';

afterEach(() => {
  vi.useRealTimers();
});

function setup(steps: { name: string; run: () => void | Promise<void> }[], timeoutMs = 1000) {
  const { log, lines } = capturingLogger();
  const exits: number[] = [];
  const shutdown = createShutdown({ log, steps, timeoutMs, exit: (code) => exits.push(code) });
  return { shutdown, exits, lines };
}

describe('createShutdown', () => {
  it('runs the steps in order, waits for each, and exits with 0', async () => {
    const order: string[] = [];
    const { shutdown, exits, lines } = setup([
      {
        name: 'server',
        run: async () => {
          await Promise.resolve();
          order.push('server');
        },
      },
      { name: 'database', run: () => void order.push('database') },
    ]);

    await shutdown('SIGTERM');

    expect(order).toEqual(['server', 'database']);
    expect(exits).toEqual([0]);
    expect(lines.map((line) => line.msg)).toEqual(['Stopping', 'Stopped']);
    expect(lines[0]).toMatchObject({ reason: 'SIGTERM' });
  });

  it('runs the remaining steps after one failed, and exits with 1', async () => {
    const order: string[] = [];
    const { shutdown, exits, lines } = setup([
      {
        name: 'server',
        run: () => {
          throw new Error('still busy');
        },
      },
      { name: 'database', run: () => void order.push('database') },
    ]);

    await shutdown('SIGINT');

    expect(order).toEqual(['database']);
    expect(exits).toEqual([1]);
    expect(lines.find((line) => line.level === 'error')).toMatchObject({
      step: 'server',
      err: { message: 'still busy' },
    });
  });

  it('exits at once on a second signal while the first stop is still running', async () => {
    let release = () => {};
    const { shutdown, exits } = setup([
      { name: 'server', run: () => new Promise<void>((resolve) => (release = resolve)) },
    ]);

    const first = shutdown('SIGINT');
    await shutdown('SIGINT');
    expect(exits).toEqual([1]);

    release();
    await first;
  });

  it('gives up when stopping takes longer than the time limit', async () => {
    vi.useFakeTimers();
    const { shutdown, exits, lines } = setup(
      [{ name: 'server', run: () => new Promise<void>(() => {}) }],
      5000,
    );

    void shutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(4999);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(exits).toEqual([1]);
    expect(lines.at(-1)).toMatchObject({ level: 'error', timeout_ms: 5000 });
  });
});
