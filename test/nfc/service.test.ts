// The NFC service against the mock reader: reader status, tags placed and removed, and the write request with
// everything that can happen to it.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cardOf,
  emulatedMifareClassic,
  emulatedNtag,
  type EmulatedTag,
} from '../../src/adapters/nfc/emulated-tag.ts';
import type { NfcHardware, NfcHardwareEvent, NfcHardwareStart } from '../../src/adapters/nfc/hardware.ts';
import { createMockNfcHardware, MOCK_READERS } from '../../src/adapters/nfc/mock.ts';
import { AppError } from '../../src/lib/errors.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { fromHex, openSpoolTagBytes } from '../../src/services/nfc/ndef.ts';
import { createNfcService, type NfcService } from '../../src/services/nfc/service.ts';
import { API_MESSAGES } from '../../src/shared/i18n/api/index.ts';
import type { NfcEvent, NfcState, OpenSpoolRecord } from '../../src/shared/nfc.ts';

const RECORD: OpenSpoolRecord = {
  type: 'PLA',
  color_hex: '#ffaa00',
  brand: 'Generic',
  min_temp: 190,
  max_temp: 220,
};
const UID = '04A1B2C3D4E5F6';

const services: NfcService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const service of services.splice(0)) await service.close();
});

function setup(options: { connected?: boolean } = {}) {
  const { hardware, controls } = createMockNfcHardware(options);
  const nfc = createNfcService({ hardware, readerMatch: 'PICC', log: silentLogger });
  services.push(nfc);
  const events: { event: NfcEvent | null; state: NfcState }[] = [];
  nfc.subscribe((event, state) => events.push({ event, state }));
  nfc.start();
  const kinds = () => events.map((e) => e.event?.kind ?? null);
  return { nfc, mock: controls, events, kinds };
}

const ntag = (options: Parameters<typeof emulatedNtag>[0] = {}) =>
  emulatedNtag({ uid: fromHex(UID), ...options });
const writes = (tag: EmulatedTag) => tag.commands.filter((c) => c.kind === 'write');

/** The reason of a rejected write: status, code and `details[0].path`. */
async function reasonOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    return { status: err.status, code: err.code, path: err.details?.[0]?.path ?? null };
  }
  throw new Error('the write did not fail');
}

describe('the reader', () => {
  it('is connected when the contactless slot is there, never the SAM slot, and shown without a serial', () => {
    const { nfc, kinds } = setup();

    expect(nfc.state().reader).toMatchObject({ status: 'connected', name: MOCK_READERS.contactless });
    expect(nfc.state().mock).toBe(true);
    // PC/SC available (absent, no named event), then the reader.
    expect(kinds()).toEqual([null, 'reader_connected']);
  });

  it('follows unplugging and replugging, and the tag on it comes back with it', async () => {
    const { nfc, mock, kinds } = setup();
    mock.placeTag(ntag());
    await nfc.idle();

    mock.disconnectReader();
    expect(nfc.state()).toMatchObject({ reader: { status: 'absent', name: null }, tag: null });
    mock.connectReader();
    await nfc.idle();

    expect(nfc.state()).toMatchObject({ reader: { status: 'connected' }, tag: { uid: UID } });
    expect(kinds()).toEqual([
      null,
      'reader_connected',
      'tag_placed',
      'tag_removed',
      'reader_disconnected',
      'reader_connected',
      'tag_placed',
    ]);
  });

  it('starts without a reader and reports none', () => {
    const { nfc } = setup({ connected: false });

    expect(nfc.state().reader.status).toBe('absent');
  });

  it('uses no reader while two match, and is unavailable while PC/SC is', () => {
    let start: NfcHardwareStart | undefined;
    const hardware: NfcHardware = {
      kind: 'pcsc',
      start: (s) => void (start = s),
      stop: async () => {},
    };
    const nfc = createNfcService({ hardware, readerMatch: 'PICC', log: silentLogger });
    services.push(nfc);
    nfc.start();
    const emit = (event: NfcHardwareEvent) => start?.onEvent(event);

    expect(nfc.state().reader.status).toBe('unavailable');
    emit({ type: 'available' });
    expect(nfc.state().reader.status).toBe('absent');
    emit({ type: 'reader_attached', reader: 'A PICC 00 00' });
    emit({ type: 'reader_attached', reader: 'B PICC 00 00' });
    expect(nfc.state().reader.status).toBe('ambiguous');
    emit({ type: 'reader_detached', reader: 'A PICC 00 00' });
    expect(nfc.state().reader).toMatchObject({ status: 'connected', name: 'B PICC 00 00' });
    emit({ type: 'unavailable', reason: 'pcsc_unreachable', retrying: true });
    expect(nfc.state().reader.status).toBe('unavailable');
    expect(start?.watch('X SAM 00')).toBe(false);
  });
});

describe('tags', () => {
  it('announce a placed tag once it is read, and its removal', async () => {
    const { nfc, mock, events } = setup();
    mock.placeTag(ntag({ content: openSpoolTagBytes(RECORD) }));
    await nfc.idle();
    mock.removeTag();

    const placed = events.find((e) => e.event?.kind === 'tag_placed');
    expect(placed?.event).toMatchObject({
      kind: 'tag_placed',
      tag: { uid: UID, kind: 'openspool', openspool: { type: 'PLA', color_hex: 'FFAA00' } },
    });
    expect(placed?.state.tag?.uid).toBe(UID);
    expect(events.at(-1)?.event).toMatchObject({ kind: 'tag_removed', uid: UID });
    expect(nfc.state().tag).toBeNull();
  });

  it('report a foreign chip by its UID and nothing more', async () => {
    const { nfc, mock } = setup();
    const classic = emulatedMifareClassic({ uid: fromHex('A1B2C3D4') });
    mock.placeTag(classic);
    await nfc.idle();

    expect(nfc.state().tag).toMatchObject({ uid: 'A1B2C3D4', kind: 'foreign', chip: 'mifare_classic_1k' });
    expect(classic.commands).toEqual([{ kind: 'uid' }]);
  });

  it('announce nothing for a tag taken off before it was read', async () => {
    const { nfc, mock, kinds } = setup();
    mock.placeTag(ntag());
    mock.removeTag();
    await nfc.idle();

    expect(kinds()).toEqual([null, 'reader_connected']);
  });
});

describe('a write request', () => {
  it('writes onto the tag on the reader and reads it back', async () => {
    const { nfc, mock, kinds } = setup();
    const tag = ntag();
    mock.placeTag(tag);
    await nfc.idle();

    const result = await nfc.write({ openspool: RECORD });

    expect(result).toMatchObject({
      uid: UID,
      openspool: { type: 'PLA', color_hex: 'FFAA00', min_temp: 190 },
    });
    expect(nfc.state()).toMatchObject({
      tag: { kind: 'openspool', openspool: { brand: 'Generic' } },
      write: { id: 1, status: 'succeeded', uid: UID, failure: null, openspool: { color_hex: 'FFAA00' } },
    });
    expect(kinds()).toEqual([
      null,
      'reader_connected',
      'tag_placed',
      'write_started',
      null,
      'write_finished',
    ]);
    expect(writes(tag).length).toBeGreaterThan(30);
  });

  it('waits for the next tag when none is on the reader', async () => {
    const { nfc, mock } = setup();
    const writing = nfc.write({ openspool: RECORD, expected_uid: UID.toLowerCase() });
    expect(nfc.state().write).toMatchObject({ status: 'waiting', expected_uid: UID });

    mock.placeTag(ntag());

    await expect(writing).resolves.toMatchObject({ uid: UID });
  });

  it('waits through unplugging and replugging the reader', async () => {
    const { nfc, mock } = setup();
    const writing = nfc.write({ openspool: RECORD });
    mock.disconnectReader();
    mock.connectReader();
    mock.placeTag(ntag());

    await expect(writing).resolves.toMatchObject({ uid: UID });
  });

  it('times out without a tag', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });
    const { nfc } = setup();
    const writing = nfc.write({ openspool: RECORD, timeout_seconds: 5 });
    expect(nfc.state().write?.expires_at).toBe('2026-12-18T12:00:05Z');
    const reason = reasonOf(writing);

    await vi.advanceTimersByTimeAsync(5000);

    expect(await reason).toEqual({ status: 504, code: 'timeout', path: 'nfc.timed_out' });
    expect(nfc.state().write).toMatchObject({ status: 'timed_out', finished_at: '2026-12-18T12:00:05Z' });
  });

  it('can be cancelled while it waits, and only one runs at a time', async () => {
    const { nfc } = setup();
    const writing = nfc.write({ openspool: RECORD });
    const reason = reasonOf(writing);

    expect(await reasonOf(nfc.write({ openspool: RECORD }))).toEqual({
      status: 409,
      code: 'conflict',
      path: null,
    });
    expect(nfc.cancelWrite()).toEqual({ cancelled: true });
    expect(await reason).toEqual({ status: 409, code: 'conflict', path: 'nfc.cancelled' });
    expect(nfc.cancelWrite()).toEqual({ cancelled: false });
    expect(nfc.state().write?.status).toBe('cancelled');
  });

  it('cannot be cancelled while the tag is being written', async () => {
    const { nfc, mock } = setup();
    let refused: unknown;
    mock.placeTag(
      ntag({
        beforeCommand: (command) => {
          if (command.kind === 'write' && refused === undefined) {
            try {
              nfc.cancelWrite();
              refused = null;
            } catch (err) {
              refused = err;
            }
          }
        },
      }),
    );
    await nfc.idle();

    await expect(nfc.write({ openspool: RECORD })).resolves.toMatchObject({ uid: UID });
    expect(refused).toBeInstanceOf(AppError);
    expect((refused as AppError).text(API_MESSAGES.en)).toContain('cannot be cancelled');
  });

  it('is refused without a reader', async () => {
    const { nfc } = setup({ connected: false });

    expect(await reasonOf(nfc.write({ openspool: RECORD }))).toEqual({
      status: 503,
      code: 'unavailable',
      path: null,
    });
  });

  it.each([
    ['a locked tag', { locked: true }, 'nfc.locked', 409],
    ['a read-only tag', { readOnly: true }, 'nfc.read_only', 409],
    ['an unformatted tag', { unformatted: true }, 'nfc.not_formatted', 409],
  ] as const)('refuses %s without writing', async (_name, options, path, status) => {
    const { nfc, mock } = setup();
    const tag = ntag(options);
    mock.placeTag(tag);
    await nfc.idle();

    expect(await reasonOf(nfc.write({ openspool: RECORD }))).toMatchObject({ status, path });
    expect(writes(tag)).toEqual([]);
    expect(nfc.state().write).toMatchObject({ status: 'failed', failure: path.slice(4), uid: UID });
  });

  it('waits on when the tag placed cannot be read, and writes it once placed again', async () => {
    const { nfc, mock } = setup();
    const writing = nfc.write({ openspool: RECORD, expected_uid: UID });
    const failing = ntag({
      beforeCommand: () => {
        throw new Error('Card is unpowered');
      },
    });
    mock.placeTag(failing);
    await nfc.idle();
    expect(nfc.state()).toMatchObject({
      tag: { kind: 'unreadable', uid: null },
      write: { status: 'waiting', failure: null },
    });

    mock.removeTag();
    mock.placeTag(ntag());
    await expect(writing).resolves.toMatchObject({ uid: UID });
    expect(writes(failing)).toEqual([]);
  });

  it('refuses a foreign chip placed while it waits, without touching it', async () => {
    const { nfc, mock } = setup();
    const writing = reasonOf(nfc.write({ openspool: RECORD }));
    const classic = emulatedMifareClassic();
    mock.placeTag(classic);

    expect(await writing).toEqual({ status: 409, code: 'conflict', path: 'nfc.foreign' });
    expect(classic.commands).toEqual([{ kind: 'uid' }]);
  });

  it('refuses another tag than the one asked for', async () => {
    const { nfc, mock } = setup();
    const tag = ntag();
    mock.placeTag(tag);
    await nfc.idle();

    expect(await reasonOf(nfc.write({ openspool: RECORD, expected_uid: '04000000000000' }))).toMatchObject({
      status: 409,
      path: 'nfc.uid_mismatch',
    });
    expect(writes(tag)).toEqual([]);
  });

  it('refuses a record too big for the tag', async () => {
    const { nfc, mock } = setup();
    mock.placeTag(ntag({ model: 'ntag213' }));
    await nfc.idle();

    expect(
      await reasonOf(
        nfc.write({ openspool: { ...RECORD, brand: 'A rather long brand name for a sticker' } }),
      ),
    ).toMatchObject({ status: 409, path: 'nfc.too_small' });
  });

  it('fails when the tag does not read back what was written', async () => {
    const { nfc, mock } = setup();
    mock.placeTag(ntag({ ignoreWrites: true }));
    await nfc.idle();

    expect(await reasonOf(nfc.write({ openspool: RECORD }))).toEqual({
      status: 503,
      code: 'unavailable',
      path: 'nfc.verify_failed',
    });
  });

  it('fails when the tag is taken off while it is written', async () => {
    const { nfc, mock } = setup();
    mock.placeTag(
      ntag({
        beforeCommand: (command) => {
          if (command.kind === 'write' && command.page === 10) mock.removeTag();
        },
      }),
    );
    await nfc.idle();

    expect(await reasonOf(nfc.write({ openspool: RECORD }))).toMatchObject({
      status: 503,
      path: 'nfc.tag_removed',
    });
    expect(nfc.state().tag).toBeNull();
  });

  it('ends when the bridge stops', async () => {
    const { nfc } = setup();
    const writing = reasonOf(nfc.write({ openspool: RECORD }));

    await nfc.close();

    expect(await writing).toMatchObject({ status: 503, path: 'nfc.stopping' });
  });
});

describe('a tag a person placed, and one that lay on the reader already', () => {
  /** The service on the mock reader with a clock of the test's; `found` collects `already_on_reader`. */
  function clocked(options: { tag?: EmulatedTag } = {}) {
    let now = Date.parse('2026-12-18T12:00:00Z');
    const { hardware, controls } = createMockNfcHardware();
    if (options.tag) controls.placeTag(options.tag);
    const nfc = createNfcService({
      hardware,
      readerMatch: 'PICC',
      log: silentLogger,
      now: () => new Date(now),
    });
    services.push(nfc);
    const found: boolean[] = [];
    nfc.subscribe((event) => {
      if (event?.kind === 'tag_placed') found.push(event.already_on_reader);
    });
    nfc.start();
    return {
      nfc,
      mock: controls,
      found,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it('marks the tag found at a start and at every reconnect of the reader, not one placed later', async () => {
    const { nfc, mock, found, advance } = clocked({ tag: ntag() });
    await nfc.idle();
    expect(found).toEqual([true]);
    expect(nfc.state().tag?.uid).toBe(UID);

    // An hour later the reader loses its USB connection twice; the tag never moved.
    advance(3_600_000);
    for (let i = 0; i < 2; i++) {
      mock.disconnectReader();
      mock.connectReader();
      await nfc.idle();
    }
    expect(found).toEqual([true, true, true]);

    // Taken off and placed again by a person.
    advance(60_000);
    mock.removeTag();
    mock.placeTag(ntag());
    await nfc.idle();
    expect(found).toEqual([true, true, true, false]);
  });

  it('takes a tag reported within 5 s of its reader coming up as one that lay there', async () => {
    const { nfc, mock, found, advance } = clocked();

    advance(4_999);
    mock.placeTag(ntag());
    await nfc.idle();
    mock.removeTag();
    advance(1);
    mock.placeTag(ntag());
    await nfc.idle();

    expect(found).toEqual([true, false]);
  });

  it('marks a tag that was on a reader before that reader became the one in use', async () => {
    let start: NfcHardwareStart | undefined;
    let now = Date.parse('2026-12-18T12:00:00Z');
    const hardware: NfcHardware = {
      kind: 'pcsc',
      start: (s) => void (start = s),
      stop: async () => {},
    };
    const nfc = createNfcService({
      hardware,
      readerMatch: 'PICC',
      log: silentLogger,
      now: () => new Date(now),
    });
    services.push(nfc);
    const found: boolean[] = [];
    nfc.subscribe((event) => {
      if (event?.kind === 'tag_placed') found.push(event.already_on_reader);
    });
    nfc.start();
    const emit = (event: NfcHardwareEvent) => start?.onEvent(event);

    // Two readers match, so none is in use; a tag is placed on one of them long after both came up.
    emit({ type: 'available' });
    emit({ type: 'reader_attached', reader: 'A PICC 00 00' });
    emit({ type: 'reader_attached', reader: 'B PICC 00 00' });
    now += 600_000;
    emit({ type: 'card_inserted', reader: 'B PICC 00 00', card: cardOf(ntag()) });
    await nfc.idle();
    expect(found).toEqual([]);

    // The other reader is unplugged: B is in use now, with the tag that has been lying on it.
    now += 600_000;
    emit({ type: 'reader_detached', reader: 'A PICC 00 00' });
    await nfc.idle();
    expect(found).toEqual([true]);

    // PC/SC restarts and the reader comes back with the tag.
    emit({ type: 'unavailable', reason: 'pcsc_unreachable', retrying: true });
    emit({ type: 'available' });
    emit({ type: 'reader_attached', reader: 'B PICC 00 00' });
    now += 400;
    emit({ type: 'card_inserted', reader: 'B PICC 00 00', card: cardOf(ntag()) });
    await nfc.idle();
    expect(found).toEqual([true, true]);
  });
});
