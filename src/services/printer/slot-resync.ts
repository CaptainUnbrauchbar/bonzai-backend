// What the bridge does when the reports of a connection do not carry the slot values (AP-33; see `slotPartsMissing`
// in ./state.ts). Since the slot values count as the printer's only once this connection's reports have carried
// every piece of them, a piece that never comes leaves the slots "not fresh" for as long as the connection lasts:
// nothing acts on them, and nobody would know why. So, while status reports arrive:
//
//   - `graceMs` (10 s) after the connection was made, with a piece still missing: one warning in the log that names
//     the missing pieces – once per connection, not per report – and the bridge asks the printer for a full report
//     again (`pushall`, as the connection does after every connect).
//   - Asked again only with a growing pause and a bound: the second time no sooner than 60 s after the first, the
//     third no sooner than 5 minutes after the second, and then no more (`pausesMs`). The count starts anew only
//     once the slot values were current – not at a reconnect, which brings its own `pushall` – so a connection that
//     comes and goes cannot make the bridge flood the printer: three extra requests at most per time the slots stay
//     not fresh, the first no sooner than 10 s after a connect.
//   - When the reports carry everything again, the log says so once.
//
// A piece the printer has stopped sending for good (a firmware that dropped a field while the bridge ran) is not
// cured by asking: the warning stays the only sign, and a restart of the bridge – which forgets the merged report –
// the cure.
//
// No timers: every step is taken when a status report arrives, which is the condition anyway ("while reports
// arrive"; a printer that is quiet is another matter, see `reportIsFresh`). Time is counted on a monotonic clock, so
// that a wall clock set by NTP neither hurries nor delays a request.

import type { PrinterCommandTransport } from '../../adapters/printer/connection.ts';
import type { Logger } from '../../lib/log.ts';
import { buildPushAllPayload } from './commands.ts';
import type { ObservablePrinterState } from './control.ts';
import { slotPartsMissing } from './state.ts';

export const SLOT_RESYNC = {
  /** How long the reports of a connection may take to carry the slot values before the bridge says so and asks. */
  graceMs: 10_000,
  /** The least pause before the second and the third request; after the last one the bridge asks no more. */
  pausesMs: [60_000, 300_000],
} as const;

export type SlotResyncOptions = {
  store: ObservablePrinterState;
  /** Where `pushall` goes; without one (the replay) the bridge only warns. */
  transport: PrinterCommandTransport | null;
  log: Logger;
  /** A clock that never jumps, in milliseconds. Default `performance.now()`. */
  monotonicMs?: () => number;
  graceMs?: number;
  pausesMs?: readonly number[];
};

/** Watches the store; returns the function that stops watching. */
export function watchSlotValues(options: SlotResyncOptions): () => void {
  const { store, transport, log } = options;
  const monotonicMs = options.monotonicMs ?? (() => performance.now());
  const graceMs = options.graceMs ?? SLOT_RESYNC.graceMs;
  const pausesMs = options.pausesMs ?? SLOT_RESYNC.pausesMs;
  /** One request after the grace time, and one after each pause. */
  const maxRequests = pausesMs.length + 1;

  /** When the current connection was made (monotonic ms); `null` while there is none. */
  let connectedAtMs: number | null = null;
  /** The warning of this connection is out. */
  let warned = false;
  /** Requests sent since the slot values were last current, and when the last one went. */
  let requests = 0;
  let lastRequestAtMs = 0;
  /** A separate range from the connection's own numbers and the control's. */
  let sequence = 30_000;

  function askAgain(nowMs: number): void {
    if (!transport || requests >= maxRequests) return;
    // The first request goes at once; each further one waits its pause after the one before.
    if (requests > 0 && nowMs - lastRequestAtMs < (pausesMs[requests - 1] ?? 0)) return;
    requests += 1;
    lastRequestAtMs = nowMs;
    sequence += 1;
    log.info('Asked the printer for a full report again', { request: requests, of: maxRequests });
    transport.publish(buildPushAllPayload(String(sequence))).catch((err: unknown) => {
      log.debug('The request for a full report could not be sent', {
        code: (err as { code?: unknown } | null)?.code ?? null,
      });
    });
  }

  return store.subscribe((update) => {
    if (update.event.type === 'connected') {
      connectedAtMs = monotonicMs();
      warned = false;
      return;
    }
    if (update.event.type === 'disconnected') {
      connectedAtMs = null;
      return;
    }
    if (!update.isStatusReport || connectedAtMs === null || !update.state.connection.reachable) return;

    const missing = slotPartsMissing(update.state);
    if (missing.length === 0) {
      if (warned || requests > 0) log.info('The printer reports the slot values again', { requests });
      warned = false;
      requests = 0;
      return;
    }
    const nowMs = monotonicMs();
    if (nowMs - connectedAtMs < graceMs) return;
    if (!warned) {
      warned = true;
      log.warn(
        'The printer has not reported the slot values since the connection was made; the bridge acts on no slot until it does',
        { missing, waited_s: Math.round((nowMs - connectedAtMs) / 1000) },
      );
    }
    askAgain(nowMs);
  });
}
