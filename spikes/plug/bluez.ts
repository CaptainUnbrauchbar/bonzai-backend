// BlueZ over D-Bus for the plug's spike: find the controller, scan, connect, find the plug's characteristics and
// talk to it. Everything here goes through the small DbusLink interface, so it runs against a fake BlueZ in the
// tests (test/plug/bluez.test.ts); dbus-link.ts is the one file that talks to the real system bus.
//
// BlueZ's D-Bus API (doc/org.bluez.Adapter.rst, org.bluez.Device.rst, org.bluez.GattCharacteristic.rst of BlueZ
// 5.82): devices and GATT objects appear under /org/bluez/hci0 in the ObjectManager tree; a notification arrives as
// PropertiesChanged of the characteristic's Value.

import {
  COMMAND_UUID,
  FrameAssembler,
  INFO_UUID,
  NOTIFY_UUID,
  SERVICE_UUID,
  type Frame,
  buildAuth,
  parseAuthReply,
} from './protocol.ts';

export const BLUEZ = 'org.bluez';
export const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
export const PROPERTIES = 'org.freedesktop.DBus.Properties';
export const ADAPTER = 'org.bluez.Adapter1';
export const DEVICE = 'org.bluez.Device1';
export const GATT_SERVICE = 'org.bluez.GattService1';
export const GATT_CHARACTERISTIC = 'org.bluez.GattCharacteristic1';

// D-Bus values --------------------------------------------------------------------------------------------------

/**
 * A D-Bus signal from BlueZ, its body already turned into plain values (see toPlain).
 */
export interface DbusSignal {
  path: string;
  iface: string;
  member: string;
  body: unknown[];
}

/**
 * The few things the spike needs from a D-Bus connection to BlueZ. Arguments use the conventions of
 * @homebridge/dbus-native: a variant is [signature, value], a dict is an array of [key, value] pairs, bytes are a
 * Uint8Array. Results and signal bodies come back as plain values.
 */
export interface DbusLink {
  call(path: string, iface: string, member: string, signature: string, body: unknown[]): Promise<unknown[]>;
  /** Calls the listener for every signal from BlueZ; returns the function that stops it. */
  onSignal(listener: (signal: DbusSignal) => void): () => void;
  close(): void;
}

/** One node of a parsed D-Bus signature, in the shape @homebridge/dbus-native uses for variants. */
export interface SignatureNode {
  type: string;
  child: SignatureNode[];
}

/** Parses a D-Bus type signature ("a{sv}", "oa{sa{sv}}", …) into a list of nodes. */
export function parseSignature(signature: string): SignatureNode[] {
  let index = 0;
  const one = (): SignatureNode => {
    const type = signature[index++];
    if (type === undefined) throw new Error(`incomplete D-Bus signature "${signature}"`);
    if (type === 'a') return { type, child: [one()] };
    if (type === '(' || type === '{') {
      const close = type === '(' ? ')' : '}';
      const child: SignatureNode[] = [];
      while (signature[index] !== close) {
        if (index >= signature.length) throw new Error(`unclosed ${type} in D-Bus signature "${signature}"`);
        child.push(one());
      }
      index++;
      return { type, child };
    }
    if (!'ybnqiuxtdsogvh'.includes(type))
      throw new Error(`unknown type "${type}" in D-Bus signature "${signature}"`);
    return { type, child: [] };
  };
  const nodes: SignatureNode[] = [];
  while (index < signature.length) nodes.push(one());
  return nodes;
}

function plainNode(node: SignatureNode, value: unknown): unknown {
  switch (node.type) {
    case 'a': {
      const element = node.child[0];
      if (element === undefined) return value;
      if (element.type === 'y') {
        if (value instanceof Uint8Array) return new Uint8Array(value);
        return Uint8Array.from(Array.isArray(value) ? (value as number[]) : []);
      }
      const items = Array.isArray(value) ? value : [];
      if (element.type === '{') {
        const [keyNode, valueNode] = element.child;
        const result: Record<string, unknown> = {};
        for (const entry of items) {
          if (!Array.isArray(entry) || keyNode === undefined || valueNode === undefined) continue;
          result[String(plainNode(keyNode, entry[0]))] = plainNode(valueNode, entry[1]);
        }
        return result;
      }
      return items.map((item) => plainNode(element, item));
    }
    case '(':
    case '{': {
      const items = Array.isArray(value) ? value : [];
      return node.child.map((child, i) => plainNode(child, items[i]));
    }
    case 'v': {
      // dbus-native: [signature nodes, [value]]
      if (!Array.isArray(value) || value.length !== 2) return value;
      const [tree, inner] = value as [unknown, unknown];
      const innerNode = Array.isArray(tree) ? (tree[0] as SignatureNode | undefined) : undefined;
      const innerValue = Array.isArray(inner) ? inner[0] : inner;
      return innerNode === undefined ? innerValue : plainNode(innerNode, innerValue);
    }
    case 'b':
      return Boolean(value);
    default:
      return value;
  }
}

/**
 * Turns a message body as @homebridge/dbus-native decodes it into plain values: dicts become objects, variants
 * their value, byte arrays a Uint8Array.
 */
export function toPlain(signature: string, body: unknown[]): unknown[] {
  return parseSignature(signature).map((node, i) => plainNode(node, body[i]));
}

/** Variant for a call argument: [signature, value] in dbus-native's convention. */
export function variant(signature: string, value: unknown): [string, unknown] {
  return [signature, value];
}

// The object tree ------------------------------------------------------------------------------------------------

export type Properties = Record<string, unknown>;
export type ObjectTree = Record<string, Record<string, Properties>>;

export async function getObjects(link: DbusLink): Promise<ObjectTree> {
  const [tree] = await link.call('/', OBJECT_MANAGER, 'GetManagedObjects', '', []);
  return (tree ?? {}) as ObjectTree;
}

export async function getProperty(
  link: DbusLink,
  path: string,
  iface: string,
  name: string,
): Promise<unknown> {
  const [value] = await link.call(path, PROPERTIES, 'Get', 'ss', [iface, name]);
  return value;
}

export interface AdapterInfo {
  path: string;
  name: string;
  powered: boolean;
  discoverable: boolean;
}

/** The controller to use: the one named `preferred` (hci0), or the only one there is. */
export function findAdapter(tree: ObjectTree, preferred: string): AdapterInfo | undefined {
  const adapters = Object.entries(tree).filter(([, ifaces]) => ifaces[ADAPTER] !== undefined);
  const chosen =
    adapters.find(([path]) => path === `/org/bluez/${preferred}`) ??
    (adapters.length === 1 ? adapters[0] : undefined);
  if (chosen === undefined) return undefined;
  const [path, ifaces] = chosen;
  const props = ifaces[ADAPTER] ?? {};
  return {
    path,
    name: path.split('/').pop() ?? path,
    powered: props.Powered === true,
    discoverable: props.Discoverable === true,
  };
}

export interface DeviceSeen {
  path: string;
  address: string;
  name: string | undefined;
  rssi: number | undefined;
  uuids: string[];
  connected: boolean;
}

/** Bluetooth devices known to the controller; `rssi` is only set for those heard during the running scan. */
export function listDevices(tree: ObjectTree, adapterPath: string): DeviceSeen[] {
  const devices: DeviceSeen[] = [];
  for (const [path, ifaces] of Object.entries(tree)) {
    const props = ifaces[DEVICE];
    if (props === undefined || props.Adapter !== adapterPath) continue;
    devices.push({
      path,
      address: typeof props.Address === 'string' ? props.Address : '',
      // Only the name the device sent; BlueZ's Alias falls back to the address, which must not be printed.
      name: typeof props.Name === 'string' ? props.Name : undefined,
      rssi: typeof props.RSSI === 'number' ? props.RSSI : undefined,
      uuids: Array.isArray(props.UUIDs) ? props.UUIDs.map((u) => String(u).toLowerCase()) : [],
      connected: props.Connected === true,
    });
  }
  return devices;
}

/** A SEM6000 calls itself "Voltcraft" unless renamed, and offers the fff0 service. */
export function isPlugCandidate(device: DeviceSeen): boolean {
  return /^voltcraft/i.test(device.name ?? '') || device.uuids.includes(SERVICE_UUID);
}

/** BlueZ's object path of a device: /org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF. */
export function devicePath(adapterPath: string, address: string): string {
  return `${adapterPath}/dev_${address.toUpperCase().replace(/:/g, '_')}`;
}

export interface PlugGatt {
  info: string;
  command: string;
  notify: string;
  /** "command" (write without response) or "request" (write with response), from the characteristic's flags. */
  writeType: 'command' | 'request';
  commandFlags: string[];
  mtu: number | undefined;
}

/** Finds the plug's service and its three characteristics below the device's path, by UUID (handles vary). */
export function findPlugGatt(tree: ObjectTree, device: string): PlugGatt | undefined {
  const service = Object.entries(tree).find(
    ([path, ifaces]) =>
      path.startsWith(`${device}/`) &&
      String(ifaces[GATT_SERVICE]?.UUID ?? '').toLowerCase() === SERVICE_UUID &&
      ifaces[GATT_SERVICE]?.Device === device,
  );
  if (service === undefined) return undefined;
  const characteristic = (uuid: string): [string, Properties] | undefined => {
    for (const [path, ifaces] of Object.entries(tree)) {
      const props = ifaces[GATT_CHARACTERISTIC];
      if (props?.Service === service[0] && String(props.UUID ?? '').toLowerCase() === uuid)
        return [path, props];
    }
    return undefined;
  };
  const info = characteristic(INFO_UUID);
  const command = characteristic(COMMAND_UUID);
  const notify = characteristic(NOTIFY_UUID);
  if (info === undefined || command === undefined || notify === undefined) return undefined;
  const flags = Array.isArray(command[1].Flags) ? command[1].Flags.map(String) : [];
  const mtu = command[1].MTU ?? notify[1].MTU;
  return {
    info: info[0],
    command: command[0],
    notify: notify[0],
    writeType: flags.includes('write-without-response') ? 'command' : 'request',
    commandFlags: flags,
    mtu: typeof mtu === 'number' ? mtu : undefined,
  };
}

// Waiting --------------------------------------------------------------------------------------------------------

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Asks `check` every `intervalMs` until it returns a value or `timeoutMs` passed; undefined on timeout. */
export async function poll<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
  intervalMs: number,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) return undefined;
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
}

// Scan and connect -----------------------------------------------------------------------------------------------

export interface ScanOptions {
  seconds: number;
  /** Stop as soon as this device path has been heard. */
  stopAt?: string;
  onTick?: (secondsLeft: number) => void;
}

/**
 * Scans for Bluetooth LE devices and returns what the controller knows at the end, before the scan stops (BlueZ
 * drops the signal strength of devices when discovery ends).
 */
export async function scan(link: DbusLink, adapterPath: string, options: ScanOptions): Promise<DeviceSeen[]> {
  await link.call(adapterPath, ADAPTER, 'SetDiscoveryFilter', 'a{sv}', [[['Transport', variant('s', 'le')]]]);
  await link.call(adapterPath, ADAPTER, 'StartDiscovery', '', []);
  try {
    let devices: DeviceSeen[] = [];
    for (let left = options.seconds; left > 0; left--) {
      options.onTick?.(left);
      await sleep(1000);
      devices = listDevices(await getObjects(link), adapterPath);
      const target = options.stopAt;
      if (target !== undefined && devices.some((d) => d.path === target && d.rssi !== undefined)) break;
    }
    return devices;
  } finally {
    await link.call(adapterPath, ADAPTER, 'StopDiscovery', '', []).catch(() => undefined);
  }
}

export interface ConnectResult {
  attempts: number;
  connectMs: number;
  resolveMs: number;
  gatt: PlugGatt;
}

/** Connects (up to `attempts` tries) and waits until BlueZ has read the device's services. */
export async function connect(link: DbusLink, device: string, attempts = 3): Promise<ConnectResult> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const started = Date.now();
    try {
      await link.call(device, DEVICE, 'Connect', '', []);
    } catch (err) {
      lastError = err;
      await sleep(1000 * attempt);
      continue;
    }
    const connectMs = Date.now() - started;
    try {
      const resolved = await poll(
        async () =>
          (await getProperty(link, device, DEVICE, 'ServicesResolved')) === true ? true : undefined,
        20_000,
        250,
      );
      if (resolved === undefined)
        throw new Error('connected, but BlueZ did not finish reading the services in 20 s');
      const gatt = findPlugGatt(await getObjects(link), device);
      if (gatt === undefined) {
        throw new Error('the device has no SEM6000 service (fff0 with fff1, fff3, fff4): is it the plug?');
      }
      return { attempts: attempt, connectMs, resolveMs: Date.now() - started - connectMs, gatt };
    } catch (err) {
      // Never leave the plug connected: while it is, neither its app nor a second run can reach it.
      await disconnect(link, device).catch(() => undefined);
      throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function disconnect(link: DbusLink, device: string): Promise<void> {
  await link.call(device, DEVICE, 'Disconnect', '', []);
}

// Talking to the plug ---------------------------------------------------------------------------------------------

/** No answer from the plug within the time. */
export class NoAnswerError extends Error {
  override name = 'NoAnswerError';
}

/** The plug said the PIN is wrong. */
export class PinRejectedError extends Error {
  override name = 'PinRejectedError';
}

interface Waiter {
  command: number;
  resolve: (frame: Frame) => void;
}

/**
 * An open line to the plug: notifications on fff4 switched on, answers collected into frames, one request at a time.
 */
export class PlugLine {
  readonly link: DbusLink;
  readonly gatt: PlugGatt;
  /** Frames that came while nobody waited for them, or for another command (for the findings). */
  readonly unexpected: Frame[] = [];
  #assembler = new FrameAssembler();
  #waiter: Waiter | undefined;
  #stop: () => void = () => undefined;

  constructor(link: DbusLink, gatt: PlugGatt) {
    this.link = link;
    this.gatt = gatt;
  }

  async open(): Promise<void> {
    this.#stop = this.link.onSignal((signal) => {
      if (
        signal.path !== this.gatt.notify ||
        signal.iface !== PROPERTIES ||
        signal.member !== 'PropertiesChanged'
      ) {
        return;
      }
      const [iface, changed] = signal.body as [string, Properties | undefined];
      const value = changed?.Value;
      if (iface !== GATT_CHARACTERISTIC || !(value instanceof Uint8Array)) return;
      for (const frame of this.#assembler.push(value)) this.#deliver(frame);
    });
    await this.link.call(this.gatt.notify, GATT_CHARACTERISTIC, 'StartNotify', '', []);
  }

  #deliver(frame: Frame): void {
    const waiter = this.#waiter;
    if (waiter !== undefined && waiter.command === frame.command) {
      this.#waiter = undefined;
      waiter.resolve(frame);
    } else {
      this.unexpected.push(frame);
    }
  }

  async readInfo(): Promise<Uint8Array> {
    const [value] = await this.link.call(this.gatt.info, GATT_CHARACTERISTIC, 'ReadValue', 'a{sv}', [[]]);
    return value instanceof Uint8Array ? value : new Uint8Array(0);
  }

  /** Writes one command and waits for the answer with the given command byte. */
  async request(frame: Uint8Array, expect: number, timeoutMs: number): Promise<Frame> {
    if (this.#waiter !== undefined) throw new Error('one request at a time');
    this.#assembler.reset();
    const answer = new Promise<Frame>((resolve) => {
      this.#waiter = { command: expect, resolve };
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.#waiter = undefined;
        reject(new NoAnswerError(`no answer from the plug within ${timeoutMs / 1000} s`));
      }, timeoutMs);
    });
    try {
      await this.link.call(this.gatt.command, GATT_CHARACTERISTIC, 'WriteValue', 'aya{sv}', [
        frame,
        [['type', variant('s', this.gatt.writeType)]],
      ]);
      return await Promise.race([answer, timeout]);
    } finally {
      clearTimeout(timer);
      this.#waiter = undefined;
    }
  }

  async close(): Promise<void> {
    this.#stop();
    await this.link.call(this.gatt.notify, GATT_CHARACTERISTIC, 'StopNotify', '', []).catch(() => undefined);
  }
}

/**
 * Signs in with the PIN. The plug often ignores the first command after a connect (PROTOCOL.md), so a missing
 * answer is tried again; a rejected PIN is not. Returns the attempt that worked.
 */
export async function signIn(line: PlugLine, pin: string, attempts = 3, timeoutMs = 3000): Promise<number> {
  const frame = buildAuth(pin);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let answer: Frame;
    try {
      answer = await line.request(frame, 0x17, timeoutMs);
    } catch (err) {
      if (!(err instanceof NoAnswerError)) throw err;
      await sleep(300 * attempt);
      continue;
    }
    if (parseAuthReply(answer) === 'accepted') return attempt;
    throw new PinRejectedError('the plug rejected the PIN');
  }
  throw new NoAnswerError(`no answer to the sign-in after ${attempts} tries`);
}
