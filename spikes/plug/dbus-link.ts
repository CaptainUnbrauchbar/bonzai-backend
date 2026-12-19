// The system bus through @homebridge/dbus-native (MIT, pure JavaScript, no native build): the only file of the
// spike that touches D-Bus itself. Everything else uses the DbusLink interface of bluez.ts.

import dbus, { type MessageBus } from '@homebridge/dbus-native';
import { BLUEZ, type DbusLink, type DbusSignal, toPlain } from './bluez.ts';

/** A message as dbus-native hands it to 'message' listeners. */
interface RawMessage {
  type: number;
  path?: string;
  interface?: string;
  member?: string;
  sender?: string;
  signature?: string;
  body?: unknown[];
}

const SIGNAL = 4; // D-Bus message type "signal"
const CALL_TIMEOUT_MS = 30_000; // BlueZ answers Connect after its own LE connection timeout

/** A D-Bus error from BlueZ or the bus, e.g. "org.bluez.Error.Failed: le-connection-abort-by-local". */
export class DbusError extends Error {
  override name = 'DbusError';
  readonly dbusName: string;
  constructor(dbusName: string, message: string) {
    super(message === '' ? dbusName : `${dbusName}: ${message}`);
    this.dbusName = dbusName;
  }
}

function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === 'object' && err !== null && 'name' in err) {
    const { name, message } = err as { name?: unknown; message?: unknown };
    return new DbusError(String(name), typeof message === 'string' ? message : '');
  }
  return new Error(String(err));
}

/** Connects to the system bus and subscribes to BlueZ's signals. */
export function openSystemBus(): Promise<DbusLink> {
  return openBus(dbus.systemBus());
}

/** Wraps a dbus-native bus (the system bus, or a test bus) as a DbusLink once its match rule is in place. */
export async function openBus(bus: MessageBus): Promise<DbusLink> {
  const connection = bus.connection;
  const listeners = new Set<(signal: DbusSignal) => void>();
  let broken: Error | undefined;
  /** Calls without an answer yet: how to fail them when the connection breaks. */
  const pending = new Set<(err: Error) => void>();

  connection.on('error', (err: unknown) => {
    broken = toError(err);
    for (const fail of [...pending]) fail(broken);
  });
  connection.on('message', (msg: RawMessage) => {
    if (msg.type !== SIGNAL || msg.path === undefined) return;
    const signal: DbusSignal = {
      path: msg.path,
      iface: msg.interface ?? '',
      member: msg.member ?? '',
      body: toPlain(msg.signature ?? '', msg.body ?? []),
    };
    for (const listener of listeners) listener(signal);
  });

  const invoke = (message: Record<string, unknown>): Promise<unknown[]> =>
    new Promise((resolve, reject) => {
      if (broken !== undefined) {
        reject(broken);
        return;
      }
      const fail = (err: Error): void => {
        clearTimeout(timer);
        pending.delete(fail);
        reject(err);
      };
      const timer = setTimeout(
        () =>
          fail(
            new Error(`no answer on D-Bus to ${String(message.member)} within ${CALL_TIMEOUT_MS / 1000} s`),
          ),
        CALL_TIMEOUT_MS,
      );
      pending.add(fail);
      // dbus-native calls back with the reply's signature in `this`; toPlain needs it to tell dicts from lists.
      bus.invoke(message, function (this: { signature?: string }, err: unknown, ...values: unknown[]) {
        if (err !== null && err !== undefined) {
          fail(toError(err));
          return;
        }
        clearTimeout(timer);
        pending.delete(fail);
        resolve(toPlain(this.signature ?? '', values));
      });
    });

  // Signals reach a client only with a match rule; this one takes every signal BlueZ sends.
  await invoke({
    destination: 'org.freedesktop.DBus',
    path: '/org/freedesktop/DBus',
    interface: 'org.freedesktop.DBus',
    member: 'AddMatch',
    signature: 's',
    body: [`type='signal',sender='${BLUEZ}'`],
  });

  return {
    call(path, iface, member, signature, body) {
      return invoke({
        destination: BLUEZ,
        path,
        interface: iface,
        member,
        ...(signature === '' ? {} : { signature, body }),
      });
    },
    onSignal(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      listeners.clear();
      connection.stream.end();
    },
  };
}
