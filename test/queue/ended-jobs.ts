// Jobs with real files in a temporary data folder, driven through the queue's own rules to their end: for the
// retention of the files of ended jobs and the API around it.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QueueService } from '../../src/services/queue/service.ts';
import type { JobRecord } from '../../src/services/queue/store.ts';

export type Ending = 'COMPLETED' | 'FAILED' | 'CANCELLED';

/** A wall clock that moves a second with every reading, so that the order of the end times is the order of ends. */
export function tickingClock(start = Date.parse('2026-12-18T10:00:00Z')): () => string {
  let seconds = 0;
  return () => new Date(start + 1000 * seconds++).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function jobFiles(queue: QueueService, dataDir: string) {
  let at = 0;
  const report = (gcodeState: string, printRef: string | null = null) => {
    at += 1000;
    queue.printerObserved({ at, connected: true, gcodeState, printRef });
  };
  const pathOf = (name: string) => `files/${name}.gcode.3mf`;

  /** Starts a queued job by the queue's rules: released, plate confirmed, start sent; the printer shows it. */
  const start = (id: number): JobRecord => {
    queue.setPreflight(id, 'passed');
    queue.release(id);
    report('IDLE');
    queue.confirmPlate();
    const begun = queue.beginStart();
    if (!('started' in begun) || begun.started.id !== id) throw new Error(`job ${id} did not start`);
    queue.startSent(id, `task-${id}`);
    report('RUNNING', `task-${id}`);
    return queue.job(id);
  };

  return {
    pathOf,
    start,
    /** A person confirms the plate empty: the job whose print was on it is no longer the plate's. */
    clearPlate: () => {
      report('IDLE');
      queue.confirmPlate();
    },
    /** Whether the file of `name` is on the disk. */
    stored: (name: string) => existsSync(join(dataDir, pathOf(name))),
    /** Writes a file of `bytes` bytes and queues a job for it (on hold, pre-flight pending). */
    add: (name: string, bytes = 1000): JobRecord => {
      mkdirSync(join(dataDir, 'files'), { recursive: true });
      writeFileSync(join(dataDir, pathOf(name)), Buffer.alloc(bytes, 1));
      return queue.add({ filename: `${name}.gcode.3mf`, filePath: pathOf(name), plate: 1 });
    },
    /** Starts a queued job and ends it the way asked. */
    end: (id: number, ending: Ending): JobRecord => {
      start(id);
      if (ending === 'CANCELLED') queue.cancel(id);
      report(ending === 'COMPLETED' ? 'FINISH' : 'FAILED', `task-${id}`);
      const job = queue.job(id);
      if (job.status !== ending) throw new Error(`job ${id} ended ${job.status}, not ${ending}`);
      return job;
    },
  };
}
