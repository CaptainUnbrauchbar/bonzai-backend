// Stopping in order: the steps run one after the other (stop accepting requests, close the database, …), a step
// that fails does not keep the others from running, and a stop that hangs ends after a time limit. systemd sends
// SIGTERM on `systemctl stop` and at shutdown of the machine.

import type { Logger } from './log.ts';

export type ShutdownStep = { name: string; run: () => void | Promise<void> };

export type ShutdownOptions = {
  log: Logger;
  /** In the order to run them. */
  steps: ShutdownStep[];
  timeoutMs: number;
  /** `process.exit` unless given (tests record the code). */
  exit?: (code: number) => void;
};

/**
 * Returns the function to call on SIGINT and SIGTERM. The first call runs the steps and exits with 0, or with 1
 * when a step failed or the time limit passed. A second call while the first is still running exits at once.
 */
export function createShutdown(options: ShutdownOptions): (reason: string) => Promise<void> {
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let running = false;

  return async (reason) => {
    if (running) {
      options.log.warn('Second stop signal: exiting at once', { reason });
      exit(1);
      return;
    }
    running = true;
    options.log.info('Stopping', { reason });

    let failed = false;
    const timer = setTimeout(() => {
      options.log.error('Stopping took too long: exiting', { timeout_ms: options.timeoutMs });
      exit(1);
    }, options.timeoutMs);

    for (const step of options.steps) {
      try {
        await step.run();
      } catch (err) {
        failed = true;
        options.log.error('A step of stopping failed', { step: step.name, err });
      }
    }

    clearTimeout(timer);
    options.log.info('Stopped');
    exit(failed ? 1 : 0);
  };
}
