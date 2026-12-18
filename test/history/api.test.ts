// GET /api/history with tokens: the records newest first, paged; 503 on a bridge without print records.

import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createPrintHistory } from '../../src/services/history/service.ts';
import { createQueueService } from '../../src/services/queue/service.ts';
import { HistoryPageSchema } from '../../src/shared/history.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { as, testApp } from '../helpers.ts';

/** The app with a queue whose jobs `count` ended: each one's upload was cancelled. */
function appWithRecords(count: number) {
  const db = openDatabase(':memory:');
  migrate(db);
  const history = createPrintHistory({ db, log: silentLogger });
  const queue = createQueueService({ db, log: silentLogger, onJobSaved: history.jobSaved });
  queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
  queue.confirmPlate();
  for (let n = 1; n <= count; n += 1) {
    const job = queue.add({
      filename: `part-${n}.gcode.3mf`,
      filePath: `files/part-${n}.gcode.3mf`,
      plate: 1,
    });
    queue.setPreflight(job.id, 'passed');
    queue.release(job.id);
    const begun = queue.beginStart();
    if ('started' in begun) queue.cancel(begun.started.id);
  }
  return testApp({}, silentLogger, undefined, { queue, history });
}

describe('GET /api/history', () => {
  it('answers the records newest first, for the panel too', async () => {
    const app = appWithRecords(3);

    const res = await app.request('/api/history', { headers: as('panel') });

    expect(res.status).toBe(200);
    const page = HistoryPageSchema.parse(await res.json());
    expect(page.records.map((record) => record.file_name)).toEqual([
      'part-3.gcode.3mf',
      'part-2.gcode.3mf',
      'part-1.gcode.3mf',
    ]);
    expect(page.records[0]).toMatchObject({ source: 'queue', result: 'cancelled', sent_at: null });
    expect(page.next_before).toBeNull();
  });

  it('pages with limit and before', async () => {
    const app = appWithRecords(3);

    const first = HistoryPageSchema.parse(
      await (await app.request('/api/history?limit=2', { headers: as() })).json(),
    );
    const second = HistoryPageSchema.parse(
      await (await app.request(`/api/history?limit=2&before=${first.next_before}`, { headers: as() })).json(),
    );

    expect(first.records).toHaveLength(2);
    expect(second.records.map((record) => record.file_name)).toEqual(['part-1.gcode.3mf']);
    expect(second.next_before).toBeNull();
  });

  it('refuses a limit out of range', async () => {
    const app = appWithRecords(0);

    const res = await app.request('/api/history?limit=0', { headers: as() });

    expect(res.status).toBe(400);
  });

  it('answers 503 on a bridge without print records', async () => {
    const res = await testApp().request('/api/history', {
      headers: as('panel', { 'Accept-Language': 'de' }),
    });

    expect(res.status).toBe(503);
    expect(((await res.json()) as ErrorResponse).error.message).toBe(
      'Der Druckverlauf ist auf dieser Bridge nicht verfügbar.',
    );
  });
});
