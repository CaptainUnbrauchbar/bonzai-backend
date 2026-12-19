// The SEM6000 wire protocol of the plug's spike (spikes/plug/protocol.ts) against the byte captures printed in
// Heckie75/voltcraft-sem-6000 API.md and trimm-b/sem6000 PROTOCOL.md (both MIT).

import { describe, expect, it } from 'vitest';
import {
  CMD,
  FrameAssembler,
  ProtocolError,
  buildAuth,
  buildHistory,
  buildMeasure,
  buildSwitch,
  checksum,
  decodeFrame,
  encodeFrame,
  fromHex,
  isValidPin,
  parseAuthReply,
  parseDeviceInfo,
  parseHistory,
  parseMeasurement,
  parseSwitchReply,
  toHex,
} from '../../spikes/plug/protocol.ts';

const frame = (hex: string) => decodeFrame(fromHex(hex));

describe('building commands', () => {
  it('matches the documented frames byte for byte', () => {
    expect(toHex(buildAuth('0000'))).toBe('0f 0c 17 00 00 00 00 00 00 00 00 00 00 18 ff ff');
    expect(toHex(buildSwitch(true))).toBe('0f 06 03 00 01 00 00 05 ff ff');
    expect(toHex(buildSwitch(false))).toBe('0f 06 03 00 00 00 00 04 ff ff');
    expect(toHex(buildMeasure())).toBe('0f 05 04 00 00 00 05 ff ff');
    expect(toHex(buildHistory(CMD.historyDaily))).toBe('0f 05 0b 00 00 00 0c ff ff');
  });

  it('puts one byte per PIN digit and adds one to the checksum', () => {
    expect(toHex(buildAuth('1234'))).toBe('0f 0c 17 00 00 01 02 03 04 00 00 00 00 22 ff ff');
    expect(checksum(Uint8Array.of(0x04, 0x00, 0x00, 0x00))).toBe(0x05);
    expect(checksum(Uint8Array.of(0xff, 0xff))).toBe(0xff); // (1 + 510) & 0xff
  });

  it('accepts only four-digit PINs and never echoes a wrong one', () => {
    expect(isValidPin('0000')).toBe(true);
    for (const bad of ['123', '12345', '12a4', ' 1234', '']) {
      expect(isValidPin(bad)).toBe(false);
      expect(() => buildAuth(bad)).toThrow(ProtocolError);
      try {
        buildAuth(bad);
      } catch (err) {
        if (bad !== '') expect((err as Error).message).not.toContain(bad);
      }
    }
  });

  it('refuses values that are not bytes', () => {
    expect(() => encodeFrame([0x100])).toThrow(ProtocolError);
    expect(() => encodeFrame([-1])).toThrow(ProtocolError);
  });
});

describe('reading answers', () => {
  it('reads the sign-in answer', () => {
    expect(parseAuthReply(frame('0f 06 17 00 00 00 00 18 ff ff'))).toBe('accepted');
    expect(parseAuthReply(frame('0f 06 17 00 01 00 00 19 ff ff'))).toBe('rejected');
  });

  it('reads the switch answer', () => {
    const answer = frame('0f 04 03 00 00 04 ff ff');
    expect(answer.checksumOk).toBe(true);
    expect(parseSwitchReply(answer)).toBe(true);
  });

  it('reads a measurement of hardware 2 (API.md, verbose example)', () => {
    const answer = frame('0f 11 04 00 01 00 bd a1 eb 00 e1 32 00 00 00 00 00 00 62');
    expect(answer.checksumOk).toBe(true);
    expect(parseMeasurement(answer)).toEqual({
      on: true,
      powerW: 48.545,
      voltageV: 235,
      currentA: 0.225,
      frequencyHz: 50,
      energyWh: 0,
    });
  });

  it('reads a measurement captured by sem6000 (PROTOCOL.md)', () => {
    const m = parseMeasurement(frame('0f 11 04 00 01 00 5f 18 e7 00 df 32 00 00 00 00 00 00 75'));
    expect(m).toMatchObject({ on: true, powerW: 24.344, voltageV: 231, currentA: 0.223, frequencyHz: 50 });
  });

  it('reads a measurement of hardware 3 despite its wrong length byte, counter from bytes 12 to 15', () => {
    const answer = frame('0f 0f 04 00 01 00 88 50 dc 00 d6 32 01 00 00 00 00 67 2a');
    expect(answer.bytes.length).toBe(19);
    expect(answer.checksumOk).toBe(true);
    expect(parseMeasurement(answer)).toEqual({
      on: true,
      powerW: 34.896,
      voltageV: 220,
      currentA: 0.214,
      frequencyHz: 50,
      energyWh: 103,
    });
  });

  it('marks a frame whose checksum does not match instead of dropping it', () => {
    const answer = frame('0f 11 04 00 00 00 00 00 eb 00 0c 32 00 00 00 00 00 00 00');
    expect(answer.checksumOk).toBe(false);
    expect(parseMeasurement(answer).on).toBe(false);
  });

  it('refuses an answer to another command', () => {
    expect(() => parseMeasurement(frame('0f 04 03 00 00 04 ff ff'))).toThrow(
      /expected an answer to command 0x04/,
    );
  });

  it('reads the device info (API.md and PROTOCOL.md)', () => {
    expect(parseDeviceInfo(fromHex('56 4f 4c 43 46 54 04 00 00 00 00 01 0d 02 00 1e'))).toEqual({
      vendor: 'VOLCFT',
      firmware: '1.13',
      hardware: '2.0',
      hardwareMajor: 2,
    });
    expect(parseDeviceInfo(fromHex('56 4f 4c 43 46 54 04 00 03 00 00 01 0f 02 00 19')).firmware).toBe('1.15');
    expect(() => parseDeviceInfo(fromHex('56 4f 4c'))).toThrow(ProtocolError);
  });
});

describe('collecting notifications into frames', () => {
  // The 24-hour history of API.md: 55 bytes in three notifications.
  const hourly = [
    '0f 33 0a 00 00 0e 00 0e 00 0e 00 0e 00 0c 00 09 00 08 00 0b',
    '00 0e 00 0e 00 11 00 0f 00 10 00 0f 00 0d 00 0e 00 0e 00 0e',
    '00 0e 00 0e 00 0e 00 0e 00 0d 00 00 42 ff ff',
  ];

  it('joins a history answer from three notifications and reads its 24 values', () => {
    const assembler = new FrameAssembler();
    expect(assembler.push(fromHex(hourly[0] ?? ''))).toEqual([]);
    expect(assembler.push(fromHex(hourly[1] ?? ''))).toEqual([]);
    const frames = assembler.push(fromHex(hourly[2] ?? ''));
    expect(frames).toHaveLength(1);
    const answer = frames[0];
    if (answer === undefined) throw new Error('no frame');
    expect(answer.checksumOk).toBe(true);
    const values = parseHistory(answer);
    expect(values).toHaveLength(24);
    expect(values.slice(0, 8)).toEqual([14, 14, 14, 14, 12, 9, 8, 11]);
    expect(values.at(-1)).toBe(0);
    expect(values.reduce((a, b) => a + b, 0)).toBe(311);
    expect(assembler.pending).toBe(0);
  });

  it('reads 30 days as 3-byte values with a pad byte', () => {
    const days = Array.from({ length: 30 }, (_, i) => i * 10);
    const payload = [CMD.historyDaily, 0x00, ...days.flatMap((v) => [0, v >> 8, v & 0xff, 0])];
    const answer = decodeFrame(encodeFrame(payload));
    expect(answer.payload.length).toBe(0x7a);
    expect(parseHistory(answer)).toEqual(days);
  });

  it('cuts a measurement without ff ff end, then the next frame, and skips a late end', () => {
    const assembler = new FrameAssembler();
    const frames = assembler.push(
      fromHex('0f 11 04 00 01 00 5f 18 e7 00 df 32 00 00 00 00 00 00 75 ff ff 0f 04 03 00 00 04'),
    );
    expect(frames.map((f) => f.command)).toEqual([CMD.measure, CMD.switch]);
    expect(assembler.push(fromHex('ff ff'))).toEqual([]);
    expect(assembler.pending).toBe(0);
  });

  it('drops bytes before a start byte and a length that cannot be right', () => {
    const assembler = new FrameAssembler();
    const frames = assembler.push(fromHex('00 12 0f 01 0f 06 17 00 00 00 00 18'));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.command).toBe(CMD.auth);
  });

  it('keeps a piece until the rest arrives', () => {
    const assembler = new FrameAssembler();
    expect(assembler.push(fromHex('0f'))).toEqual([]);
    expect(assembler.push(fromHex('06 17'))).toEqual([]);
    expect(assembler.pending).toBe(3);
    expect(assembler.push(fromHex('00 00 00 00 18 ff ff'))).toHaveLength(1);
    assembler.push(fromHex('0f 06'));
    assembler.reset();
    expect(assembler.pending).toBe(0);
  });
});
