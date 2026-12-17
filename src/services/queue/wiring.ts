// Connects printer state updates (MQTT / replay state store, or the clock-driven simulation) to
// `queue.printerObserved(...)`, so the queue tracks active prints, foreign prints and connection drops.
// Pure conversion functions + small lifecycle helpers; no Hono imports.

import type { Logger } from '../../lib/log.ts';
import type { PrinterReading, PrinterStateName } from '../../shared/printer.ts';
import type { PrinterStatus } from '../printer/model.ts';
import { classifyMessage } from '../printer/report.ts';
import type { PrinterStateSource } from '../printer/source.ts';
import type { PrinterEvent, PrinterState, PrinterStateStore } from '../printer/state.ts';
import type { PrinterObservation } from './machine.ts';
import type { QueueService } from './service.ts';

const GCODE_STATE_OF: Record<PrinterStateName, string | null> = {
  idle: 'IDLE',
  preparing: 'PREPARE',
  printing: 'RUNNING',
  paused: 'PAUSE',
  finished: 'FINISH',
  failed: 'FAILED',
  unknown: null,
};

/**
 * Identifies a print across status reports (`printRef` in `docs/QUEUE.md`).
 * Spike B confirmed on the P2S that `task_id` is echoed from `project_file` throughout the print and kept on
 * `FINISH` and `FAILED`. Without a real `task_id` (absent or `"0"`, as for a print started at the printer's screen)
 * the print has no name: `subtask_name` is a file name, and the same file printed again at the screen during an
 * outage would look like the same print – no proof that nothing was printed meanwhile.
 */
export function printRefOf(status: PrinterStatus): string | null {
  const taskId = status.job?.task_id ?? null;
  return taskId !== null && taskId !== '0' ? taskId : null;
}

/**
 * Turns one `PrinterEvent` and the resulting `PrinterState` into a `PrinterObservation` for the queue, or `null`
 * when the event carries no status update.
 *
 * On `connected`, waits for the first `push_status` report before reporting `connected: true`: emitting an empty
 * `gcodeState: null` before the first report would look like an unrecognised state and needlessly drop a `clear`
 * plate to `unknown` on a brief reconnect.
 */
export function observationFromPrinterEvent(
  event: PrinterEvent,
  state: PrinterState,
  atMs: number,
): PrinterObservation | null {
  if (event.type === 'disconnected') {
    return { at: atMs, connected: false, gcodeState: null, printRef: null };
  }
  if (event.type !== 'message') return null;
  if (!state.connection.reachable || state.status === null) return null;
  if (classifyMessage(event.payload).kind !== 'status') return null;

  return {
    at: atMs,
    connected: true,
    gcodeState: state.status.gcode_state,
    printRef: printRefOf(state.status),
  };
}

/** Turns a `PrinterReading` (used for the clock-driven simulation) into a `PrinterObservation`. */
export function observationFromReading(reading: PrinterReading, atMs: number): PrinterObservation {
  if (!reading.connection.reachable) {
    return { at: atMs, connected: false, gcodeState: null, printRef: null };
  }
  const printRef = reading.job ? `${reading.job.name ?? ''}|${reading.job.started_at ?? ''}` : null;
  return {
    at: atMs,
    connected: true,
    gcodeState: GCODE_STATE_OF[reading.state],
    printRef,
  };
}

/** Whether a message is a status report whose own `print` object names `gcode_state` (a full one, like the answer
 * to `pushall`), as opposed to a partial report that only carries what changed. */
function namesGcodeState(payload: unknown): boolean {
  const message = classifyMessage(payload);
  return message.kind === 'status' && Object.hasOwn(message.report, 'gcode_state');
}

/**
 * Wraps `store.handle` so every MQTT or replay event updates the printer state store and then notifies the queue.
 *
 * The store merges reports and keeps the last values across a lost connection. After a (re)connect the queue
 * therefore hears of the printer only once a status report of this connection has named `gcode_state` itself (in
 * practice the answer to `pushall`): a partial first report would otherwise pass the state and print of before the
 * outage off as fresh. An error of the queue is logged and the bridge keeps running: one bad report must not stop
 * the printer connection.
 */
export function wirePrinterStoreToQueue(
  store: PrinterStateStore,
  queue: QueueService,
  options: { log: Logger; monotonicMs?: () => number },
): (event: PrinterEvent) => void {
  const { log } = options;
  const monotonicMs = options.monotonicMs ?? (() => Math.floor(performance.now()));
  /** A status report of the current connection has named `gcode_state`. */
  let fresh = false;
  /** The last call of the queue failed: the next failure is not logged again. */
  let failing = false;

  return (event) => {
    store.handle(event);
    if (event.type !== 'message') fresh = false;
    else if (namesGcodeState(event.payload)) fresh = true;
    if (event.type === 'message' && !fresh) return;

    const observation = observationFromPrinterEvent(event, store.state(), monotonicMs());
    if (!observation) return;
    try {
      queue.printerObserved(observation);
      failing = false;
    } catch (error) {
      if (!failing) log.error('The queue could not take a printer report', { err: error });
      failing = true;
    }
  };
}

/**
 * Periodically feeds a pull-only `PrinterStateSource` (the simulation) into `queue.printerObserved`.
 * Observes immediately once so the initial state is visible right away.
 */
export function watchSourceForQueue(
  source: PrinterStateSource,
  queue: QueueService,
  options: { intervalMs?: number; monotonicMs?: () => number } = {},
): { stop(): void } {
  const intervalMs = options.intervalMs ?? 1_000;
  const monotonicMs = options.monotonicMs ?? (() => Math.floor(performance.now()));
  const tick = () => queue.printerObserved(observationFromReading(source.current(), monotonicMs()));

  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
