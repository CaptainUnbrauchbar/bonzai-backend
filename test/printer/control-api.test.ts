import { describe, expect, it } from 'vitest';
import type { Timers } from '../../src/adapters/printer/connection.ts';
import { createSimulatedPrinterControl } from '../../src/adapters/printer/control-mock.ts';
import { createPrinterSimulation, SIMULATION_TIMELINE as T } from '../../src/adapters/printer/simulation.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createPrinterControlService, REPORT_STALE_MS } from '../../src/services/printer/control.ts';
import { createPrinterService } from '../../src/services/printer/snapshot.ts';
import { createPrinterStateStore } from '../../src/services/printer/state.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { as, testApp, testQueue } from '../helpers.ts';

// The routes of the extended control (AP-42): admin only, their answers, and every refusal – by token kind, by input,
// by the printer's state, by the queue, by a silent printer and by a printer that does not confirm in time.

const ROUTES: [string, unknown][] = [
  ['/api/printer/temperature', { heater: 'nozzle', target: 200 }],
  ['/api/printer/fan', { fan: 'part', percent: 50 }],
  ['/api/printer/airduct', { mode: 'cooling' }],
  ['/api/printer/gcode', { line: 'M400', confirm: true }],
  ['/api/printer/load', { ams_id: 0, tray_id: 1 }],
  ['/api/printer/unload', undefined],
];

const START = Date.parse('2026-12-16T12:00:00Z');

/** The app on the simulated printer, with the queue's plate and lock, at `seconds` into the simulation's cycle. */
function mockApp() {
  let elapsed = 1000;
  const queue = testQueue();
  queue.printerObserved({ at: 1000, connected: true, gcodeState: 'IDLE', printRef: null });
  const simulated = createSimulatedPrinterControl({
    source: createPrinterSimulation({ now: () => new Date(START + elapsed) }),
    plate: () => queue.plate(),
    queueActive: () => queue.activeJob() !== null,
    log: silentLogger,
    now: () => new Date(START + elapsed).toISOString(),
    nowMs: () => START + elapsed,
    // An answer takes the printer's time on the simulated clock; no late confirmations here.
    sleep: async (ms) => {
      elapsed += ms;
    },
    controlLateEvery: 0,
  });
  const printer = createPrinterService({
    source: simulated.source,
    plate: () => queue.plate(),
    now: () => new Date(START + elapsed).toISOString(),
  });
  const app = testApp({}, silentLogger, printer, { queue, control: simulated.control });
  return {
    app,
    queue,
    at: (seconds: number) => {
      elapsed = seconds * 1000;
    },
  };
}

const post = (
  app: ReturnType<typeof testApp>,
  path: string,
  body?: unknown,
  role: 'admin' | 'panel' | 'slicer' = 'admin',
  language = 'en',
) =>
  app.request(path, {
    method: 'POST',
    headers: as(role, {
      'Accept-Language': language,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const errorOf = async (res: Response) => ((await res.json()) as ErrorResponse).error;

describe('extended control routes: access', () => {
  it.each(ROUTES)('%s is for the admin only: the panel and the slicer get 403', async (path, body) => {
    const { app } = mockApp();
    for (const role of ['panel', 'slicer'] as const) {
      const res = await post(app, path, body, role);
      expect(res.status, `${role} ${path}`).toBe(403);
    }
  });

  it('are named admin only in the OpenAPI document', async () => {
    const doc = (await (await testApp().request('/api/openapi.json', { headers: as() })).json()) as {
      paths: Record<string, Record<string, { 'x-roles'?: string[] }>>;
    };
    for (const [path] of ROUTES) expect(doc.paths[path]?.post?.['x-roles'], path).toEqual(['admin']);
  });
});

describe('extended control routes against the simulated printer', () => {
  it('answer the confirmed commands with 200 and the sent ones with 202', async () => {
    const { app, queue } = mockApp();
    queue.confirmPlate();

    const temperature = await post(app, '/api/printer/temperature', { heater: 'bed', target: 60 });
    expect(temperature.status).toBe(200);
    expect(await temperature.json()).toEqual({
      heater: 'bed',
      target: 60,
      reported_target: 60,
      confirmed_at: '2026-12-16T12:00:02.000Z',
      off_at: '2026-12-16T12:30:02.000Z',
    });
    const snapshot = (await (await app.request('/api/printer', { headers: as() })).json()) as {
      temperatures: { bed: { target: number } };
    };
    expect(snapshot.temperatures.bed.target).toBe(60);

    expect(await (await post(app, '/api/printer/fan', { fan: 'part', percent: 100 })).json()).toMatchObject({
      fan: 'part',
      percent: 100,
    });
    expect(await (await post(app, '/api/printer/airduct', { mode: 'cooling' })).json()).toMatchObject({
      mode: 'cooling',
      mode_id: 0,
    });

    const gcode = await post(app, '/api/printer/gcode', { line: 'M400', confirm: true });
    expect(gcode.status).toBe(202);
    expect(await gcode.json()).toMatchObject({ status: 'sent', printer_reply: 'success' });

    const load = await post(app, '/api/printer/load', { ams_id: 0, tray_id: 1 });
    expect(load.status).toBe(202);
    expect(await load.json()).toMatchObject({ status: 'started', action: 'load', ams_id: 0, tray_id: 1 });
    // The change runs: the next one waits.
    expect((await post(app, '/api/printer/unload')).status).toBe(409);
  });

  it('read no body larger than 1 KiB (413)', async () => {
    const { app } = mockApp();
    for (const [path] of ROUTES) {
      const res = await post(app, path, { line: 'M'.repeat(2000), confirm: true });
      expect(res.status, path).toBe(413);
      expect((await errorOf(res)).code).toBe('payload_too_large');
    }
  });

  it.each([
    ['a nozzle above 300 °C', '/api/printer/temperature', { heater: 'nozzle', target: 301 }],
    ['a bed above 110 °C', '/api/printer/temperature', { heater: 'bed', target: 111 }],
    ['the chamber', '/api/printer/temperature', { heater: 'chamber', target: 40 }],
    ['a fraction of a degree', '/api/printer/temperature', { heater: 'nozzle', target: 200.5 }],
    ['a fan above 100 %', '/api/printer/fan', { fan: 'part', percent: 110 }],
    ['a fan between the screen’s steps', '/api/printer/fan', { fan: 'part', percent: 55 }],
    ['the chamber fan', '/api/printer/fan', { fan: 'chamber', percent: 50 }],
    ['the auxiliary fan', '/api/printer/fan', { fan: 'aux', percent: 50 }],
    ['the laser mode', '/api/printer/airduct', { mode: 'laser' }],
    ['two G-code lines', '/api/printer/gcode', { line: 'G28\nG1 Z5', confirm: true }],
    ['a G-code line without confirm', '/api/printer/gcode', { line: 'M400' }],
    ['a G-code line with confirm false', '/api/printer/gcode', { line: 'M400', confirm: false }],
    ['an empty G-code line', '/api/printer/gcode', { line: '', confirm: true }],
    ['a move off the allowlist', '/api/printer/gcode', { line: 'G1 Z-20', confirm: true }],
    ['a heater code off the allowlist', '/api/printer/gcode', { line: 'M140 S110', confirm: true }],
    ['a settings code off the allowlist', '/api/printer/gcode', { line: 'M502', confirm: true }],
    ['a flow factor off the allowlist', '/api/printer/gcode', { line: 'M221 S5000', confirm: true }],
    ['a fan speed out of range', '/api/printer/gcode', { line: 'M106 P1 S300', confirm: true }],
    ['a G-code line of 121 characters', '/api/printer/gcode', { line: 'M'.repeat(121), confirm: true }],
    ['the external holder', '/api/printer/load', { ams_id: 255, tray_id: 254 }],
    ['a slot that does not exist', '/api/printer/load', { ams_id: 0, tray_id: 9 }],
    ['no body', '/api/printer/temperature', undefined],
  ])('refuse %s with 400', async (_name, path, body) => {
    const { app } = mockApp();
    const res = await post(app, path, body);
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe('validation_error');
  });

  it('refuse by the printer’s state and the plate, in the language of the request', async () => {
    const { app, queue, at } = mockApp();

    // The plate is `unknown` after a start of the bridge: no heat, no G-code line; switching off goes.
    const heat = await post(app, '/api/printer/temperature', { heater: 'bed', target: 60 }, 'admin', 'de');
    expect(heat.status).toBe(409);
    expect((await errorOf(heat)).message).toContain('Räum zuerst die Druckplatte ab');
    const gcode = await post(app, '/api/printer/gcode', { line: 'M400', confirm: true }, 'admin', 'de');
    expect(gcode.status).toBe(409);
    expect((await errorOf(gcode)).message).toContain('Druckplatte leer ist');
    expect((await post(app, '/api/printer/temperature', { heater: 'bed', target: 0 })).status).toBe(200);
    queue.confirmPlate();

    // During the simulated print: nothing that moves, heats or feeds; a fan still.
    at(T.printing / 1000 + 5);
    for (const [path, body] of ROUTES) {
      const res = await post(app, path, body);
      expect(res.status, path).toBe(path === '/api/printer/fan' ? 200 : 409);
    }
  });

  it('refuse while a job of the queue is being started', async () => {
    const { app, queue } = mockApp();
    queue.confirmPlate();
    const job = queue.add({ filename: 'box.gcode.3mf', filePath: 'files/box.gcode.3mf', plate: 1 });
    queue.setPreflight(job.id, 'passed');
    queue.release(job.id);
    queue.beginStart();
    expect(queue.activeJob()?.status).toBe('UPLOADING');

    for (const path of [
      '/api/printer/load',
      '/api/printer/unload',
      '/api/printer/gcode',
      '/api/printer/temperature',
    ]) {
      const body = ROUTES.find(([p]) => p === path)?.[1];
      const res = await post(app, path, body);
      expect(res.status, path).toBe(409);
      expect((await errorOf(res)).message, path).toContain('job of the queue');
    }
  });
});

describe('extended control routes against the real control service', () => {
  /** The real control on a store fed by hand: the clock follows the reports unless moved ahead. */
  function realApp() {
    const store = createPrinterStateStore({ kind: 'printer', startedAt: '2026-12-18T12:00:00.000Z' });
    const pending: { run: () => void; ms: number }[] = [];
    const timers: Timers = {
      setTimeout: (run, ms) => {
        const entry = { run, ms };
        pending.push(entry);
        return entry;
      },
      clearTimeout: (handle) => {
        const idx = pending.indexOf(handle as (typeof pending)[number]);
        if (idx >= 0) pending.splice(idx, 1);
      },
    };
    const published: unknown[] = [];
    let nowMs = Date.parse('2026-12-18T12:00:01.000Z');
    const control = createPrinterControlService({
      store,
      transport: { publish: async (payload) => void published.push(payload) },
      plate: () => ({ state: 'clear', type: 'textured_plate' }),
      queueActive: () => false,
      log: silentLogger,
      timers,
      now: () => new Date(nowMs).toISOString(),
      nowMs: () => nowMs,
    });
    store.handle({ type: 'connected', at: '2026-12-18T12:00:00.000Z' });
    store.handle({
      type: 'message',
      at: '2026-12-18T12:00:01.000Z',
      payload: {
        print: {
          command: 'push_status',
          gcode_state: 'IDLE',
          ams_status: 0,
          nozzle_temper: 25,
          nozzle_target_temper: 0,
        },
      },
    });
    const printer = createPrinterService({
      source: store,
      plate: () => ({ state: 'clear', since: '2026-12-18T12:00:00Z', type: 'textured_plate' }),
    });
    const app = testApp({}, silentLogger, printer, { control });
    return {
      app,
      published,
      fireAll: () => {
        for (const entry of pending.splice(0)) entry.run();
      },
      advance: (ms: number) => {
        nowMs += ms;
      },
      /** The printer's answer to the last published command. */
      answer: (patch: Record<string, unknown>) => {
        const print = (published.at(-1) as { print: { command: string; sequence_id: string } }).print;
        store.handle({
          type: 'message',
          at: new Date(nowMs).toISOString(),
          payload: { print: { command: print.command, sequence_id: print.sequence_id, ...patch } },
        });
      },
    };
  }

  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it('answer 503 when the printer has sent no report for more than 10 s', async () => {
    const r = realApp();
    r.advance(REPORT_STALE_MS + 1);
    const res = await post(r.app, '/api/printer/temperature', { heater: 'nozzle', target: 0 }, 'admin', 'de');
    expect(res.status).toBe(503);
    expect((await errorOf(res)).message).toContain('seit über 10 Sekunden');
    expect(r.published).toEqual([]);
  });

  it('answer 504 in German when the printer does not confirm the target in time', async () => {
    const r = realApp();
    const response = post(
      r.app,
      '/api/printer/temperature',
      { heater: 'nozzle', target: 200 },
      'admin',
      'de',
    );
    await settle();
    expect(r.published).toHaveLength(1);
    r.fireAll();
    const res = await response;
    expect(res.status).toBe(504);
    // Never a text that suggests nothing happened: the command went out, and the printer reports what it reports.
    expect(await res.json()).toEqual({
      error: {
        code: 'timeout',
        message:
          'Der Befehl für 200 °C ging an den Drucker, aber binnen 10 s hat kein Bericht dieses Ziel gezeigt; der ' +
          'Drucker meldet jetzt 0 °C. Schau am Drucker nach: Der Befehl kann noch wirken. Die Bridge schaltet die ' +
          'Heizung so oder so nach 30 Minuten ab.',
      },
    });
  });

  it('answer 202 sent for a G-code line the printer answered, and 409 for one it refused', async () => {
    const r = realApp();
    const accepted = post(r.app, '/api/printer/gcode', { line: 'M400', confirm: true });
    await settle();
    r.answer({ result: 'SUCCESS' });
    const ok = await accepted;
    expect(ok.status).toBe(202);
    expect(await ok.json()).toMatchObject({
      status: 'sent',
      command: 'gcode_line',
      printer_reply: 'success',
    });

    const refused = post(r.app, '/api/printer/gcode', { line: 'M400', confirm: true });
    await settle();
    r.answer({ result: 'FAIL', reason: 'ERROR STATE' });
    expect((await refused).status).toBe(409);

    const silent = post(r.app, '/api/printer/gcode', { line: 'M400', confirm: true });
    await settle();
    r.fireAll();
    const none = await silent;
    expect(none.status).toBe(202);
    expect(await none.json()).toMatchObject({ status: 'sent', command: 'gcode_line', printer_reply: 'none' });
  });
});
