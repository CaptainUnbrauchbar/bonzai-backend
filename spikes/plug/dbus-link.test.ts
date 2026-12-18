// The values the plug's spike sends and receives, through the real marshalling of @homebridge/dbus-native: a
// BlueZ-shaped message is encoded and decoded the way the system bus connection does it, then turned into plain
// values by toPlain. Proves the conventions of bluez.ts and dbus-link.ts without a bus (run with npm test here).

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { toPlain, variant } from './bluez.ts';

const require = createRequire(import.meta.url);

interface RawMessage {
  type: number;
  serial: number;
  path?: string;
  interface?: string;
  member?: string;
  destination?: string;
  signature?: string;
  body?: unknown[];
}

const message = require('@homebridge/dbus-native/lib/message.js') as {
  marshall(msg: RawMessage): Buffer;
  unmarshalMessages(stream: PassThrough, onMessage: (msg: RawMessage) => void, opts: object): void;
};

/** Encodes a message and decodes it again, as the bus connection's socket would deliver it. */
function roundTrip(msg: RawMessage): Promise<RawMessage> {
  const stream = new PassThrough();
  return new Promise((resolve) => {
    message.unmarshalMessages(stream, resolve, {});
    stream.write(message.marshall(msg));
  });
}

test('a notification arrives as a plain Uint8Array in PropertiesChanged', async () => {
  const chunk = Buffer.from('0f1104000100bda1eb00e132000000000000', 'hex');
  const received = await roundTrip({
    type: 4,
    serial: 7,
    path: '/org/bluez/hci0/dev_00_00_00_00_00_00/service0023/char002d',
    interface: 'org.freedesktop.DBus.Properties',
    member: 'PropertiesChanged',
    signature: 'sa{sv}as',
    body: ['org.bluez.GattCharacteristic1', [['Value', variant('ay', chunk)]], []],
  });
  const plain = toPlain(received.signature ?? '', received.body ?? []);
  assert.deepEqual(plain, ['org.bluez.GattCharacteristic1', { Value: new Uint8Array(chunk) }, []]);
  assert.ok((plain[1] as { Value: unknown }).Value instanceof Uint8Array);
});

test('a GetManagedObjects answer becomes nested objects with numbers, booleans, strings and lists', async () => {
  const device = '/org/bluez/hci0/dev_00_00_00_00_00_00';
  const received = await roundTrip({
    type: 2,
    serial: 8,
    signature: 'a{oa{sa{sv}}}',
    body: [
      [
        [
          device,
          [
            [
              'org.bluez.Device1',
              [
                ['Name', variant('s', 'Voltcraft')],
                ['RSSI', variant('n', -52)],
                ['Connected', variant('b', false)],
                ['UUIDs', variant('as', ['0000fff0-0000-1000-8000-00805f9b34fb'])],
                ['Adapter', variant('o', '/org/bluez/hci0')],
              ],
            ],
          ],
        ],
      ],
    ],
  });
  assert.deepEqual(toPlain(received.signature ?? '', received.body ?? []), [
    {
      [device]: {
        'org.bluez.Device1': {
          Name: 'Voltcraft',
          RSSI: -52,
          Connected: false,
          UUIDs: ['0000fff0-0000-1000-8000-00805f9b34fb'],
          Adapter: '/org/bluez/hci0',
        },
      },
    },
  ]);
});

test('the arguments of WriteValue and SetDiscoveryFilter marshal as BlueZ expects', async () => {
  const frame = Uint8Array.of(0x0f, 0x05, 0x04, 0x00, 0x00, 0x00, 0x05, 0xff, 0xff);
  const write = await roundTrip({
    type: 1,
    serial: 9,
    destination: 'org.bluez',
    path: '/org/bluez/hci0/dev_00_00_00_00_00_00/service0023/char002a',
    interface: 'org.bluez.GattCharacteristic1',
    member: 'WriteValue',
    signature: 'aya{sv}',
    body: [frame, [['type', variant('s', 'command')]]],
  });
  assert.deepEqual(toPlain(write.signature ?? '', write.body ?? []), [frame, { type: 'command' }]);

  const filter = await roundTrip({
    type: 1,
    serial: 10,
    destination: 'org.bluez',
    path: '/org/bluez/hci0',
    interface: 'org.bluez.Adapter1',
    member: 'SetDiscoveryFilter',
    signature: 'a{sv}',
    body: [[['Transport', variant('s', 'le')]]],
  });
  assert.deepEqual(toPlain(filter.signature ?? '', filter.body ?? []), [{ Transport: 'le' }]);
});
