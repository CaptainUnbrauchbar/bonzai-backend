// Log rate limit for the kiosk proxy (proxy.mjs) while the bridge is not there.
//
// The waiting page retries every 3 s, so a bridge that stays down would write about two lines every 3 s into the
// journal. This keeps it to: one line at the first failure, then at most one summary line per interval, and one
// line when the bridge answers again. It has no timer of its own (a line is only ever written on an event), and it
// writes only counts, seconds and an error code (`ECONNREFUSED`): never a token, header, path or query string.

/** @param {unknown} code */
function safeCode(code) {
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'error';
}

/** @param {number} ms */
function seconds(ms) {
  return Math.max(0, Math.round(ms / 1000));
}

/**
 * @param {{ intervalMs?: number, nowMs?: () => number, log?: (line: string) => void }} [options]
 */
export function createBridgeDownLog({
  intervalMs = 60_000,
  nowMs = Date.now,
  log = (line) => console.error(line),
} = {}) {
  /** When the bridge went away (null while it answers). */
  let downSince = null;
  let lastSummary = 0;
  /** Failures since the last line / in total since the bridge went away. */
  let pending = 0;
  let total = 0;
  let lastCode = 'error';

  return {
    /** A request or upgrade to the bridge failed with `code` (a Node error code). */
    failed(code) {
      const at = nowMs();
      lastCode = safeCode(code);
      total += 1;
      if (downSince === null) {
        downSince = at;
        lastSummary = at;
        pending = 0;
        log(
          `kiosk-proxy: bridge not reachable (${lastCode}); further failures are summarized every ${seconds(intervalMs)} s`,
        );
        return;
      }
      pending += 1;
      if (at - lastSummary >= intervalMs) {
        log(
          `kiosk-proxy: bridge still not reachable (${lastCode}): ${pending} failed ${pending === 1 ? 'request' : 'requests'} in the last ${seconds(at - lastSummary)} s`,
        );
        pending = 0;
        lastSummary = at;
      }
    },
    /** The bridge answered (any HTTP answer or a WebSocket upgrade). */
    answered() {
      if (downSince === null) return;
      log(
        `kiosk-proxy: bridge reachable again after ${seconds(nowMs() - downSince)} s (${total} failed ${total === 1 ? 'request' : 'requests'} in that time)`,
      );
      downSince = null;
      pending = 0;
      total = 0;
    },
  };
}
