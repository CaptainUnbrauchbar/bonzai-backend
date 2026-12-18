// A fake BlueZ with a simulated SEM6000 behind the DbusLink interface of spikes/plug/bluez.ts: enough of the object
// tree, discovery, connect and GATT for the spike's flow, answering commands the way the plug's protocol documents
// describe (20-byte notifications, the first command after a connect sometimes ignored, no answer before sign-in).

import type { DbusLink, DbusSignal, ObjectTree } from '../../spikes/plug/bluez.ts';
import { CMD, decodeFrame, encodeFrame, fromHex } from '../../spikes/plug/protocol.ts';

export const ADAPTER_PATH = '/org/bluez/hci0';
// Placeholder addresses; the tests check that the spike never prints them.
export const PLUG_ADDRESS = 'AA:BB:CC:DD:EE:01';
export const OTHER_ADDRESS = 'AA:BB:CC:DD:EE:02';
export const PLUG_PATH = `${ADAPTER_PATH}/dev_${PLUG_ADDRESS.replace(/:/g, '_')}`;
const OTHER_PATH = `${ADAPTER_PATH}/dev_${OTHER_ADDRESS.replace(/:/g, '_')}`;
const SERVICE = `${PLUG_PATH}/service0023`;
export const INFO = `${SERVICE}/char0024`;
export const COMMAND = `${SERVICE}/char002a`;
export const NOTIFY = `${SERVICE}/char002d`;

export interface FakeOptions {
  pin: string;
  hardware?: 2 | 3;
  /** The plug sends advertisements (false: e.g. its app holds the connection). */
  advertising?: boolean;
  /** Ignore the first command after each connect, as the real plug often does. */
  ignoreFirstCommand?: boolean;
  /** Never answer anything (a plug busy with another client). */
  silent?: boolean;
  /** Connect fails this many times first. */
  connectFailures?: number;
  relayOn?: boolean;
  /** A second plug-like device in range. */
  secondPlug?: boolean;
  powered?: boolean;
}

export interface Call {
  path: string;
  iface: string;
  member: string;
  body: unknown[];
}

class FakeDbusError extends Error {
  readonly dbusName: string;
  constructor(dbusName: string, message: string) {
    super(`${dbusName}: ${message}`);
    this.dbusName = dbusName;
  }
}

const HOURLY = Array.from({ length: 24 }, (_, i) => (i % 5) + 10);
const DAILY = Array.from({ length: 30 }, (_, i) => 200 + i);
const MONTHLY = Array.from({ length: 12 }, (_, i) => 6000 + i);

export class FakeBluez implements DbusLink {
  readonly calls: Call[] = [];
  /** Command frames written to fff3, decoded (the sign-in carries the PIN: tests only look at the command). */
  readonly written: number[] = [];
  readonly options: FakeOptions;
  relayOn: boolean;
  connected = false;
  notifying = false;
  discovering = false;
  closed = false;
  #signedIn = false;
  #commandsSinceConnect = 0;
  #connectFailures: number;
  #listeners = new Set<(signal: DbusSignal) => void>();

  constructor(options: FakeOptions) {
    this.options = options;
    this.relayOn = options.relayOn ?? true;
    this.#connectFailures = options.connectFailures ?? 0;
  }

  onSignal(listener: (signal: DbusSignal) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close(): void {
    this.closed = true;
  }

  tree(): ObjectTree {
    const tree: ObjectTree = {
      '/org/bluez': { 'org.bluez.AgentManager1': {} },
      [ADAPTER_PATH]: {
        'org.bluez.Adapter1': {
          Address: '00:00:00:00:00:00',
          Powered: this.options.powered ?? true,
          Discoverable: false,
        },
      },
    };
    const heard = this.discovering;
    if (this.options.advertising !== false || this.connected) {
      tree[PLUG_PATH] = {
        'org.bluez.Device1': {
          Address: PLUG_ADDRESS,
          Alias: PLUG_ADDRESS.replace(/:/g, '-'),
          Name: 'Voltcraft',
          Adapter: ADAPTER_PATH,
          Connected: this.connected,
          ServicesResolved: this.connected,
          UUIDs: ['0000fff0-0000-1000-8000-00805f9b34fb'],
          ...(heard ? { RSSI: -52 } : {}),
        },
      };
    }
    tree[OTHER_PATH] = {
      'org.bluez.Device1': {
        Address: OTHER_ADDRESS,
        Alias: this.options.secondPlug ? 'Voltcraft' : OTHER_ADDRESS.replace(/:/g, '-'),
        ...(this.options.secondPlug ? { Name: 'Voltcraft' } : {}),
        Adapter: ADAPTER_PATH,
        Connected: false,
        UUIDs: [],
        ...(heard ? { RSSI: -80 } : {}),
      },
    };
    if (this.connected) {
      tree[SERVICE] = {
        'org.bluez.GattService1': {
          UUID: '0000fff0-0000-1000-8000-00805f9b34fb',
          Device: PLUG_PATH,
          Primary: true,
        },
      };
      const characteristic = (uuid: string, flags: string[]) => ({
        'org.bluez.GattCharacteristic1': { UUID: uuid, Service: SERVICE, Flags: flags, MTU: 23 },
      });
      tree[INFO] = characteristic('0000fff1-0000-1000-8000-00805f9b34fb', ['read', 'write']);
      tree[COMMAND] = characteristic('0000fff3-0000-1000-8000-00805f9b34fb', ['write-without-response']);
      tree[NOTIFY] = characteristic('0000fff4-0000-1000-8000-00805f9b34fb', ['notify']);
    }
    return tree;
  }

  async call(
    path: string,
    iface: string,
    member: string,
    _signature: string,
    body: unknown[],
  ): Promise<unknown[]> {
    this.calls.push({ path, iface, member, body });
    await Promise.resolve();
    switch (`${iface}.${member}`) {
      case 'org.freedesktop.DBus.ObjectManager.GetManagedObjects':
        return [this.tree()];
      case 'org.bluez.Adapter1.SetDiscoveryFilter':
        return [];
      case 'org.bluez.Adapter1.StartDiscovery':
        this.discovering = true;
        return [];
      case 'org.bluez.Adapter1.StopDiscovery':
        this.discovering = false;
        return [];
      case 'org.freedesktop.DBus.Properties.Get': {
        const [ifaceName, name] = body as [string, string];
        const value = this.tree()[path]?.[ifaceName]?.[name];
        if (value === undefined)
          throw new FakeDbusError('org.freedesktop.DBus.Error.InvalidArgs', 'No such property');
        return [value];
      }
      case 'org.bluez.Device1.Connect':
        if (path !== PLUG_PATH) throw new FakeDbusError('org.bluez.Error.Failed', 'Page Timeout');
        if (this.#connectFailures > 0) {
          this.#connectFailures--;
          throw new FakeDbusError('org.bluez.Error.Failed', `le-connection-abort-by-local ${PLUG_PATH}`);
        }
        this.connected = true;
        this.#signedIn = false;
        this.#commandsSinceConnect = 0;
        return [];
      case 'org.bluez.Device1.Disconnect':
        this.connected = false;
        this.notifying = false;
        return [];
      case 'org.bluez.GattCharacteristic1.StartNotify':
        this.notifying = true;
        return [];
      case 'org.bluez.GattCharacteristic1.StopNotify':
        this.notifying = false;
        return [];
      case 'org.bluez.GattCharacteristic1.ReadValue':
        return [
          fromHex(
            this.options.hardware === 3
              ? '56 4f 4c 43 46 54 04 00 03 00 00 01 10 03 00 1c'
              : '56 4f 4c 43 46 54 04 00 03 00 00 01 0f 02 00 19',
          ),
        ];
      case 'org.bluez.GattCharacteristic1.WriteValue':
        this.#write(body[0] as Uint8Array);
        return [];
      default:
        throw new FakeDbusError('org.freedesktop.DBus.Error.UnknownMethod', `${iface}.${member}`);
    }
  }

  #notify(bytes: Uint8Array): void {
    if (!this.notifying) return;
    // Hardware below 3 sends at most 20 bytes per notification.
    const size = this.options.hardware === 3 ? bytes.length : 20;
    for (let at = 0; at < bytes.length; at += size) {
      const chunk = bytes.slice(at, at + size);
      setTimeout(() => {
        for (const listener of this.#listeners) {
          listener({
            path: NOTIFY,
            iface: 'org.freedesktop.DBus.Properties',
            member: 'PropertiesChanged',
            body: ['org.bluez.GattCharacteristic1', { Value: chunk }, []],
          });
        }
      }, 5);
    }
  }

  #write(bytes: Uint8Array): void {
    const frame = decodeFrame(bytes);
    this.written.push(frame.command);
    this.#commandsSinceConnect++;
    if (this.options.silent) return;
    if (this.options.ignoreFirstCommand && this.#commandsSinceConnect === 1) return;
    const p = frame.payload;
    if (frame.command === CMD.auth) {
      const typed = [...p.subarray(3, 7)].join('');
      this.#signedIn = typed === this.options.pin;
      this.#notify(encodeFrame([CMD.auth, 0x00, this.#signedIn ? 0x00 : 0x01, 0x00, 0x00]));
      return;
    }
    if (!this.#signedIn) return; // the plug ignores commands before the sign-in
    if (frame.command === CMD.switch) {
      this.relayOn = p[2] === 1;
      this.#notify(encodeFrame([CMD.switch, 0x00, 0x00]));
    } else if (frame.command === CMD.measure) {
      if (this.options.hardware === 3) {
        this.#notify(fromHex('0f 0f 04 00 01 00 88 50 dc 00 d6 32 01 00 00 00 00 67 2a'));
      } else {
        const mw = this.relayOn ? 24344 : 0;
        const ma = this.relayOn ? 223 : 0;
        const measurement = [
          CMD.measure,
          0x00,
          this.relayOn ? 1 : 0,
          mw >> 16,
          (mw >> 8) & 0xff,
          mw & 0xff,
          231,
        ];
        measurement.push(ma >> 8, ma & 0xff, 50, 0, 0, 0, 0, 0, 0);
        this.#notify(encodeFrame(measurement).subarray(0, 19)); // no room for ff ff
      }
    } else if (frame.command === CMD.historyHourly) {
      this.#notify(encodeFrame([frame.command, 0x00, ...HOURLY.flatMap((v) => [v >> 8, v & 0xff])]));
    } else if (frame.command === CMD.historyDaily || frame.command === CMD.historyMonthly) {
      const values = frame.command === CMD.historyDaily ? DAILY : MONTHLY;
      this.#notify(
        encodeFrame([frame.command, 0x00, ...values.flatMap((v) => [v >> 16, (v >> 8) & 0xff, v & 0xff, 0])]),
      );
    }
  }

  members(): string[] {
    return this.calls.map((c) => c.member);
  }
}

export const HISTORY_SUMS = {
  hourly: HOURLY.reduce((a, b) => a + b, 0),
  daily: DAILY.reduce((a, b) => a + b, 0),
  monthly: MONTHLY.reduce((a, b) => a + b, 0),
};
