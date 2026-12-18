// The PC/SC adapter against a fake nfc-pcsc: which readers it watches, cards, and the reconnect after pcscd went
// away – without the native module. The fake behaves like nfc-pcsc 0.8 and pcsclite 0.6 as read in their source:
// readers come one by one, a context `error` ends its monitoring, a closed reader ends with `end`.

import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  emulatedMifareClassic,
  emulatedNtag,
  NTAG_ATR,
  type EmulatedTag,
} from '../../src/adapters/nfc/emulated-tag.ts';
import type { NfcCard, NfcHardwareEvent } from '../../src/adapters/nfc/hardware.ts';
import type { NfcPcscModule } from '../../src/adapters/nfc/nfc-pcsc-types.ts';
import { createPcscHardware, PCSCD_SOCKET } from '../../src/adapters/nfc/pcsc.ts';
import { capturingLogger } from '../helpers.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { fromHex } from '../../src/services/nfc/ndef.ts';
import { createNfcService } from '../../src/services/nfc/service.ts';
import { isCandidateReader } from '../../src/services/nfc/reader-choice.ts';

const PICC = 'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] (<serial>) 00 00';
const SAM = 'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader SAM] (<serial>) 01 00';

class FakeReader extends EventEmitter {
  reader: { name: string };
  autoProcessing = true;
  closed = false;
  tag: EmulatedTag | null = null;
  transmitted = 0;
  /** nfc-pcsc's own fields: the card placed (set before connecting) and whether it is connected. */
  card: { atr?: Buffer } | null = null;
  connection: object | null = null;
  /** How many of the next connects fail as with "Card is unpowered". */
  failConnects = 0;
  connects = 0;

  constructor(name: string) {
    super();
    this.reader = { name };
  }

  async transmit(data: Buffer, _max: number): Promise<Buffer> {
    this.transmitted += 1;
    if (!this.tag) throw new Error('No card or connection available.');
    return Buffer.from(this.tag.transmit(Uint8Array.from(data)));
  }

  close() {
    this.closed = true;
    queueMicrotask(() => this.emit('end'));
  }

  place(tag: EmulatedTag) {
    this.tag = tag;
    this.card = { atr: Buffer.from(tag.atr) };
    this.emit('card', { atr: Buffer.from(tag.atr), standard: 'TAG_ISO_14443_3' });
  }

  async connect(): Promise<unknown> {
    this.connects += 1;
    await Promise.resolve();
    if (this.failConnects > 0) {
      this.failConnects -= 1;
      const err = new Error('An error occurred while connecting.') as Error & { previous?: Error };
      err.previous = new Error('SCardConnect error: Card is unpowered.(0x80100067)');
      throw err;
    }
    this.connection = {};
    return this.connection;
  }

  /** A card placed as nfc-pcsc 0.8 handles it (Reader.js, `status`): connect, then `card` – or the error swallowed. */
  async insert(tag: EmulatedTag) {
    this.tag = tag;
    this.card = { atr: Buffer.from(tag.atr) };
    try {
      await this.connect();
      this.emit('card', { ...this.card });
    } catch (err) {
      // nfc-pcsc emits the error under the error object itself: no `error` event, nothing reaches a listener.
      this.emit(err as unknown as string);
    }
  }

  takeOff() {
    this.tag?.remove();
    this.tag = null;
    this.card = null;
    this.connection = null;
    this.emit('card.off', {});
  }
}

class FakeContext extends EventEmitter {
  closed = false;
  close() {
    this.closed = true;
  }
  plug(name: string) {
    const reader = new FakeReader(name);
    this.emit('reader', reader);
    return reader;
  }
}

function fakeLibrary(options: { failConstruct?: () => boolean } = {}) {
  const contexts: FakeContext[] = [];
  const module: NfcPcscModule = {
    NFC: function NFC() {
      if (options.failConstruct?.())
        throw new Error('SCardEstablishContext error: Service not available.(0x8010001D)');
      const context = new FakeContext();
      contexts.push(context);
      return context;
    } as unknown as NfcPcscModule['NFC'],
  };
  return { module, contexts, last: () => contexts.at(-1) as FakeContext };
}

function start(options: Partial<Parameters<typeof createPcscHardware>[0]> = {}) {
  const library = fakeLibrary();
  const events: NfcHardwareEvent[] = [];
  const hardware = createPcscHardware({
    log: silentLogger,
    load: () => library.module,
    socketPath: null,
    ...options,
  });
  hardware.start({ onEvent: (e) => events.push(e), watch: (name) => isCandidateReader(name, 'PICC') });
  const types = () => events.map((e) => e.type);
  return { hardware, library, events, types };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the PC/SC adapter', () => {
  it('watches the contactless reader by its name and closes the SAM slot, in either order', async () => {
    for (const order of [
      [SAM, PICC],
      [PICC, SAM],
    ]) {
      const { library, events } = start();
      const readers = order.map((name) => library.last().plug(name));
      const sam = readers.find((r) => r.reader.name === SAM) as FakeReader;
      const picc = readers.find((r) => r.reader.name === PICC) as FakeReader;

      expect(events).toEqual([{ type: 'available' }, { type: 'reader_attached', reader: PICC }]);
      expect(sam.closed).toBe(true);
      expect(picc.closed).toBe(false);
      expect(picc.autoProcessing).toBe(false);
      // An error on either reader goes to the log, not up the stack.
      expect(() => sam.emit('error', new Error('PowerUp failed'))).not.toThrow();
      expect(() => picc.emit('error', new Error('x'))).not.toThrow();
    }
  });

  it('reports a card with a transmit that reaches only this card', async () => {
    const { library, events } = start();
    const reader = library.last().plug(PICC);
    reader.place(emulatedNtag({ uid: fromHex('04A1B2C3D4E5F6') }));

    const inserted = events.find((e) => e.type === 'card_inserted') as { card: NfcCard };
    expect(inserted.card.atr).toEqual(NTAG_ATR);
    const uid = await inserted.card.transmit(Uint8Array.from([0xff, 0xca, 0x00, 0x00, 0x00]), 12);
    expect([...uid]).toEqual([0x04, 0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6, 0x90, 0x00]);

    reader.takeOff();
    reader.place(emulatedNtag());
    const before = reader.transmitted;
    await expect(inserted.card.transmit(Uint8Array.from([0xff, 0xca, 0, 0, 0]), 12)).rejects.toThrow(
      'no longer on the reader',
    );
    expect(reader.transmitted).toBe(before);
    expect(events.map((e) => e.type)).toEqual([
      'available',
      'reader_attached',
      'card_inserted',
      'card_removed',
      'card_inserted',
    ]);
  });

  it('tries a failed connect once more and then reports the card', async () => {
    const { library, events, types } = start();
    const reader = library.last().plug(PICC);
    reader.failConnects = 1;
    const inserting = reader.insert(emulatedMifareClassic({ uid: fromHex('A1B2C3D4') }));
    await vi.advanceTimersByTimeAsync(499);
    expect(types()).toEqual(['available', 'reader_attached']);
    await vi.advanceTimersByTimeAsync(1);
    await inserting;
    expect(reader.connects).toBe(2);
    const inserted = events.find((e) => e.type === 'card_inserted') as { card: NfcCard };
    const uid = await inserted.card.transmit(Uint8Array.from([0xff, 0xca, 0x00, 0x00, 0x00]), 12);
    expect([...uid]).toEqual([0xa1, 0xb2, 0xc3, 0xd4, 0x90, 0x00]);
  });

  it('reports a card that cannot be connected twice as one that answers nothing, and takes the next placing', async () => {
    const { library, events, types } = start();
    const reader = library.last().plug(PICC);
    reader.failConnects = 2;
    const inserting = reader.insert(emulatedNtag());
    await vi.advanceTimersByTimeAsync(500);
    await inserting;
    const inserted = events.find((e) => e.type === 'card_inserted') as { card: NfcCard };
    await expect(inserted.card.transmit(Uint8Array.from([0xff, 0xca, 0, 0, 0]), 12)).rejects.toThrow(
      'could not be connected',
    );
    expect(reader.transmitted).toBe(0);

    reader.takeOff();
    await reader.insert(emulatedNtag({ uid: fromHex('04A1B2C3D4E5F6') }));
    expect(types()).toEqual([
      'available',
      'reader_attached',
      'card_inserted',
      'card_removed',
      'card_inserted',
    ]);
    const next = events.at(-1) as { card: NfcCard };
    const uid = await next.card.transmit(Uint8Array.from([0xff, 0xca, 0, 0, 0]), 12);
    expect(uid.length).toBe(9);
  });

  it('does not retry the connect for a card taken off meanwhile, nor after the stop', async () => {
    const { hardware, library, types } = start();
    const reader = library.last().plug(PICC);
    reader.failConnects = 5;
    const first = reader.insert(emulatedNtag());
    reader.takeOff();
    await vi.advanceTimersByTimeAsync(500);
    await first;
    expect(reader.connects).toBe(1);

    const second = reader.insert(emulatedNtag());
    await hardware.stop();
    await vi.advanceTimersByTimeAsync(500);
    await second;
    expect(reader.connects).toBe(2);
    expect(types()).toEqual(['available', 'reader_attached']);
  });

  it('reports a reader unplugged with its card, and the same reader plugged in again', () => {
    const { library, types } = start();
    const reader = library.last().plug(PICC);
    reader.place(emulatedNtag());
    reader.emit('end');
    library.last().plug(PICC);

    expect(types()).toEqual([
      'available',
      'reader_attached',
      'card_inserted',
      'card_removed',
      'reader_detached',
      'reader_attached',
    ]);
  });

  it('opens a new context after pcscd went away, waiting 1 s, 2 s, 4 s … and 1 s again once a reader is back', async () => {
    const { library, types } = start();
    const first = library.last();
    first.plug(PICC).place(emulatedNtag());

    first.emit('error', new Error('SCardGetStatusChange error: Service was stopped.(0x8010001E)'));
    expect(types().slice(-3)).toEqual(['card_removed', 'reader_detached', 'unavailable']);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.closed).toBe(true);

    await vi.advanceTimersByTimeAsync(999);
    expect(library.contexts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(library.contexts).toHaveLength(2);

    library.last().emit('error', new Error('again'));
    await vi.advanceTimersByTimeAsync(1999);
    expect(library.contexts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(library.contexts).toHaveLength(3);

    // A reader shows up: the next loss waits 1 s again.
    library.last().plug(PICC);
    library.last().emit('error', new Error('again'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(library.contexts).toHaveLength(4);
    expect(types().filter((t) => t === 'available')).toHaveLength(4);

    // Events of a dead context are ignored.
    first.plug(PICC);
    expect(types().at(-1)).toBe('available');
  });

  it('caps the wait at 60 s and logs only the first failure of a row as a warning', async () => {
    let failing = true;
    const library = fakeLibrary({ failConstruct: () => failing });
    const { log, lines } = capturingLogger('debug');
    const hardware = createPcscHardware({ log, load: () => library.module, socketPath: null });
    const events: NfcHardwareEvent[] = [];
    hardware.start({ onEvent: (e) => events.push(e), watch: () => true });

    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000 + 16000 + 32000 + 60000 + 60000);
    const tries = events.filter((e) => e.type === 'unavailable').length;
    expect(tries).toBe(9);
    expect(lines.filter((l) => l.level === 'warn')).toHaveLength(1);

    failing = false;
    await vi.advanceTimersByTimeAsync(60000);
    expect(events.at(-1)).toEqual({ type: 'available' });
    await hardware.stop();
  });

  it('waits for the socket of pcscd before it opens a context', async () => {
    let socket = false;
    const { library, types } = start({ socketPath: PCSCD_SOCKET, exists: () => socket });

    expect(types()).toEqual(['unavailable']);
    expect(library.contexts).toHaveLength(0);
    socket = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(library.contexts).toHaveLength(1);
    expect(types().at(-1)).toBe('available');
  });

  it('stays unavailable without retrying when nfc-pcsc is not installed', async () => {
    const load = vi.fn(() => {
      throw new Error("Cannot find module 'nfc-pcsc'");
    });
    const { events } = start({ load });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(events).toEqual([{ type: 'unavailable', reason: 'library_missing', retrying: false }]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('lets go of every reader and the context when it stops, and retries no more', async () => {
    const { hardware, library } = start();
    const context = library.last();
    const reader = context.plug(PICC);
    await hardware.stop();

    expect(reader.closed).toBe(true);
    expect(context.closed).toBe(true);
    context.emit('error', new Error('late'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(library.contexts).toHaveLength(1);
  });

  it('feeds the NFC service: a tag through a pcscd restart', async () => {
    vi.useRealTimers();
    const library = fakeLibrary();
    const hardware = createPcscHardware({
      log: silentLogger,
      load: () => library.module,
      socketPath: null,
      backoff: { firstMs: 5, maxMs: 10 },
    });
    const nfc = createNfcService({ hardware, readerMatch: 'PICC', log: silentLogger });
    nfc.start();
    library.last().plug(SAM);
    const reader = library.last().plug(PICC);
    reader.place(emulatedMifareClassic({ uid: fromHex('A1B2C3D4') }));
    await nfc.idle();
    expect(nfc.state()).toMatchObject({
      reader: { status: 'connected', name: 'ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] 00 00' },
      tag: { uid: 'A1B2C3D4', kind: 'foreign' },
    });

    library.last().emit('error', new Error('Service was stopped'));
    expect(nfc.state()).toMatchObject({ reader: { status: 'unavailable' }, tag: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    library
      .last()
      .plug(PICC)
      .place(emulatedNtag({ uid: fromHex('04A1B2C3D4E5F6') }));
    await nfc.idle();
    expect(nfc.state()).toMatchObject({
      reader: { status: 'connected' },
      tag: { uid: '04A1B2C3D4E5F6', kind: 'empty' },
    });
    await nfc.close();
  });

  it('shows a Bambu spool tag that refused both connects as unreadable, and its next placing as foreign', async () => {
    vi.useRealTimers();
    const library = fakeLibrary();
    const hardware = createPcscHardware({
      log: silentLogger,
      load: () => library.module,
      socketPath: null,
      connectRetryMs: 5,
    });
    const nfc = createNfcService({ hardware, readerMatch: 'PICC', log: silentLogger });
    nfc.start();
    const reader = library.last().plug(PICC);
    reader.failConnects = 2;
    const classic = () => emulatedMifareClassic({ uid: fromHex('A1B2C3D4') });
    await reader.insert(classic());
    await nfc.idle();
    expect(nfc.state().tag).toMatchObject({
      uid: null,
      kind: 'unreadable',
      chip: 'mifare_classic_1k',
      writable: false,
    });

    reader.takeOff();
    await reader.insert(classic());
    await nfc.idle();
    expect(nfc.state().tag).toMatchObject({ uid: 'A1B2C3D4', kind: 'foreign', chip: 'mifare_classic_1k' });
    await nfc.close();
  });
});

describe('a parked tag through the adapter and the NFC service', () => {
  const uid = fromHex('04A1B2C3D4E5F6');

  /** The bridge with its reader plugged in; `placings` says how each `tag_placed` came about. */
  function bridge() {
    const library = fakeLibrary();
    const hardware = createPcscHardware({ log: silentLogger, load: () => library.module, socketPath: null });
    // The fake timers move `Date`: it serves as the clock that never jumps.
    const nfc = createNfcService({
      hardware,
      readerMatch: 'PICC',
      log: silentLogger,
      monotonicMs: () => Date.now(),
    });
    const placings: string[] = [];
    nfc.subscribe((event) => {
      if (event?.kind !== 'tag_placed') return;
      const how = event.already_on_reader ? 'already' : event.back_on_reader ? 'back' : 'placed';
      placings.push(`${how}:${event.tag.kind}`);
    });
    nfc.start();
    const reader = library.last().plug(PICC);
    return { nfc, reader, placings };
  }

  it('is no placement when nfc-pcsc reports `card.off` and `card` 200 ms apart, long after the start', async () => {
    const { nfc, reader, placings } = bridge();
    const tag = emulatedNtag({ uid });
    await reader.insert(tag);
    await nfc.idle();
    expect(placings).toEqual(['already:empty']);

    await vi.advanceTimersByTimeAsync(600_000);
    // The reader loses the card and finds it again; the tag itself never moved and answers as before.
    reader.emit('card.off', {});
    await vi.advanceTimersByTimeAsync(200);
    reader.emit('card', { atr: Buffer.from(tag.atr) });
    await nfc.idle();

    expect(placings).toEqual(['already:empty', 'back:empty']);
    expect(nfc.state().tag?.uid).toBe('04A1B2C3D4E5F6');
    await nfc.close();
  });

  it('is no placement when nfc-pcsc reports a `card` without a `card.off`', async () => {
    const { nfc, reader, placings } = bridge();
    const tag = emulatedNtag({ uid });
    await reader.insert(tag);
    await nfc.idle();

    await vi.advanceTimersByTimeAsync(600_000);
    reader.emit('card', { atr: Buffer.from(tag.atr) });
    await nfc.idle();
    await vi.advanceTimersByTimeAsync(600_000);
    reader.emit('card', { atr: Buffer.from(tag.atr) });
    await nfc.idle();

    expect(placings).toEqual(['already:empty', 'back:empty', 'back:empty']);
    await nfc.close();
  });

  it('is no placement when a card that refused both connects at the start is found again later', async () => {
    const { nfc, reader, placings } = bridge();
    const tag = emulatedMifareClassic({ uid: fromHex('A1B2C3D4') });
    reader.failConnects = 2;
    const refused = reader.insert(tag);
    await vi.advanceTimersByTimeAsync(600);
    await refused;
    await nfc.idle();
    expect(placings).toEqual(['already:unreadable']);

    // Ten minutes later a connect works: nfc-pcsc reports the card, which lay there all along.
    await vi.advanceTimersByTimeAsync(600_000);
    await reader.insert(tag);
    await nfc.idle();

    expect(placings).toEqual(['already:unreadable', 'back:foreign']);
    expect(nfc.state().tag).toMatchObject({ uid: 'A1B2C3D4', kind: 'foreign' });
    await nfc.close();
  });

  it('is a placement when a person lifts the tag and puts it back after 15 s', async () => {
    const { nfc, reader, placings } = bridge();
    await reader.insert(emulatedNtag({ uid }));
    await nfc.idle();

    await vi.advanceTimersByTimeAsync(600_000);
    reader.takeOff();
    await vi.advanceTimersByTimeAsync(15_000);
    await reader.insert(emulatedNtag({ uid }));
    await nfc.idle();

    expect(placings).toEqual(['already:empty', 'placed:empty']);
    await nfc.close();
  });

  it('is a placement when a spool whose tag refused both connects is taken off and held there again', async () => {
    const { nfc, reader, placings } = bridge();
    await vi.advanceTimersByTimeAsync(600_000);
    const classic = () => emulatedMifareClassic({ uid: fromHex('A1B2C3D4') });
    // A person holds an original Bambu spool to the reader: "Card is unpowered", twice.
    reader.failConnects = 2;
    const refused = reader.insert(classic());
    await vi.advanceTimersByTimeAsync(600);
    await refused;
    await nfc.idle();

    // Two seconds later it is taken off and held there again: that is the scan.
    await vi.advanceTimersByTimeAsync(2_000);
    reader.takeOff();
    await vi.advanceTimersByTimeAsync(1_000);
    await reader.insert(classic());
    await nfc.idle();

    expect(placings).toEqual(['placed:unreadable', 'placed:foreign']);
    await nfc.close();
  });
});

describe('a parked tag under a scanned one, through the adapter and the NFC service', () => {
  const parked = () => emulatedNtag({ uid: fromHex('04A1B2C3D4E5F6') });
  const scanned = () => emulatedNtag({ uid: fromHex('04112233445566') });

  function bridge() {
    const library = fakeLibrary();
    const hardware = createPcscHardware({ log: silentLogger, load: () => library.module, socketPath: null });
    const nfc = createNfcService({
      hardware,
      readerMatch: 'PICC',
      log: silentLogger,
      monotonicMs: () => Date.now(),
    });
    const placings: string[] = [];
    nfc.subscribe((event) => {
      if (event?.kind !== 'tag_placed') return;
      const how = event.already_on_reader ? 'already' : event.back_on_reader ? 'back' : 'placed';
      placings.push(`${how}:${event.tag.uid ?? event.tag.kind}`);
    });
    nfc.start();
    const reader = library.last().plug(PICC);
    /** The reader shows `tag` in place of the card it holds, with no `card.off` in between. */
    const show = async (tag: EmulatedTag) => {
      reader.place(tag);
      await nfc.idle();
    };
    /** The card the reader holds is taken away; a moment later it reports the tag that lay under it. */
    const takeAwayAndFind = async (under: EmulatedTag, afterMs = 300) => {
      reader.emit('card.off', {});
      await vi.advanceTimersByTimeAsync(afterMs);
      await show(under);
    };
    return { nfc, reader, placings, show, takeAwayAndFind };
  }

  const P = '04A1B2C3D4E5F6';
  const X = '04112233445566';

  it('scans the tag held on top, and does not take the parked one for placed when that tag is taken away', async () => {
    const { nfc, reader, placings, show, takeAwayAndFind } = bridge();
    const p = parked();
    await reader.insert(p);
    await nfc.idle();

    // Ten minutes later a person holds spool X on the reader: the reader reads X.
    await vi.advanceTimersByTimeAsync(600_000);
    await show(scanned());
    expect(placings).toEqual([`already:${P}`, `placed:${X}`]);

    // Half a minute later X is taken away, and the reader finds P again.
    await vi.advanceTimersByTimeAsync(30_000);
    await takeAwayAndFind(p);

    expect(placings).toEqual([`already:${P}`, `placed:${X}`, `back:${P}`]);
    expect(nfc.state().tag?.uid).toBe(P);
    await nfc.close();
  });

  it('takes neither for placed when the parked tag refused both connects at the start', async () => {
    const { nfc, reader, placings, show, takeAwayAndFind } = bridge();
    const p = parked();
    reader.failConnects = 2;
    const refused = reader.insert(p);
    await vi.advanceTimersByTimeAsync(600);
    await refused;
    await nfc.idle();

    await vi.advanceTimersByTimeAsync(600_000);
    await show(scanned());
    await vi.advanceTimersByTimeAsync(30_000);
    await takeAwayAndFind(p);

    // Nobody knows which tag lies there, so X may be that card read at last: nothing is a scan.
    expect(placings).toEqual(['already:unreadable', `back:${X}`, `back:${P}`]);
    await nfc.close();
  });

  it('cannot tell a second parked tag from a scan the first time the reader shows it, and can afterwards', async () => {
    const { nfc, reader, placings, show } = bridge();
    const p = parked();
    const q = scanned();
    await reader.insert(p);
    await nfc.idle();

    // The reader reports one card at a time: Q lay there unseen and shows ten minutes later.
    await vi.advanceTimersByTimeAsync(600_000);
    await show(q);
    await vi.advanceTimersByTimeAsync(600_000);
    await show(p);
    await vi.advanceTimersByTimeAsync(600_000);
    await show(q);

    expect(placings).toEqual([`already:${P}`, `placed:${X}`, `back:${P}`, `back:${X}`]);
    await nfc.close();
  });

  it('takes nothing for placed when the scanned tag and then the parked one are lifted within the 10 s', async () => {
    const { nfc, reader, placings, show, takeAwayAndFind } = bridge();
    const p = parked();
    await reader.insert(p);
    await nfc.idle();
    await vi.advanceTimersByTimeAsync(600_000);
    await show(scanned());

    await takeAwayAndFind(p);
    // Three seconds later the parked tag is lifted as well; five seconds after that X is held there again.
    await vi.advanceTimersByTimeAsync(3_000);
    reader.takeOff();
    await vi.advanceTimersByTimeAsync(5_000);
    await reader.insert(scanned());
    await nfc.idle();

    expect(placings).toEqual([`already:${P}`, `placed:${X}`, `back:${P}`, `back:${X}`]);
    await nfc.close();
  });

  it('scans the parked tag itself once a person has removed everything, waited and held it there', async () => {
    const { nfc, reader, placings, show, takeAwayAndFind } = bridge();
    await reader.insert(parked());
    await nfc.idle();
    await vi.advanceTimersByTimeAsync(600_000);
    await show(scanned());
    await takeAwayAndFind(parked());

    reader.takeOff();
    await vi.advanceTimersByTimeAsync(10_000);
    await reader.insert(parked());
    await nfc.idle();

    expect(placings).toEqual([`already:${P}`, `placed:${X}`, `back:${P}`, `placed:${P}`]);
    await nfc.close();
  });
});
