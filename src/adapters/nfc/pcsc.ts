// The real reader: PC/SC (pcscd with the ACS driver on the server) through nfc-pcsc (MIT; its native part
// @pokusew/pcsclite is ISC). Decision B8, made in AP-30 on the strength of spike C: it builds on Debian 13 with
// Node 24 and reads and writes NTAG215 on the ACR1552U-M1.
//
// nfc-pcsc is an optional dependency loaded only when the adapter starts, so that the bridge builds and its tests
// run where the native part does not (Windows without build tools). Without it NFC is `unavailable` and the bridge
// runs on.
//
// What the adapter does around nfc-pcsc:
// - It watches only the readers `watch` admits and closes the others at once (the SAM slot), so nfc-pcsc never
//   connects to them.
// - It turns nfc-pcsc's automatic processing off: nfc-pcsc only connects to a card and reports it; the service
//   reads the UID and pages itself, one command at a time (nfc-pcsc would send longer reads and writes in
//   parallel), and never authenticates against a card.
// - Reconnect: an `error` of the PC/SC context (pcscd stopped or restarted) ends its monitoring for good – the
//   native loop exits (pcsclite.cpp, `HandlerFunction`). The adapter then reports every reader gone, closes the
//   context and opens a new one after 1 s, 2 s, 4 s … up to 60 s, back to 1 s once a reader shows up. A reader
//   unplugged and plugged in again comes back through the same context, without any of this.
// - pcsclite's constructor retries `SCardEstablishContext` in a busy loop as long as PC/SC answers "no service",
//   which would block the process. With socket activation (role `nfc`) the socket of pcscd is always there and
//   starts pcscd on demand, so the adapter opens a context only while that socket exists.
// - A failed connect: nfc-pcsc connects to a card as soon as it is placed, and when that fails it swallows the
//   error (it emits it under the error object itself, not as `error`) and sends no `card` event, so the card would
//   lie on the reader unseen until it is placed again. A card just placed can refuse the first connect – "Card is
//   unpowered" (0x80100067), seen with the MIFARE Classic tags of a Bambu spool. The adapter tries once more after
//   `connectRetryMs`; if that fails too, it reports the card anyway, as one that answers no command, which the
//   service shows as `unreadable`. Taking it off and placing it again starts afresh.

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Logger } from '../../lib/log.ts';
import {
  displayReaderName,
  type NfcHardware,
  type NfcHardwareEvent,
  type NfcHardwareStart,
} from './hardware.ts';
import type { NfcPcscModule, PcscCard, PcscContext, PcscReader } from './nfc-pcsc-types.ts';

export const PCSC_BACKOFF = { firstMs: 1000, maxMs: 60_000 };
/** How long after a failed connect to a card just placed the adapter tries once more. */
export const CONNECT_RETRY_MS = 500;
/** Where pcscd listens on Debian (pcsc-lite's default, held by `pcscd.socket`). */
export const PCSCD_SOCKET = '/run/pcscd/pcscd.comm';

export type PcscHardwareOptions = {
  log: Logger;
  /** Loads nfc-pcsc; tests hand in a fake. */
  load?: () => NfcPcscModule;
  /** Opened only while this exists; `null`: no check (Windows, tests). Default: pcscd's socket on Linux. */
  socketPath?: string | null;
  exists?: (path: string) => boolean;
  backoff?: Partial<typeof PCSC_BACKOFF>;
  connectRetryMs?: number;
};

function loadNfcPcsc(): NfcPcscModule {
  // createRequire instead of `import`: nfc-pcsc is CommonJS with a native part, and optional.
  return createRequire(import.meta.url)('nfc-pcsc') as NfcPcscModule;
}

/**
 * The first line of an error's message, with the one nfc-pcsc wraps (`previous`): pcsclite's messages name the
 * PC/SC function and code, nothing secret.
 */
function reasonOf(err: unknown): string {
  const line = (value: unknown) =>
    (value instanceof Error ? value.message : String(value)).split('\n')[0] ?? '';
  const previous = err instanceof Error ? (err as Error & { previous?: unknown }).previous : undefined;
  return previous === undefined ? line(err) : `${line(err)} (${line(previous)})`;
}

const CANNOT_CONNECT = 'the card could not be connected';

type Watched = { name: string; card: boolean; generation: number };

export function createPcscHardware(options: PcscHardwareOptions): NfcHardware {
  const { log } = options;
  const load = options.load ?? loadNfcPcsc;
  const socketPath =
    options.socketPath === undefined
      ? process.platform === 'linux'
        ? PCSCD_SOCKET
        : null
      : options.socketPath;
  const exists = options.exists ?? existsSync;
  const backoff = { ...PCSC_BACKOFF, ...options.backoff };
  const connectRetryMs = options.connectRetryMs ?? CONNECT_RETRY_MS;

  let started: NfcHardwareStart | null = null;
  let library: NfcPcscModule | null = null;
  let context: PcscContext | null = null;
  let retry: NodeJS.Timeout | undefined;
  let delay = backoff.firstMs;
  let failuresInRow = 0;
  const watched = new Map<PcscReader, Watched>();
  const ignored = new Set<PcscReader>();

  function emit(event: NfcHardwareEvent) {
    try {
      started?.onEvent(event);
    } catch (err) {
      // A fault of the service must not end up in a native callback of pcsclite.
      log.error('The NFC service failed on a reader event', { event: event.type, err });
    }
  }

  function close(what: { close(): void }) {
    try {
      what.close();
    } catch (err) {
      log.debug('Closing a PC/SC handle failed', { reason: reasonOf(err) });
    }
  }

  function schedule() {
    clearTimeout(retry);
    retry = setTimeout(open, delay);
    delay = Math.min(delay * 2, backoff.maxMs);
  }

  function unreachable(reason: string) {
    failuresInRow += 1;
    // The first failure of a row is worth a warning; the retries every minute after that are not.
    const fields = { reason, retry_in_ms: delay };
    if (failuresInRow === 1) log.warn('PC/SC cannot be reached; NFC retries', fields);
    else log.debug('PC/SC still cannot be reached', fields);
    emit({ type: 'unavailable', reason: 'pcsc_unreachable', retrying: true });
    schedule();
  }

  function detach(reader: PcscReader) {
    const entry = watched.get(reader);
    if (!entry) return;
    watched.delete(reader);
    if (entry.card) emit({ type: 'card_removed', reader: entry.name });
    log.info('NFC reader detached', { reader: displayReaderName(entry.name) });
    emit({ type: 'reader_detached', reader: entry.name });
  }

  function attach(reader: PcscReader) {
    const name = reader.reader?.name ?? '';
    // An `error` without a listener would throw from inside nfc-pcsc.
    reader.on('error', (err) =>
      log.debug('NFC reader reported an error', { reader: displayReaderName(name), reason: reasonOf(err) }),
    );
    if (!started?.watch(name)) {
      ignored.add(reader);
      reader.on('end', () => ignored.delete(reader));
      log.debug('NFC reader not watched', { reader: displayReaderName(name) });
      close(reader);
      return;
    }
    reader.autoProcessing = false;
    const entry: Watched = { name, card: false, generation: 0 };
    watched.set(reader, entry);
    delay = backoff.firstMs;
    failuresInRow = 0;
    log.info('NFC reader attached', { reader: displayReaderName(name) });
    emit({ type: 'reader_attached', reader: name });

    retryConnect(reader, entry);

    reader.on('card', (card) => {
      if (watched.get(reader) === entry) placed(reader, entry, card, true);
    });
    reader.on('card.off', () => {
      if (watched.get(reader) !== entry || !entry.card) return;
      entry.card = false;
      emit({ type: 'card_removed', reader: name });
    });
    reader.on('end', () => detach(reader));
  }

  /** Reports a card placed; `connected: false` for one that could not be connected and answers no command. */
  function placed(reader: PcscReader, entry: Watched, card: PcscCard, connected: boolean) {
    if (entry.card) emit({ type: 'card_removed', reader: entry.name });
    entry.card = true;
    entry.generation += 1;
    const generation = entry.generation;
    emit({
      type: 'card_inserted',
      reader: entry.name,
      card: {
        atr: card.atr && card.atr.length > 0 ? Uint8Array.from(card.atr) : null,
        // Only this card: once it is off the reader, a command must not reach the next one.
        transmit: async (apdu, maxResponseLength) => {
          if (watched.get(reader) !== entry || !entry.card || entry.generation !== generation) {
            throw new Error('the card is no longer on the reader');
          }
          if (!connected) throw new Error(CANNOT_CONNECT);
          const response = await reader.transmit(Buffer.from(apdu), maxResponseLength);
          return Uint8Array.from(response);
        },
      },
    });
  }

  /** Wraps nfc-pcsc's connect so that a failed connect is tried once more and then reported (see above). */
  function retryConnect(reader: PcscReader, entry: Watched) {
    const connect = reader.connect.bind(reader);
    reader.connect = async (mode) => {
      try {
        return await connect(mode);
      } catch (first) {
        const card = reader.card;
        const fields = { reader: displayReaderName(entry.name), reason: reasonOf(first) };
        log.debug('Connecting to the card failed; trying once more', fields);
        await new Promise((resolve) => setTimeout(resolve, connectRetryMs).unref());
        // Still the same card on a reader still watched: otherwise the card was taken off or the adapter stopped.
        const stillThere = () =>
          started !== null && watched.get(reader) === entry && card !== null && reader.card === card;
        if (!stillThere()) throw first;
        try {
          return await connect(mode);
        } catch (second) {
          if (stillThere() && card) {
            log.warn('The card on the NFC reader could not be connected', {
              reader: displayReaderName(entry.name),
              reason: reasonOf(second),
            });
            placed(reader, entry, card, false);
          }
          throw second;
        }
      }
    };
  }

  function lost(ctx: PcscContext, err: Error) {
    context = null;
    for (const reader of [...watched.keys()]) detach(reader);
    ignored.clear();
    // Closed once the native callback that reported the error has returned.
    setImmediate(() => close(ctx));
    unreachable(reasonOf(err));
  }

  function open() {
    retry = undefined;
    if (!started) return;
    if (!library) {
      try {
        library = load();
      } catch (err) {
        log.error('The NFC library nfc-pcsc could not be loaded; NFC stays unavailable', {
          reason: reasonOf(err),
        });
        emit({ type: 'unavailable', reason: 'library_missing', retrying: false });
        return;
      }
    }
    if (socketPath !== null && !exists(socketPath)) return unreachable('the socket of pcscd is missing');
    let ctx: PcscContext;
    try {
      ctx = new library.NFC();
    } catch (err) {
      return unreachable(reasonOf(err));
    }
    context = ctx;
    ctx.on('reader', (reader) => {
      if (context === ctx) attach(reader);
      else close(reader);
    });
    ctx.on('error', (err) => {
      if (context === ctx) lost(ctx, err);
    });
    log.debug('PC/SC context opened');
    emit({ type: 'available' });
  }

  return {
    kind: 'pcsc',
    start(start) {
      started = start;
      open();
    },
    async stop() {
      started = null;
      clearTimeout(retry);
      retry = undefined;
      for (const reader of [...watched.keys(), ...ignored]) close(reader);
      watched.clear();
      ignored.clear();
      if (context) close(context);
      context = null;
    },
  };
}
