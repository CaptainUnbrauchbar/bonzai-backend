// BlueZ over D-Bus for the plug's spike (spikes/plug/bluez.ts): turning dbus-native's values into plain ones,
// reading BlueZ's object tree, and the line to the plug against the fake BlueZ.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NoAnswerError,
  PinRejectedError,
  PlugLine,
  connect,
  devicePath,
  findAdapter,
  findPlugGatt,
  getObjects,
  isPlugCandidate,
  listDevices,
  parseSignature,
  signIn,
  toPlain,
} from '../../spikes/plug/bluez.ts';
import { CMD, buildMeasure, parseMeasurement } from '../../spikes/plug/protocol.ts';
import { ADAPTER_PATH, COMMAND, FakeBluez, INFO, NOTIFY, PLUG_ADDRESS, PLUG_PATH } from './fake-bluez.ts';

/** Runs fake timers until the promise settles. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 2000 && !done; i++) await vi.advanceTimersByTimeAsync(50);
  return promise;
}

describe('D-Bus values', () => {
  it('parses signatures into the node shape dbus-native uses', () => {
    expect(parseSignature('a{sv}')).toEqual([
      {
        type: 'a',
        child: [
          {
            type: '{',
            child: [
              { type: 's', child: [] },
              { type: 'v', child: [] },
            ],
          },
        ],
      },
    ]);
    expect(parseSignature('oa{sa{sv}}')).toHaveLength(2);
    expect(parseSignature('')).toEqual([]);
    expect(() => parseSignature('a')).toThrow(/incomplete/);
    expect(() => parseSignature('a{sv')).toThrow(/unclosed/);
    expect(() => parseSignature('z')).toThrow(/unknown type/);
  });

  it('turns a GetManagedObjects answer as dbus-native decodes it into nested objects', () => {
    const s = (type: string) => [{ type, child: [] }];
    const as = [{ type: 'a', child: [{ type: 's', child: [] }] }];
    const ay = [{ type: 'a', child: [{ type: 'y', child: [] }] }];
    const raw = [
      [
        [
          '/org/bluez/hci0/dev_X/service0023/char002d',
          [
            [
              'org.bluez.GattCharacteristic1',
              [
                ['UUID', [s('s'), ['0000fff4-0000-1000-8000-00805f9b34fb']]],
                ['Flags', [as, [['notify']]]],
                ['Value', [ay, [Buffer.from([0x0f, 0x04])]]],
                ['Notifying', [s('b'), [1]]],
                ['MTU', [s('q'), [23]]],
              ],
            ],
          ],
        ],
      ],
    ];
    expect(toPlain('a{oa{sa{sv}}}', raw)).toEqual([
      {
        '/org/bluez/hci0/dev_X/service0023/char002d': {
          'org.bluez.GattCharacteristic1': {
            UUID: '0000fff4-0000-1000-8000-00805f9b34fb',
            Flags: ['notify'],
            Value: Uint8Array.of(0x0f, 0x04),
            Notifying: true,
            MTU: 23,
          },
        },
      },
    ]);
  });

  it('turns a PropertiesChanged body into plain values, structs into arrays', () => {
    const ay = [{ type: 'a', child: [{ type: 'y', child: [] }] }];
    const plain = toPlain('sa{sv}as', ['org.bluez.GattCharacteristic1', [['Value', [ay, [[1, 2, 3]]]]], []]);
    expect(plain).toEqual(['org.bluez.GattCharacteristic1', { Value: Uint8Array.of(1, 2, 3) }, []]);
    expect(toPlain('(si)', [['a', 1]])).toEqual([['a', 1]]);
  });
});

describe("BlueZ's object tree", () => {
  const fake = new FakeBluez({ pin: '0000' });

  it('finds the controller by name, or the only one', () => {
    const tree = fake.tree();
    expect(findAdapter(tree, 'hci0')).toEqual({
      path: ADAPTER_PATH,
      name: 'hci0',
      powered: true,
      discoverable: false,
    });
    expect(findAdapter(tree, 'hci1')?.name).toBe('hci0'); // the only one
    expect(findAdapter({}, 'hci0')).toBeUndefined();
  });

  it('lists devices with the name they sent, never the alias that is the address', () => {
    fake.discovering = true;
    const devices = listDevices(fake.tree(), ADAPTER_PATH);
    fake.discovering = false;
    expect(devices).toHaveLength(2);
    const other = devices.find((d) => d.path !== PLUG_PATH);
    expect(other?.name).toBeUndefined();
    expect(other?.rssi).toBe(-80);
    expect(devices.filter(isPlugCandidate).map((d) => d.path)).toEqual([PLUG_PATH]);
    expect(
      isPlugCandidate({ path: '', address: '', name: 'Renamed', rssi: -1, uuids: [], connected: false }),
    ).toBe(false);
    expect(
      isPlugCandidate({
        path: '',
        address: '',
        name: 'Renamed',
        rssi: -1,
        uuids: ['0000fff0-0000-1000-8000-00805f9b34fb'],
        connected: false,
      }),
    ).toBe(true);
  });

  it("builds BlueZ's device path from an address", () => {
    expect(devicePath(ADAPTER_PATH, PLUG_ADDRESS.toLowerCase())).toBe(PLUG_PATH);
  });

  it("finds the plug's characteristics by UUID and the write type from the flags", () => {
    const connected = new FakeBluez({ pin: '0000' });
    connected.connected = true;
    expect(findPlugGatt(connected.tree(), PLUG_PATH)).toEqual({
      info: INFO,
      command: COMMAND,
      notify: NOTIFY,
      writeType: 'command',
      commandFlags: ['write-without-response'],
      mtu: 23,
    });
    expect(findPlugGatt(fake.tree(), PLUG_PATH)).toBeUndefined();
  });
});

describe('the line to the plug', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function open(fake: FakeBluez): Promise<PlugLine> {
    const result = await settle(connect(fake, PLUG_PATH));
    const line = new PlugLine(fake, result.gatt);
    await line.open();
    return line;
  }

  it('connects after failed tries and waits for the services', async () => {
    const fake = new FakeBluez({ pin: '0000', connectFailures: 2 });
    const result = await settle(connect(fake, PLUG_PATH));
    expect(result.attempts).toBe(3);
    expect(result.gatt.notify).toBe(NOTIFY);
  });

  it("gives up after three failed connects with BlueZ's error", async () => {
    const fake = new FakeBluez({ pin: '0000', connectFailures: 5 });
    await expect(settle(connect(fake, PLUG_PATH))).rejects.toThrow(/le-connection-abort-by-local/);
  });

  it('signs in on the second try when the plug ignores the first command', async () => {
    const fake = new FakeBluez({ pin: '4711', ignoreFirstCommand: true });
    const line = await open(fake);
    expect(await settle(signIn(line, '4711'))).toBe(2);
    expect(fake.written).toEqual([CMD.auth, CMD.auth]);
  });

  it('stops at once when the PIN is rejected', async () => {
    const fake = new FakeBluez({ pin: '4711' });
    const line = await open(fake);
    await expect(settle(signIn(line, '1234'))).rejects.toThrow(PinRejectedError);
    expect(fake.written).toEqual([CMD.auth]);
  });

  it('reports no answer after three tries', async () => {
    const fake = new FakeBluez({ pin: '4711', silent: true });
    const line = await open(fake);
    await expect(settle(signIn(line, '4711'))).rejects.toThrow(NoAnswerError);
    expect(fake.written).toHaveLength(3);
  });

  it('joins a measurement from 20-byte notifications', async () => {
    const fake = new FakeBluez({ pin: '4711' });
    const line = await open(fake);
    await settle(signIn(line, '4711'));
    const frame = await settle(line.request(buildMeasure(), CMD.measure, 3000));
    expect(parseMeasurement(frame)).toMatchObject({ on: true, powerW: 24.344, voltageV: 231 });
    await line.close();
    expect(fake.notifying).toBe(false);
  });

  it('reads the tree through the link', async () => {
    const fake = new FakeBluez({ pin: '0000' });
    expect(Object.keys(await getObjects(fake))).toContain(ADAPTER_PATH);
  });
});
