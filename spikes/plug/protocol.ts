// Wire protocol of the Voltcraft SEM6000 smart plug (Bluetooth LE, energy meter): building commands and reading the
// plug's answers. Pure functions without I/O, so everything but the radio is tested on the development machine
// (test/plug/protocol.test.ts).
//
// Written for this project from two protocol descriptions, no code taken from either:
// - Heckie75/voltcraft-sem-6000, API.md (MIT): characteristics, frame layout, the commands and their answers.
// - trimm-b/sem6000, PROTOCOL.md (MIT): re-checked on hardware; answers come in 20-byte pieces, the ff ff end is
//   optional, the plug often ignores the first command after a connect, the clock decides the history.
// The byte examples in the tests are the captures printed in those documents.

/** GATT service of the plug and its characteristics (BlueZ reports UUIDs in this long, lower-case form). */
export const SERVICE_UUID = '0000fff0-0000-1000-8000-00805f9b34fb';
/** Read: vendor, firmware and hardware version (a plain value, not a frame). */
export const INFO_UUID = '0000fff1-0000-1000-8000-00805f9b34fb';
/** Write: commands go here. */
export const COMMAND_UUID = '0000fff3-0000-1000-8000-00805f9b34fb';
/** Notify: the plug's answers arrive here. */
export const NOTIFY_UUID = '0000fff4-0000-1000-8000-00805f9b34fb';

/** Command bytes used by the spike (the first payload byte; the second is always 0x00). */
export const CMD = {
  switch: 0x03,
  measure: 0x04,
  historyHourly: 0x0a,
  historyDaily: 0x0b,
  historyMonthly: 0x0c,
  auth: 0x17,
} as const;

export type HistoryKind = typeof CMD.historyHourly | typeof CMD.historyDaily | typeof CMD.historyMonthly;

const START = 0x0f;
const END = 0xff;

export class ProtocolError extends Error {
  override name = 'ProtocolError';
}

/** The plug's checksum: the sum of the payload bytes plus one, as one byte. */
export function checksum(payload: Uint8Array): number {
  let sum = 1;
  for (const byte of payload) sum += byte;
  return sum & 0xff;
}

/** Wraps a payload (command byte first) into a frame: 0f, length, payload, checksum, ff ff. */
export function encodeFrame(payload: readonly number[]): Uint8Array {
  for (const byte of payload) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) throw new ProtocolError(`not a byte: ${byte}`);
  }
  const body = Uint8Array.from(payload);
  const frame = new Uint8Array(body.length + 5);
  frame[0] = START;
  frame[1] = body.length + 1; // the length counts the payload and the checksum
  frame.set(body, 2);
  frame[body.length + 2] = checksum(body);
  frame[body.length + 3] = END;
  frame[body.length + 4] = END;
  return frame;
}

/** A PIN is exactly four digits. */
export function isValidPin(pin: string): boolean {
  return /^\d{4}$/.test(pin);
}

/** Sign-in with the PIN; must be the first command after every connect. The frame carries the PIN: never print it. */
export function buildAuth(pin: string): Uint8Array {
  if (!isValidPin(pin)) throw new ProtocolError('the PIN must be exactly four digits');
  const digits = [...pin].map((d) => Number(d));
  return encodeFrame([CMD.auth, 0x00, 0x00, ...digits, 0x00, 0x00, 0x00, 0x00]);
}

/** Switches the relay: on powers the socket, off cuts it. */
export function buildSwitch(on: boolean): Uint8Array {
  return encodeFrame([CMD.switch, 0x00, on ? 0x01 : 0x00, 0x00, 0x00]);
}

/** Asks for one measurement: relay state, power, voltage, current, frequency, lifetime counter. */
export function buildMeasure(): Uint8Array {
  return encodeFrame([CMD.measure, 0x00, 0x00, 0x00]);
}

/** Asks for the stored energy history: 24 hours, 30 days or 12 months. */
export function buildHistory(kind: HistoryKind): Uint8Array {
  return encodeFrame([kind, 0x00, 0x00, 0x00]);
}

/** One answer of the plug. `payload` starts with the command byte and ends before the checksum. */
export interface Frame {
  command: number;
  payload: Uint8Array;
  /** False when the checksum byte does not match; the values may still be shown, marked as doubtful. */
  checksumOk: boolean;
  /** The frame as it came, without the optional ff ff end. */
  bytes: Uint8Array;
}

/**
 * Number of bytes a frame takes from its start byte through its checksum, from its first three bytes.
 * Hardware 3 and later declare 0x0f for a measurement that carries 0x11 bytes (API.md, "Capture measurement";
 * PROTOCOL.md, "Errata"), so that one case is corrected.
 */
export function frameLength(head: Uint8Array): number | undefined {
  if (head.length < 3) return undefined;
  const declared = head[1] ?? 0;
  if (head[2] === CMD.measure && declared === 0x0f) return 2 + 0x11;
  return 2 + declared;
}

/** Reads one complete frame (the optional ff ff end may follow it). */
export function decodeFrame(bytes: Uint8Array): Frame {
  if (bytes[0] !== START)
    throw new ProtocolError(`a frame starts with 0f, got ${toHex(bytes.subarray(0, 1))}`);
  const total = frameLength(bytes);
  if (total === undefined || total < 4) throw new ProtocolError(`frame too short: ${toHex(bytes)}`);
  if (bytes.length < total)
    throw new ProtocolError(`frame cut short: wants ${total} bytes, got ${bytes.length}`);
  const payload = bytes.slice(2, total - 1);
  return {
    command: payload[0] ?? -1,
    payload,
    checksumOk: checksum(payload) === bytes[total - 1],
    bytes: bytes.slice(0, total),
  };
}

/**
 * Collects notification pieces into frames. The plug splits answers into notifications of 20 bytes (hardware below
 * 3), and the ff ff end is left out when it would not fit, so frames are cut by their length byte.
 */
export class FrameAssembler {
  #buffer = new Uint8Array(0);

  /** Adds one notification; returns the frames it completed. */
  push(chunk: Uint8Array): Frame[] {
    const merged = new Uint8Array(this.#buffer.length + chunk.length);
    merged.set(this.#buffer);
    merged.set(chunk, this.#buffer.length);
    let buffer = merged;
    const frames: Frame[] = [];
    for (;;) {
      // Skip an ff ff end that came late, and anything else before the next start byte.
      const start = buffer.indexOf(START);
      if (start < 0) {
        buffer = new Uint8Array(0);
        break;
      }
      buffer = buffer.subarray(start);
      const total = frameLength(buffer);
      if (total === undefined || buffer.length < total) break;
      if (total < 4) {
        buffer = buffer.subarray(1); // a length byte that cannot be right: look for the next start
        continue;
      }
      frames.push(decodeFrame(buffer.subarray(0, total)));
      buffer = buffer.subarray(total);
    }
    this.#buffer = buffer.slice();
    return frames;
  }

  /** Bytes waiting for the rest of their frame. */
  get pending(): number {
    return this.#buffer.length;
  }

  reset(): void {
    this.#buffer = new Uint8Array(0);
  }
}

function expectCommand(frame: Frame, command: number, minLength: number): void {
  if (frame.command !== command) {
    throw new ProtocolError(
      `expected an answer to command ${hexByte(command)}, got ${hexByte(frame.command)}`,
    );
  }
  if (frame.payload.length < minLength) {
    throw new ProtocolError(`answer to ${hexByte(command)} too short: ${toHex(frame.payload)}`);
  }
}

/** The answer to the sign-in: byte 2 is 0 when the PIN was accepted, 1 when it was not. */
export function parseAuthReply(frame: Frame): 'accepted' | 'rejected' {
  expectCommand(frame, CMD.auth, 3);
  return frame.payload[2] === 0 ? 'accepted' : 'rejected';
}

/** The answer to a switch command: true when the plug reports success (byte 2 is 0). */
export function parseSwitchReply(frame: Frame): boolean {
  expectCommand(frame, CMD.switch, 3);
  return frame.payload[2] === 0;
}

export interface Measurement {
  on: boolean;
  powerW: number;
  voltageV: number;
  currentA: number;
  frequencyHz: number;
  /**
   * The plug's lifetime counter in Wh (payload bytes 12–15, as API.md marks it). Always 0 on hardware below 3
   * (API.md, PROTOCOL.md). sem6000's code reads bytes 10–13 instead, which on the hardware-3 capture of API.md would
   * give 16 777 216 Wh; bytes 12–15 give 103 Wh there. Undefined when the answer is shorter.
   */
  energyWh: number | undefined;
}

function uint(bytes: Uint8Array, start: number, length: number): number {
  let value = 0;
  for (let i = start; i < start + length; i++) value = value * 256 + (bytes[i] ?? 0);
  return value;
}

/** Reads a measurement: payload 04 00, relay, power (3 bytes, mW), volts, current (2 bytes, mA), Hz, …, counter. */
export function parseMeasurement(frame: Frame): Measurement {
  expectCommand(frame, CMD.measure, 10);
  const p = frame.payload;
  return {
    on: p[2] === 1,
    powerW: uint(p, 3, 3) / 1000,
    voltageV: p[6] ?? 0,
    currentA: uint(p, 7, 2) / 1000,
    frequencyHz: p[9] ?? 0,
    energyWh: p.length >= 16 ? uint(p, 12, 4) : undefined,
  };
}

/** Reads a history answer into Wh values, oldest first; the last one is the current hour, day or month. */
export function parseHistory(frame: Frame): number[] {
  const kind = frame.command;
  const layout =
    kind === CMD.historyHourly
      ? { count: 24, width: 2, value: 2 }
      : kind === CMD.historyDaily
        ? { count: 30, width: 4, value: 3 }
        : kind === CMD.historyMonthly
          ? { count: 12, width: 4, value: 3 }
          : undefined;
  if (layout === undefined) throw new ProtocolError(`not a history answer: ${hexByte(kind)}`);
  const body = frame.payload.subarray(2);
  const values: number[] = [];
  for (let i = 0; i < layout.count; i++) {
    const at = i * layout.width;
    if (at + layout.value > body.length) break;
    values.push(uint(body, at, layout.value));
  }
  return values;
}

export interface DeviceInfo {
  vendor: string;
  firmware: string;
  hardware: string;
  hardwareMajor: number;
}

/** Reads the info characteristic (fff1): six ASCII letters, …, firmware at bytes 11–12, hardware at 13–14. */
export function parseDeviceInfo(raw: Uint8Array): DeviceInfo {
  if (raw.length < 15) throw new ProtocolError(`device info too short: ${toHex(raw)}`);
  const vendor = String.fromCharCode(...raw.subarray(0, 6)).replace(/[^\x20-\x7e]/g, '?');
  const hardwareMajor = raw[13] ?? 0;
  return {
    vendor,
    firmware: `${raw[11]}.${raw[12]}`,
    hardware: `${hardwareMajor}.${raw[14]}`,
    hardwareMajor,
  };
}

export function hexByte(value: number): string {
  return `0x${(value & 0xff).toString(16).padStart(2, '0')}`;
}

/** Bytes as "0f 11 04 …". */
export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');
}

/** "0f 11 04" or "0f1104" to bytes (for tests and recorded captures). */
export function fromHex(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, '');
  if (!/^([0-9a-fA-F]{2})*$/.test(clean)) throw new ProtocolError(`not hex: ${text}`);
  return Uint8Array.from(clean.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}
