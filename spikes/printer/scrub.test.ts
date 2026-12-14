// Tests for the scrubber with a made-up recording. Every identifier below is invented; the addresses are
// from the documentation ranges (RFC 5737 192.0.2.0/24, RFC 7042 MAC 02:00:5E:...).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkText, Scrubber } from './scrub-lib.ts';

const SERIAL = '01P99A0TEST0001';
const AMS_SN = '19F99B0TEST0002';
const CODE = '13572468';
const HOST = '192.0.2.10';

const lines = [
  {
    t: '2026-12-14T10:00:00.000Z',
    topic: `device/${SERIAL}/request`,
    payload: { pushing: { sequence_id: '20001', command: 'pushall', version: 1, push_target: 1 } },
  },
  {
    t: '2026-12-14T10:00:00.500Z',
    topic: `device/${SERIAL}/report`,
    payload: {
      info: {
        command: 'get_version',
        sequence_id: '20002',
        module: [
          { name: 'ota', product_name: 'Bambu Lab P2S', sn: SERIAL, sw_ver: '01.03.00.00', hw_ver: 'N/A' },
          {
            name: 'n3f/0',
            product_name: 'AMS 2 Pro (1)',
            sn: AMS_SN,
            sw_ver: '05.00.22.22',
            hw_ver: 'N3F05',
          },
          { name: 'th', sn: 'N/A', sw_ver: '03.00.25.84' },
        ],
      },
    },
  },
  {
    t: '2026-12-14T10:00:01.000Z',
    topic: `device/${SERIAL}/report`,
    payload: {
      print: {
        command: 'push_status',
        gcode_state: 'RUNNING',
        subtask_name: 'Benchy_Test',
        gcode_file: '/data/Metadata/plate_1.gcode',
        task_id: '987654321',
        project_id: '0',
        model_id: 'USabc123def45678',
        net: {
          conf: 16,
          info: [
            { ip: 167903424, mask: 16777215 },
            { ip: 0, mask: 0 },
          ],
        },
        ipcam: { rtsp_url: `rtsps://${HOST}:322/streaming/live/1` },
        upload: { oss_url: 'https://upload.example.invalid/path?token=abcdef' },
        wifi_signal: '-63dBm',
        ssid: 'SpikeTestWifi',
        user_id: '7654321',
        ams: {
          ams: [
            {
              id: '0',
              sn: AMS_SN,
              tray: [
                { id: '0', tag_uid: '0000000000000000', tray_uuid: '00000000000000000000000000000000' },
                { id: '1', tag_uid: 'A1B2C3D4E5F60708', tray_uuid: 'C234B32CD1C14E0587B0CF6BF8753D0F' },
              ],
            },
          ],
        },
        mac: '02:00:5E:10:00:01',
        dev_access_code: CODE,
      },
    },
  },
  {
    t: '2026-12-14T10:00:02.000Z',
    topic: `device/${SERIAL}/request`,
    payload: {
      print: { command: 'project_file', url: 'ftp:///Benchy_Test.gcode.3mf', file: 'Benchy_Test.gcode.3mf' },
    },
  },
  {
    t: '2026-12-14T10:00:03.000Z',
    topic: `device/${SERIAL}/report`,
    payload: { mc_print: { command: 'push_info', param: `connected to ${HOST} code ${CODE} ams ${AMS_SN}` } },
  },
];

const raw = `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
const secrets = { serial: SERIAL, accessCode: CODE, host: HOST };

type Line = { topic: string; payload: Record<string, Record<string, unknown>> };

function parse(text: string): Line[] {
  return text
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Line);
}

test('the raw recording fails the check', () => {
  const kinds = new Set(
    checkText(raw, secrets)
      .filter((f) => f.severity === 'error')
      .map((f) => f.kind),
  );
  assert.deepEqual([...kinds].sort(), ['IPv4 address', 'MAC address', 'env value', 'integer IP']);
});

test('the scrubbed recording passes the check and contains no identifier', () => {
  const clean = new Scrubber(secrets).scrubNdjson(raw);
  const errors = checkText(clean, secrets).filter((f) => f.severity === 'error');
  assert.deepEqual(errors, []);
  for (const value of [
    SERIAL,
    AMS_SN,
    CODE,
    HOST,
    'SpikeTestWifi',
    '7654321',
    '987654321',
    'Benchy_Test',
    'token=',
  ]) {
    assert.equal(clean.includes(value), false, `still contains ${value}`);
  }
  assert.equal(checkText(clean, secrets).length, 0, 'no warnings either');
});

test('the same value always maps to the same placeholder', () => {
  const out = parse(new Scrubber(secrets).scrubNdjson(raw));
  assert.equal(out[0]?.topic, 'device/PRINTER-SERIAL/request');
  assert.equal(out[1]?.topic, 'device/PRINTER-SERIAL/report');
  const modules = out[1]?.payload.info?.module as { sn: string; sw_ver: string }[];
  assert.equal(modules[0]?.sn, 'PRINTER-SERIAL');
  assert.equal(modules[1]?.sn, 'SN-1');
  assert.equal(modules[2]?.sn, 'N/A');
  const print = out[2]?.payload.print as Record<string, unknown>;
  const ams = (print.ams as { ams: { sn: string; tray: { tag_uid: string; tray_uuid: string }[] }[] }).ams[0];
  assert.equal(ams?.sn, 'SN-1');
  assert.equal(ams?.tray[0]?.tag_uid, '0000000000000000', 'empty tags stay as they are');
  assert.equal(ams?.tray[1]?.tag_uid, 'TAG-1');
  assert.equal(ams?.tray[1]?.tray_uuid, 'TAG-2');
  // The host in a URL and in a log line get the same placeholder.
  assert.equal((print.ipcam as { rtsp_url: string }).rtsp_url, 'rtsps://IP-1:322/streaming/live/1');
  const info = out[4]?.payload.mc_print?.param as string;
  assert.equal(info, 'connected to IP-1 code ACCESS-CODE ams SN-1');
  // File and job names stay consistent between report and request.
  assert.equal(print.subtask_name, 'FILE-1');
  assert.equal(out[3]?.payload.print?.url, 'ftp:///FILE-1.gcode.3mf');
  assert.equal(out[3]?.payload.print?.file, 'FILE-1.gcode.3mf');
});

test('structure and harmless values stay intact', () => {
  const out = parse(new Scrubber(secrets).scrubNdjson(raw));
  const modules = out[1]?.payload.info?.module as { sw_ver: string }[];
  assert.equal(modules[0]?.sw_ver, '01.03.00.00', 'firmware versions are not IP addresses');
  const print = out[2]?.payload.print as Record<string, unknown>;
  assert.deepEqual(print.net, {
    conf: 16,
    info: [
      { ip: 1, mask: 16777215 },
      { ip: 0, mask: 0 },
    ],
  });
  assert.equal(print.gcode_file, '/data/Metadata/plate_1.gcode');
  assert.equal(print.project_id, '0');
  assert.equal(print.task_id, 'ID-1');
  assert.equal(print.model_id, 'ID-2');
  assert.equal(print.wifi_signal, '-63dBm');
  assert.equal(print.ssid, 'WIFI-1');
  assert.equal(print.user_id, 'USER-1');
  assert.equal(print.mac, 'MAC-1');
  assert.equal(print.dev_access_code, 'SECRET-1');
  assert.equal((print.upload as { oss_url: string }).oss_url, 'https://URL-1');
  assert.equal(out[0]?.payload.pushing?.sequence_id, '20001');
});

test('without .env the serial is still caught as a serial-like token, consistently', () => {
  const out = parse(new Scrubber({}).scrubNdjson(raw));
  assert.equal(out[0]?.topic, 'device/SN-1/request');
  const modules = out[1]?.payload.info?.module as { sn: string }[];
  assert.equal(modules[0]?.sn, 'SN-1');
  assert.equal(modules[1]?.sn, 'SN-2');
});

test('an access code inside a longer number is left alone', () => {
  const s = new Scrubber({ accessCode: '1234' });
  assert.equal(s.scrubString('code 1234 and 991234567'), 'code ACCESS-CODE and 991234567');
});
