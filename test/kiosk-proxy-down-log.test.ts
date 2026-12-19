import { describe, expect, it } from 'vitest';
import { createBridgeDownLog } from '../deploy/ansible/roles/kiosk/files/proxy-down-log.mjs';

function setup(intervalMs?: number) {
  let now = 1_000_000;
  const lines: string[] = [];
  const log = createBridgeDownLog({ intervalMs, nowMs: () => now, log: (line) => lines.push(line) });
  return {
    log,
    lines,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('the kiosk proxy log while the bridge is down', () => {
  it('writes the first failure at once', () => {
    const { log, lines } = setup();
    log.failed('ECONNREFUSED');
    expect(lines).toEqual([
      'kiosk-proxy: bridge not reachable (ECONNREFUSED); further failures are summarized every 60 s',
    ]);
  });

  it('stays quiet for the failures of the waiting page within the interval', () => {
    const { log, lines, advance } = setup();
    log.failed('ECONNREFUSED');
    for (let i = 0; i < 19; i += 1) {
      advance(3_000);
      log.failed('ECONNREFUSED');
    }
    // 57 s after the first failure: still only the first line.
    expect(lines).toHaveLength(1);
  });

  it('writes one summary per interval with the number of failures since the last line', () => {
    const { log, lines, advance } = setup();
    log.failed('ECONNREFUSED');
    for (let i = 0; i < 40; i += 1) {
      advance(3_000);
      log.failed('ECONNREFUSED');
    }
    // 120 s, 40 more failures: summaries at 60 s (20 failures) and at 120 s (20 failures).
    expect(lines.slice(1)).toEqual([
      'kiosk-proxy: bridge still not reachable (ECONNREFUSED): 20 failed requests in the last 60 s',
      'kiosk-proxy: bridge still not reachable (ECONNREFUSED): 20 failed requests in the last 60 s',
    ]);
  });

  it('writes no line while no request fails, however long the interval is exceeded', () => {
    const { log, lines, advance } = setup();
    log.failed('ECONNREFUSED');
    advance(10 * 60_000);
    expect(lines).toHaveLength(1);
    log.failed('ETIMEDOUT');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(
      'kiosk-proxy: bridge still not reachable (ETIMEDOUT): 1 failed request in the last 600 s',
    );
  });

  it('writes one line when the bridge answers again, with how long it was away', () => {
    const { log, lines, advance } = setup();
    log.failed('ECONNREFUSED');
    advance(30_000);
    log.failed('ECONNREFUSED');
    advance(15_000);
    log.answered();
    expect(lines.at(-1)).toBe(
      'kiosk-proxy: bridge reachable again after 45 s (2 failed requests in that time)',
    );
    const count = lines.length;
    log.answered();
    advance(5_000);
    log.answered();
    expect(lines).toHaveLength(count);
  });

  it('starts over with a first line when the bridge goes away again', () => {
    const { log, lines, advance } = setup();
    log.failed('ECONNREFUSED');
    advance(1_000);
    log.answered();
    advance(1_000);
    log.failed('ECONNRESET');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('bridge not reachable (ECONNRESET)');
  });

  it('keeps the interval configurable', () => {
    const { log, lines, advance } = setup(10_000);
    log.failed('ECONNREFUSED');
    expect(lines[0]).toContain('summarized every 10 s');
    advance(10_000);
    log.failed('ECONNREFUSED');
    expect(lines).toHaveLength(2);
  });

  it('writes only a plain error code, never free text', () => {
    const { log, lines } = setup();
    log.failed('connect failed for /api/queue?ticket=abc');
    log.failed(undefined);
    expect(lines.join('\n')).not.toMatch(/ticket|\/api|abc/);
    expect(lines[0]).toContain('(error)');
  });
});
