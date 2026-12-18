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

/** How a `tag_placed` says the tag came onto the reader. */
type Placing = 'placed' | 'already' | 'back' | 'both';

/**
 * The service on the mock reader with two clocks of the test's: the wall clock for the times it reports, and the
 * monotonic one its rules count on. `placings` collects what every `tag_placed` said.
 */
function clocked(options: { tag?: EmulatedTag } = {}) {
  let wall = Date.parse('2026-12-18T12:00:00Z');
  let mono = 5_000_000;
  const { hardware, controls } = createMockNfcHardware();
  if (options.tag) controls.placeTag(options.tag);
  const nfc = createNfcService({
    hardware,
    readerMatch: 'PICC',
    log: silentLogger,
    now: () => new Date(wall),
    monotonicMs: () => mono,
  });
  services.push(nfc);
  const placings: Placing[] = [];
  const kindsPlaced: string[] = [];
  nfc.subscribe((event) => {
    if (event?.kind !== 'tag_placed') return;
    kindsPlaced.push(event.tag.kind);
    placings.push(
      event.already_on_reader && event.back_on_reader
        ? 'both'
        : event.already_on_reader
          ? 'already'
          : event.back_on_reader
            ? 'back'
            : 'placed',
    );
  });
  nfc.start();
  return {
    nfc,
    mock: controls,
    placings,
    kindsPlaced,
    /** Time passes, on both clocks. */
    advance: (ms: number) => {
      wall += ms;
      mono += ms;
    },
    /** The wall clock is set, as NTP does after a power cut; no time passes. */
    setWall: (ms: number) => {
      wall += ms;
    },
    /** The tag that lies on the reader is lifted and one is put there after `ms`. */
    async liftAndPlace(ms: number, tag: EmulatedTag) {
      controls.removeTag();
      wall += ms;
      mono += ms;
      controls.placeTag(tag);
      await nfc.idle();
    },
  };
}

const OTHER_UID = '04112233445566';
/** A tag that lies on the reader and answers no command, as after a refused connect. */
const silentTag = () => {
  const tag = ntag();
  tag.remove();
  return tag;
};

describe('a tag a person placed, and one that lay on the reader already', () => {
  it('marks the tag found at a start and at every reconnect of the reader, not one placed later', async () => {
    const { nfc, mock, placings, advance, liftAndPlace } = clocked({ tag: ntag() });
    await nfc.idle();
    expect(placings).toEqual(['already']);
    expect(nfc.state().tag?.uid).toBe(UID);

    // An hour later the reader loses its USB connection twice; the tag never moved.
    advance(3_600_000);
    for (let i = 0; i < 2; i++) {
      mock.disconnectReader();
      mock.connectReader();
      await nfc.idle();
    }
    expect(placings).toEqual(['already', 'already', 'already']);

    // Taken off and placed again by a person.
    advance(60_000);
    await liftAndPlace(15_000, ntag());
    expect(placings).toEqual(['already', 'already', 'already', 'placed']);
  });

  it('takes a tag reported within 5 s of its reader coming up as one that lay there', async () => {
    const { nfc, mock, placings, advance, liftAndPlace } = clocked();

    advance(4_999);
    mock.placeTag(ntag());
    await nfc.idle();
    // Another tag, so that only the time since the reader came up decides.
    await liftAndPlace(1, emulatedNtag({ uid: fromHex(OTHER_UID) }));

    expect(placings).toEqual(['already', 'placed']);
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
      monotonicMs: () => now,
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

describe('a tag the reader loses for a moment', () => {
  it('is no placement when a tag that lay there is found again 200 ms after it left', async () => {
    const { nfc, placings, advance, liftAndPlace } = clocked({ tag: ntag() });
    await nfc.idle();

    // Ten minutes later the reader reports the card off and on again; nobody touched it.
    advance(600_000);
    await liftAndPlace(200, ntag());

    expect(placings).toEqual(['already', 'back']);
    expect(nfc.state().tag?.uid).toBe(UID);
  });

  it('is no placement when the reader reports the card it holds once more, without a removal', async () => {
    // The mock sends the removal first, as the PC/SC adapter does for a `card` without a `card.off`.
    const viaMock = clocked({ tag: ntag() });
    await viaMock.nfc.idle();
    viaMock.advance(600_000);
    viaMock.mock.placeTag(ntag());
    await viaMock.nfc.idle();
    expect(viaMock.placings).toEqual(['already', 'back']);

    // An adapter that sends no removal: the card before left at that very moment.
    let start: NfcHardwareStart | undefined;
    let mono = 0;
    const nfc = createNfcService({
      hardware: { kind: 'pcsc', start: (s) => void (start = s), stop: async () => {} },
      readerMatch: 'PICC',
      log: silentLogger,
      monotonicMs: () => mono,
    });
    services.push(nfc);
    const flags: [boolean, boolean][] = [];
    nfc.subscribe((event) => {
      if (event?.kind === 'tag_placed') flags.push([event.already_on_reader, event.back_on_reader]);
    });
    nfc.start();
    const emit = (event: NfcHardwareEvent) => start?.onEvent(event);
    emit({ type: 'available' });
    emit({ type: 'reader_attached', reader: 'A PICC 00 00' });
    mono += 60_000;
    emit({ type: 'card_inserted', reader: 'A PICC 00 00', card: cardOf(ntag()) });
    await nfc.idle();
    mono += 600_000;
    emit({ type: 'card_inserted', reader: 'A PICC 00 00', card: cardOf(ntag()) });
    await nfc.idle();

    expect(flags).toEqual([
      [false, false],
      [false, true],
    ]);
  });

  it('is no placement when a card that lay there unread since the start answers later', async () => {
    const { nfc, mock, placings, kindsPlaced, advance } = clocked({ tag: silentTag() });
    await nfc.idle();
    expect(nfc.state().tag).toMatchObject({ uid: null, kind: 'unreadable' });

    // Ten minutes later the reader connects to it after all and reports it, with no removal in between.
    advance(600_000);
    mock.placeTag(ntag());
    await nfc.idle();

    expect(placings).toEqual(['already', 'back']);
    expect(kindsPlaced).toEqual(['unreadable', 'empty']);
    expect(nfc.state().tag?.uid).toBe(UID);
  });

  it('counts as placed again once the tag was off the reader for 10 s', async () => {
    const { nfc, mock, placings, advance, liftAndPlace } = clocked();
    advance(60_000);
    mock.placeTag(ntag());
    await nfc.idle();

    await liftAndPlace(9_999, ntag());
    await liftAndPlace(10_000, ntag());
    // A person who lifts the tag and puts it back after a quarter of a minute scans it.
    await liftAndPlace(15_000, ntag());

    expect(placings).toEqual(['placed', 'back', 'placed', 'placed']);
  });

  it('takes another tag for placed at once, and the first one for back when it shows again', async () => {
    const { nfc, mock, placings, advance, liftAndPlace } = clocked();
    advance(60_000);
    mock.placeTag(ntag());
    await nfc.idle();

    await liftAndPlace(500, emulatedNtag({ uid: fromHex(OTHER_UID) }));
    // The reader was never empty for 10 s: the first tag may have lain under the other one all along.
    await liftAndPlace(500, ntag());

    expect(placings).toEqual(['placed', 'placed', 'back']);
  });

  it('takes a tag placed again after a read that failed for the same scan: placed, at once', async () => {
    const { nfc, mock, placings, kindsPlaced, advance, liftAndPlace } = clocked();
    advance(60_000);
    // A person holds a spool to the reader; its tag answers nothing.
    mock.placeTag(silentTag());
    await nfc.idle();
    expect(placings).toEqual(['placed']);

    // "Take it off and place it again", two seconds later: this is the scan.
    await liftAndPlace(2_000, ntag());

    expect(placings).toEqual(['placed', 'placed']);
    expect(kindsPlaced).toEqual(['unreadable', 'empty']);
  });

  it('takes a card left unread for more than a minute and found readable for one that lies there', async () => {
    const waited = clocked();
    waited.advance(60_000);
    waited.mock.placeTag(silentTag());
    await waited.nfc.idle();
    // The person walked away. A minute later the reader connects to the card after all.
    waited.advance(60_000);
    waited.mock.placeTag(ntag());
    await waited.nfc.idle();
    expect(waited.placings).toEqual(['placed', 'back']);

    // Within the minute it is still the person's scan, read on another try.
    const soon = clocked();
    soon.advance(60_000);
    soon.mock.placeTag(silentTag());
    await soon.nfc.idle();
    soon.advance(59_999);
    soon.mock.placeTag(ntag());
    await soon.nfc.idle();
    expect(soon.placings).toEqual(['placed', 'placed']);
  });

  it('forgets a card not read once the person’s scan of it ended in a tag that was read', async () => {
    const { nfc, mock, placings, advance, liftAndPlace } = clocked();
    advance(60_000);
    // A spool held to the reader answers nothing; held there again two seconds later, it is read.
    mock.placeTag(silentTag());
    await nfc.idle();
    await liftAndPlace(2_000, ntag());
    expect(placings).toEqual(['placed', 'placed']);

    // It rests there for an hour. Five seconds after it left another spool is held to the reader: a scan, as it
    // would be had the first read not failed.
    advance(3_600_000);
    await liftAndPlace(5_000, emulatedNtag({ uid: fromHex(OTHER_UID) }));
    expect(placings).toEqual(['placed', 'placed', 'placed']);

    // The first one is known as any tag the reader has held: shown again, it is back.
    await liftAndPlace(500, ntag());
    expect(placings.at(-1)).toBe('back');
  });

  it('keeps a card not read in mind while nobody knows which tag it was, also after a tag was read there', async () => {
    const { nfc, mock, placings, advance, liftAndPlace } = clocked();
    advance(60_000);
    mock.placeTag(silentTag());
    await nfc.idle();
    // Two minutes later the reader reads a tag: that card at last, or another one held on top of it.
    advance(120_000);
    mock.placeTag(ntag());
    await nfc.idle();
    expect(placings).toEqual(['placed', 'back']);

    // So a tag held there five seconds after that one left is no scan yet; after 10 s of an empty reader it is.
    advance(3_600_000);
    await liftAndPlace(5_000, emulatedNtag({ uid: fromHex(OTHER_UID) }));
    expect(placings.at(-1)).toBe('back');
    await liftAndPlace(10_000, emulatedNtag({ uid: fromHex(OTHER_UID) }));
    expect(placings.at(-1)).toBe('placed');
  });

  it('keeps the time of the person’s scan through tries that read nothing: it ends after a minute', async () => {
    const { nfc, mock, placings, advance } = clocked();
    advance(60_000);
    mock.placeTag(silentTag());
    await nfc.idle();
    // The reader reports the silent card again and again; each time counts from the person's placing.
    for (let i = 0; i < 3; i++) {
      advance(25_000);
      mock.placeTag(silentTag());
      await nfc.idle();
    }
    mock.placeTag(ntag());
    await nfc.idle();

    expect(placings).toEqual(['placed', 'placed', 'placed', 'back', 'back']);
  });

  it('never says both of a tag: found when the reader came up wins', async () => {
    const { nfc, mock, placings, advance } = clocked({ tag: ntag() });
    await nfc.idle();
    advance(1_000);
    mock.placeTag(ntag());
    await nfc.idle();

    expect(placings).toEqual(['already', 'already']);
  });
});

describe('the clock of the two rules', () => {
  it('does not take a tag that lay there for placed when the wall clock jumps forward', async () => {
    // The bridge starts after a power cut with the clock of the last shutdown; NTP sets it an hour ahead.
    const { nfc, mock, placings, advance, setWall } = clocked();
    advance(400);
    setWall(3_600_000);
    mock.placeTag(ntag());
    await nfc.idle();
    expect(placings).toEqual(['already']);

    // And during the moment a reader loses its card.
    advance(600_000);
    mock.removeTag();
    advance(200);
    setWall(3_600_000);
    mock.placeTag(ntag());
    await nfc.idle();
    expect(placings).toEqual(['already', 'back']);
  });

  it('takes a scan for a scan when the wall clock was set back', async () => {
    const { nfc, mock, placings, advance, setWall, liftAndPlace } = clocked();
    setWall(-3_600_000);
    advance(60_000);
    mock.placeTag(ntag());
    await nfc.idle();

    // And a tag put back after a quarter of a minute, with the clock set back in between.
    mock.removeTag();
    setWall(-3_600_000);
    advance(15_000);
    mock.placeTag(ntag());
    await nfc.idle();
    await liftAndPlace(15_000, ntag());

    expect(placings).toEqual(['placed', 'placed', 'placed']);
    // The times it reports are the wall clock's.
    expect(nfc.state().tag?.placed_at).toBe('2026-12-18T10:01:30Z');
  });
});

describe('a tag that lies on the reader under a scanned one', () => {
  const other = () => emulatedNtag({ uid: fromHex(OTHER_UID) });
  const third = () => emulatedNtag({ uid: fromHex('04AABBCCDDEEFF') });

  it('is back, not placed, when the scanned tag is taken away – however long that one stayed', async () => {
    // P lies parked since the start. Ten minutes later a person holds X on the reader, which reads X.
    const { nfc, mock, placings, advance, liftAndPlace } = clocked({ tag: ntag() });
    await nfc.idle();
    advance(600_000);
    mock.placeTag(other());
    await nfc.idle();
    expect(placings).toEqual(['already', 'placed']);

    // Five minutes later X is taken away, and the reader finds P again.
    advance(300_000);
    await liftAndPlace(300, ntag());

    expect(placings).toEqual(['already', 'placed', 'back']);
    expect(nfc.state().tag?.uid).toBe(UID);
  });

  it('is back all the same when it was not read at first, and then nothing counts as placed on top of it', async () => {
    const { nfc, mock, placings, kindsPlaced, advance, liftAndPlace } = clocked({ tag: silentTag() });
    await nfc.idle();
    advance(600_000);
    // Nobody knows which tag lies there: X may be that card, read at last.
    mock.placeTag(other());
    await nfc.idle();
    advance(30_000);
    await liftAndPlace(300, ntag());

    expect(placings).toEqual(['already', 'back', 'back']);
    expect(kindsPlaced).toEqual(['unreadable', 'empty', 'empty']);

    // Once the reader was empty for 10 s, a tag held to it is a scan again.
    await liftAndPlace(10_000, other());
    expect(placings.at(-1)).toBe('placed');
  });

  it('counts once as placed when it is a second parked tag the reader shows for the first time', async () => {
    // PC/SC shows one card per reader: Q lay there unseen, and looks like a tag held on top of P.
    const { nfc, mock, placings, advance } = clocked({ tag: ntag() });
    await nfc.idle();
    advance(600_000);
    mock.placeTag(other());
    await nfc.idle();
    // From then on the reader has held both, and going back and forth between them is no scan.
    for (const tag of [ntag(), other(), ntag()]) {
      advance(60_000);
      mock.placeTag(tag);
      await nfc.idle();
    }

    expect(placings).toEqual(['already', 'placed', 'back', 'back', 'back']);
  });

  it('stays back when the scanned tag and then the parked one are lifted within the 10 s', async () => {
    const { nfc, mock, placings, advance, liftAndPlace } = clocked({ tag: ntag() });
    await nfc.idle();
    advance(600_000);
    mock.placeTag(other());
    await nfc.idle();

    // X is lifted, the reader shows P; three seconds later P is lifted too, and five seconds later X is back.
    await liftAndPlace(300, ntag());
    await liftAndPlace(3_000, other());
    await liftAndPlace(5_000, ntag());
    expect(placings).toEqual(['already', 'placed', 'back', 'back', 'back']);

    // Everything removed for 10 s, then a person scans P itself.
    await liftAndPlace(10_000, ntag());
    expect(placings.at(-1)).toBe('placed');
  });

  it('holds for three tags: each new one is placed once, and none of them again without an empty reader', async () => {
    const { nfc, mock, placings, advance, liftAndPlace } = clocked({ tag: ntag() });
    await nfc.idle();
    advance(600_000);
    mock.placeTag(other());
    await nfc.idle();
    advance(20_000);
    await liftAndPlace(2_000, third());
    // Y leaves and the reader finds P; X is held to it once more.
    await liftAndPlace(300, ntag());
    mock.placeTag(other());
    await nfc.idle();

    expect(placings).toEqual(['already', 'placed', 'placed', 'back', 'back']);
  });

  it('is placed when a person lifts the parked tag itself, waits and holds it there again', async () => {
    const { nfc, placings, advance, liftAndPlace } = clocked({ tag: ntag() });
    await nfc.idle();
    advance(600_000);

    await liftAndPlace(10_000, ntag());

    expect(placings).toEqual(['already', 'placed']);
  });

  it('lets a tag not read on top of it change nothing: the next tag the reader has not held is a scan', async () => {
    const { nfc, mock, placings, kindsPlaced, advance, liftAndPlace } = clocked({ tag: ntag() });
    await nfc.idle();
    advance(600_000);
    // A spool is held on top and answers nothing; held there again, it is read.
    mock.placeTag(silentTag());
    await nfc.idle();
    await liftAndPlace(2_000, other());

    expect(placings).toEqual(['already', 'back', 'placed']);
    expect(kindsPlaced).toEqual(['empty', 'unreadable', 'empty']);
  });

  it('remembers a card that was gone before it was read', async () => {
    let start: NfcHardwareStart | undefined;
    let mono = 0;
    const nfc = createNfcService({
      hardware: { kind: 'pcsc', start: (s) => void (start = s), stop: async () => {} },
      readerMatch: 'PICC',
      log: silentLogger,
      monotonicMs: () => mono,
    });
    services.push(nfc);
    const flags: [boolean, boolean][] = [];
    nfc.subscribe((event) => {
      if (event?.kind === 'tag_placed') flags.push([event.already_on_reader, event.back_on_reader]);
    });
    nfc.start();
    const emit = (event: NfcHardwareEvent) => start?.onEvent(event);
    const reader = 'A PICC 00 00';
    emit({ type: 'available' });
    emit({ type: 'reader_attached', reader });
    // Found when the reader came up, and gone again before the bridge could read it.
    mono += 100;
    emit({ type: 'card_inserted', reader, card: cardOf(ntag()) });
    emit({ type: 'card_removed', reader });
    await nfc.idle();
    // Six seconds later the reader shows it once more: it lay there, whichever tag it is.
    mono += 6_000;
    emit({ type: 'card_inserted', reader, card: cardOf(ntag()) });
    await nfc.idle();

    expect(flags).toEqual([[false, true]]);
  });
});
