// Records every report of the printer to printer/raw/<start time>[-label].ndjson (git-ignored).
//
//   node printer/record.ts [--label print-ams] [--with-requests] [--duration <s>] [--out-dir <dir>]   (from spikes/)
//
// One JSON line per message: { "t": <ISO time>, "topic": ..., "payload": <parsed JSON> }. Our own
// requests (pushall, get_version) are recorded too, under the request topic. With --with-requests
// it also subscribes to device/{serial}/request, to see what a slicer sends (if the printer allows it).
// Sends pushall after every (re)connect and survives dropped connections. Stop with Ctrl+C.

import { parseArgs } from 'node:util';
import { numberFlag, run } from '../lib/cli.ts';
import { getVersion, newSequenceId, pushall } from './commands.ts';
import { loadPrinterEnv } from './env.ts';
import {
  connectPrinter,
  encodeCommand,
  explainMqttError,
  publishCommand,
  reportTopic,
  requestTopic,
  subscribe,
  waitForFirstConnect,
} from './mqtt-client.ts';
import { DEFAULT_RAW_DIR, Recording, recordingFileName } from './recording.ts';
import { describeMessage, isObject, mergeInto, statusLine } from './status.ts';
import type { Json, JsonObject } from './status.ts';

const time = (): string => new Date().toISOString().slice(11, 19);

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      label: { type: 'string' },
      'with-requests': { type: 'boolean' },
      'out-dir': { type: 'string' },
      duration: { type: 'string' },
    },
  });
  const durationS = values.duration === undefined ? undefined : numberFlag('duration', values.duration, 0);
  const env = loadPrinterEnv();
  const start = new Date();
  const client = connectPrinter(env, { reconnect: true });
  await waitForFirstConnect(client, env);

  const recording = new Recording(
    values['out-dir'] ?? DEFAULT_RAW_DIR,
    recordingFileName(start, values.label),
  );
  console.log(`${time()} connected to ${env.host}:${env.mqttPort}; recording to ${recording.path}`);
  const state: JsonObject = {};
  let lastStatus = '';
  let connects = 0;
  let lastMessageAt = Date.now();

  const send = async (payload: unknown): Promise<void> => {
    recording.write(requestTopic(env.serial), encodeCommand(payload));
    await publishCommand(client, env.serial, payload);
  };

  const onConnected = async (): Promise<void> => {
    connects += 1;
    if (connects > 1) console.log(`${time()} reconnected (connection ${connects})`);
    await subscribe(client, reportTopic(env.serial));
    if (values['with-requests']) {
      try {
        await subscribe(client, requestTopic(env.serial));
        console.log(`${time()} also subscribed to the request topic`);
      } catch (err) {
        console.log(`${time()} subscription to the request topic refused: ${(err as Error).message}`);
      }
    }
    await send(pushall(newSequenceId()).payload);
    await send(getVersion(newSequenceId(Date.now() + 1)).payload);
    console.log(`${time()} sent pushall and get_version`);
  };

  client.on('message', (topic, raw) => {
    lastMessageAt = Date.now();
    const line = recording.write(topic, raw);
    const payload = line.payload;
    if (!isObject(payload)) return;
    if (topic === reportTopic(env.serial)) mergeInto(state, payload as JsonObject);
    const other = describeMessage(payload as Json);
    if (other) console.log(`${time()} ${topic === reportTopic(env.serial) ? 'report' : topic}: ${other}`);
    const status = statusLine(state);
    if (status !== lastStatus) {
      lastStatus = status;
      console.log(`${time()} ${status}   [${recording.count} msgs]`);
    }
  });
  client.on('connect', () => {
    onConnected().catch((err: unknown) =>
      console.error(`${time()} after connect: ${(err as Error).message}`),
    );
  });
  client.on('close', () =>
    console.log(`${time()} connection closed - retrying every 5 s (recording continues)`),
  );
  client.on('offline', () => console.log(`${time()} offline`));
  client.on('reconnect', () => console.log(`${time()} reconnecting ...`));
  client.on('error', (err) => console.log(`${time()} ${explainMqttError(err, env)}`));

  // A quiet connection is suspicious: the P2S pushes a report about once a second.
  const quiet = setInterval(() => {
    const silentS = Math.round((Date.now() - lastMessageAt) / 1000);
    if (client.connected && silentS >= 30) console.log(`${time()} no message for ${silentS} s`);
  }, 30_000);

  const stop = (): void => {
    clearInterval(quiet);
    client.end(true, {}, () => {
      recording
        .close()
        .then(() => {
          console.log(`\n${time()} stopped. ${recording.count} messages in ${recording.path}`);
          process.exit(0);
        })
        .catch((err: unknown) => {
          console.error(`could not close the recording: ${(err as Error).message}`);
          process.exit(1);
        });
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // --duration: stop by itself after that many seconds (used by the smoke test, handy for short captures).
  if (durationS !== undefined) setTimeout(stop, durationS * 1000);

  await onConnected();
}

run(main);
