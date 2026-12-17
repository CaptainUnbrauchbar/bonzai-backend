// The mock printer that replays a recording of the real one (`MOCK_HARDWARE=true` with `MOCK_PRINTER=replay`): the
// messages of the report topic go to the state store at the pace they were recorded, so the bridge shows exactly what
// it showed – or would have shown – at the printer. Beside the simulation, which is made up; this one is real data.
//
// Pacing: each message after the gap it had to the one before, divided by the speed (`MOCK_PRINTER_SPEED`); a gap is
// at most 30 s, so a recording with a pause in it does not stand still. The events carry the time of playback, not
// the recorded time. At the end the replay "loses the connection" for 5 s and starts again from the first message.
// Messages on the request topic (what was sent to the printer) are left out.

import type { PrinterEvent } from '../../services/printer/state.ts';
import { nodeTimers, type PrinterConnection, type Timers } from './connection.ts';
import type { RecordedMessage } from './recording.ts';

export const MAX_GAP_MS = 30_000;
export const LOOP_PAUSE_MS = 5_000;

export type ReplayOptions = {
  messages: RecordedMessage[];
  onEvent: (event: PrinterEvent) => void;
  /** Times the recorded pace; 1 unless given. */
  speed?: number;
  now?: () => Date;
  timers?: Timers;
};

/** The wait before each report of a recording, in milliseconds of playback. */
export function replayDelays(messages: RecordedMessage[], speed = 1): number[] {
  return messages.map((message, index) => {
    const before = messages[index - 1];
    if (!before) return 0;
    const gap = Date.parse(message.t) - Date.parse(before.t);
    return Math.max(0, Math.min(gap, MAX_GAP_MS)) / speed;
  });
}

export function createPrinterReplay({
  messages,
  onEvent,
  speed = 1,
  now = () => new Date(),
  timers = nodeTimers,
}: ReplayOptions): PrinterConnection {
  const reports = messages.filter((message) => message.topic.endsWith('/report'));
  const delays = replayDelays(reports, speed);
  let timer: unknown = null;
  let next = 0;
  let running = false;

  const at = () => now().toISOString();
  const wait = (ms: number, run: () => void) => {
    timer = timers.setTimeout(() => {
      timer = null;
      if (running) run();
    }, ms);
  };

  const begin = () => {
    next = 0;
    onEvent({ type: 'connected', at: at() });
    step();
  };

  /** Delivers every message that is due now, then waits for the next one (or for the next round). */
  function step() {
    while (next < reports.length && (delays[next] ?? 0) === 0) deliver();
    if (next < reports.length) {
      wait(delays[next] ?? 0, () => {
        deliver();
        step();
      });
      return;
    }
    onEvent({ type: 'disconnected', at: at() });
    wait(LOOP_PAUSE_MS / speed, begin);
  }

  function deliver() {
    const message = reports[next];
    next += 1;
    if (message) onEvent({ type: 'message', at: at(), payload: message.payload });
  }

  return {
    start() {
      if (running || reports.length === 0) return;
      running = true;
      begin();
    },
    stop() {
      running = false;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      return Promise.resolve();
    },
  };
}
