// Slots server for spike E: stands in for the bridge's `GET /api/printer` until its MQTT adapter exists (phase 1).
//
//   node orca-plugin/slots-server.ts [--port 8790] [--host 0.0.0.0] [--key <token>]           (run from spikes/)
//   node orca-plugin/slots-server.ts --fixture orca-plugin/fixtures/p2s-report.json [--key <token>]
//
// With the printer: connects over MQTT (spikes/.env, as record.ts), keeps the merged report state and answers
// with a snapshot in the shape of the bridge's PrinterSnapshot. With --fixture: no printer; the file is read again
// on every request, so editing it simulates a change in the AMS. Nothing is ever sent to the printer except
// `pushall` after each connect.

import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { parseArgs } from 'node:util';
import { CliError, intFlag, run } from '../lib/cli.ts';
import { newSequenceId, pushall } from '../printer/commands.ts';
import { loadPrinterEnv } from '../printer/env.ts';
import {
  connectPrinter,
  explainMqttError,
  publishCommand,
  reportTopic,
  subscribe,
  waitForFirstConnect,
} from '../printer/mqtt-client.ts';
import { parsePayload } from '../printer/recording.ts';
import { isObject, mergeInto } from '../printer/status.ts';
import type { JsonObject } from '../printer/status.ts';
import { createSlotsServer } from './slots-http.ts';
import { parseFixture, snapshotFromReport } from './snapshot.ts';
import type { ConnectionInfo } from './snapshot.ts';

const time = (): string => new Date().toISOString().slice(11, 19);

/** Snapshot source for --fixture: re-reads the file on every call. */
export function fixtureSource(path: string, startedAt = new Date()): () => unknown {
  return () => {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      throw new Error(`cannot read the fixture: ${(err as Error).message}`, { cause: err });
    }
    const fixture = parseFixture(text);
    const now = new Date();
    if (fixture.kind === 'snapshot') return { ...fixture.snapshot, generated_at: now.toISOString() };
    const connection: ConnectionInfo = {
      reachable: true,
      since: startedAt.toISOString(),
      lastReportAt: now.toISOString(),
    };
    return snapshotFromReport(fixture.state, connection, { now, startedAt, source: 'replay' });
  };
}

/** Snapshot source backed by the printer over MQTT. */
async function printerSource(startedAt: Date): Promise<() => unknown> {
  const env = loadPrinterEnv();
  const client = connectPrinter(env, { reconnect: true });
  await waitForFirstConnect(client, env);
  const state: JsonObject = {};
  const connection: ConnectionInfo = { reachable: true, since: new Date().toISOString(), lastReportAt: null };
  let lastAms = '';

  const setReachable = (reachable: boolean): void => {
    if (connection.reachable === reachable) return;
    connection.reachable = reachable;
    connection.since = new Date().toISOString();
  };
  const onConnected = async (): Promise<void> => {
    setReachable(true);
    await subscribe(client, reportTopic(env.serial));
    await publishCommand(client, env.serial, pushall(newSequenceId()).payload);
  };
  client.on('message', (topic, raw) => {
    if (topic !== reportTopic(env.serial)) return;
    const { payload } = parsePayload(raw);
    if (!isObject(payload)) return;
    mergeInto(state, payload as JsonObject);
    connection.lastReportAt = new Date().toISOString();
    // Log the AMS when it changes, to see the time from a spool change to the report.
    const print = isObject(state.print) ? state.print : {};
    const ams = JSON.stringify([print.ams, print.vir_slot ?? print.vt_tray]);
    if (ams !== lastAms) {
      lastAms = ams;
      const snap = snapshotFromReport(state, connection, { now: new Date(), startedAt, source: 'printer' });
      const trays = snap.ams.flatMap((u) =>
        u.trays.map(
          (t) =>
            `${u.id}/${t.slot}:${t.present ? `${t.material ?? '?'} ${t.filament_id ?? '-'} ${t.color_hex ?? '-'}` : 'empty'}`,
        ),
      );
      console.log(`${time()} AMS ${trays.join(' | ')} | ext:${snap.external_spool?.material ?? '-'}`);
    }
  });
  client.on('connect', () => {
    onConnected().catch((err: unknown) =>
      console.error(`${time()} after connect: ${(err as Error).message}`),
    );
  });
  client.on('close', () => {
    setReachable(false);
    console.log(`${time()} connection closed - retrying every 5 s`);
  });
  client.on('error', (err) => console.log(`${time()} ${explainMqttError(err, env)}`));
  await onConnected();
  console.log(`${time()} connected to the printer over MQTT`);

  return () => {
    if (connection.lastReportAt === null) throw new Error('no report from the printer yet');
    return snapshotFromReport(state, connection, { now: new Date(), startedAt, source: 'printer' });
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      key: { type: 'string' },
      fixture: { type: 'string' },
    },
  });
  const port = intFlag('port', values.port, 8790);
  const host = values.host ?? '0.0.0.0';
  const startedAt = new Date();
  const source = values.fixture ? fixtureSource(values.fixture, startedAt) : await printerSource(startedAt);
  if (values.fixture) source(); // fail now, not at the first request, if the fixture is unreadable

  const server = createSlotsServer({
    snapshot: source,
    log: (line) => console.log(`${time()} ${line}`),
    ...(values.key === undefined ? {} : { key: values.key }),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) =>
      reject(
        err.code === 'EADDRINUSE'
          ? new CliError(`port ${port} is already in use; try --port ${port + 1}`)
          : new CliError(`cannot listen on ${host}:${port}: ${err.message}`),
      ),
    );
    server.listen(port, host, resolve);
  });
  console.log(
    `listening on ${host}:${port}; source: ${values.fixture ? `fixture ${values.fixture}` : 'printer (MQTT)'}`,
  );
  console.log(
    values.key ? 'key check: on (Authorization: Bearer <key>)' : 'key check: off (any request is accepted)',
  );
  console.log('Type one of these into the plug-in config as "bridge_url":');
  console.log(`  http://127.0.0.1:${port}   (OrcaSlicer on this machine)`);
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) console.log(`  http://${ni.address}:${port}`);
    }
  }
  console.log('Stop with Ctrl+C.');
  const stop = (): void => {
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (import.meta.main) run(main);
