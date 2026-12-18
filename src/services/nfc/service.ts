// The NFC service (AP-30, AP-31): which reader counts, what lies on it, and writing OpenSpool data onto a tag.
// No Hono. Fed by a hardware adapter (src/adapters/nfc/): PC/SC through nfc-pcsc, or the mock.
//
// Reader: among the readers the adapter watches (name contains `NFC_READER_MATCH`, never a SAM slot), exactly one
// is used; with none the status is `absent`, with several `ambiguous`. The status survives unplugging and pcscd
// restarts: the adapter reports readers coming and going, and the service follows.
//
// Tag: a card placed on that reader is read once (./tag.ts) – UID, chip, writability, OpenSpool data – and then
// announced as `tag_placed`; taking it off is `tag_removed`. All commands to one card run one after the other.
//
// Placed, or found: a reader that comes up – at a start of the bridge, plugged in again, after a restart of PC/SC –
// reports the card that lies on it like one just placed. Nobody placed that one: `tag_placed` says so in
// `already_on_reader`, for a card reported within `attachSettleMs` of its reader coming up, and for a card that was
// on a reader before that reader became the one in use. Whoever takes a placement for a person's doing (the load
// window, ../spool-load/) must look at it. PC/SC gives no better sign: a contactless reader may report itself empty
// for a moment before it finds the card that lies on it, so only the time since it came up tells.
//
// Write request: "write this record onto the tag on the reader, or onto the next one placed within N seconds",
// optionally only onto the tag with a given UID. One at a time; it can be cancelled while it waits. The tag is
// checked again right before writing, written page by page, read back and compared. Tags are never locked.
//
// Listeners (the live channel) get every event together with the state after it; `null` for a change without a
// named event (a reader status between the not-connected ones, a write that starts writing).

import { AppError, conflict, unavailable, validationError } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import {
  displayReaderName,
  type NfcCard,
  type NfcHardware,
  type NfcHardwareEvent,
} from '../../adapters/nfc/hardware.ts';
import type { ApiMessages } from '../../shared/i18n/api/index.ts';
import {
  DEFAULT_WRITE_TIMEOUT_SECONDS,
  normalizeOpenSpoolRecord,
  normalizeUid,
  type NfcEvent,
  type NfcReader,
  type NfcState,
  type NfcTag,
  type NfcWrite,
  type NfcWriteFailure,
  type NfcWriteRequest,
  type NfcWriteResult,
  type OpenSpoolData,
  type OpenSpoolRecord,
} from '../../shared/nfc.ts';
import { openSpoolTagBytes, TagError, type TagErrorReason } from './ndef.ts';
import { chooseReader, isCandidateReader } from './reader-choice.ts';
import { inspectTag, VerifyError, writeOpenSpool } from './tag.ts';

export type NfcListener = (event: NfcEvent | null, state: NfcState) => void;

export interface NfcService {
  state(): NfcState;
  /** Every event and every other change of the state; returns the function that unsubscribes. */
  subscribe(listener: NfcListener): () => void;
  /**
   * Writes the record onto the tag on the reader, or the next one placed before the timeout. Resolves with the
   * UID and what the tag holds now; rejects with an `AppError` that names the reason (`details[0].path`
   * `nfc.<reason>`).
   */
  write(request: NfcWriteRequest): Promise<NfcWriteResult>;
  /** Cancels a write request that waits for a tag. Refuses one that is writing: a half-written tag helps nobody. */
  cancelWrite(): { cancelled: boolean };
  /** Resolves once the work on the tag on the reader (reading, writing) is done. */
  idle(): Promise<void>;
  /** Starts watching the readers. */
  start(): void;
  /** Ends a waiting write request and stops watching; resolves when the adapter has let go of PC/SC. */
  close(): Promise<void>;
}

export type NfcServiceOptions = {
  hardware: NfcHardware;
  /** Part of the name of the contactless reader (`NFC_READER_MATCH`). */
  readerMatch: string;
  log: Logger;
  now?: () => Date;
  /** A card reported within this time of its reader coming up lay there already. Default `NFC_ATTACH_SETTLE_MS`. */
  attachSettleMs?: number;
};

/**
 * How long after a reader came up a card reported on it counts as one that lay there already, not as placed by a
 * person. PC/SC reports such a card within moments; a card that refuses its first connect comes half a second
 * later (`CONNECT_RETRY_MS` of the adapter). A tag really placed in this time is not taken for a placement either:
 * the safe side.
 */
export const NFC_ATTACH_SETTLE_MS = 5000;

/** How long the stop waits for a write that is under way before it lets go of the reader anyway. */
const CLOSE_WAIT_MS = 3000;

/** The state while NFC is off in the configuration. */
export function offNfcState(): NfcState {
  return { reader: { status: 'off', name: null, since: null }, tag: null, write: null, mock: false };
}

const REFUSED_409 = new Set<NfcWriteFailure>([
  'foreign',
  'locked',
  'read_only',
  'not_formatted',
  'unsupported',
  'too_small',
  'uid_mismatch',
]);

/** The error a write request ends in, with the reason as `details[0].path` (`nfc.<reason>`). */
function writeError(status: 'failed' | 'cancelled' | 'timed_out', failure: NfcWriteFailure | null): AppError {
  if (status === 'timed_out') {
    const text = (m: ApiMessages) => m.nfc.timedOut;
    return new AppError('timeout', 504, text, [{ path: 'nfc.timed_out', message: text }]);
  }
  if (status === 'cancelled') {
    const text = (m: ApiMessages) => m.nfc.cancelled;
    return new AppError('conflict', 409, text, [{ path: 'nfc.cancelled', message: text }]);
  }
  const reason = failure ?? 'io_error';
  const text = (m: ApiMessages) => m.nfc.failures[reason];
  const details = [{ path: `nfc.${reason}`, message: text }];
  return REFUSED_409.has(reason)
    ? new AppError('conflict', 409, text, details)
    : new AppError('unavailable', 503, text, details);
}

function failureOf(reason: TagErrorReason): NfcWriteFailure {
  return reason === 'invalid_record' ? 'io_error' : reason;
}

type Session = {
  reader: string;
  card: NfcCard;
  /** The card lay on the reader when the reader came up or became the one in use: nobody placed it just now. */
  alreadyOnReader: boolean;
  /** Set once the card was read; announced as `tag_placed` then. */
  tag: NfcTag | null;
  ended: boolean;
  /** Commands to this card, one after the other. */
  queue: Promise<void>;
};

type PendingWrite = {
  info: NfcWrite;
  record: OpenSpoolRecord;
  expectedUid: string | null;
  resolve: (result: NfcWriteResult) => void;
  reject: (error: AppError) => void;
  timer: NodeJS.Timeout;
};

export function createNfcService(options: NfcServiceOptions): NfcService {
  const { hardware, readerMatch, log } = options;
  const now = options.now ?? (() => new Date());
  const at = () => isoNow(now());
  const attachSettleMs = options.attachSettleMs ?? NFC_ATTACH_SETTLE_MS;

  const listeners = new Set<NfcListener>();
  /** Watched readers PC/SC reports, by their full name. */
  const readers = new Set<string>();
  /** When each of them came up (epoch ms). */
  const attachedAtMs = new Map<string, number>();
  /** The card on each watched reader. */
  const cards = new Map<string, NfcCard>();
  let available = false;
  let activeName: string | null = null;
  let reader: NfcReader = { status: 'unavailable', name: null, since: null };
  let session: Session | null = null;
  let pending: PendingWrite | null = null;
  let lastWrite: NfcWrite | null = null;
  let writeCount = 0;
  let closing = false;

  function state(): NfcState {
    return {
      reader: { ...reader },
      tag: session?.tag ? structuredClone(session.tag) : null,
      write: lastWrite ? structuredClone(lastWrite) : null,
      mock: hardware.kind === 'mock',
    };
  }

  function publish(event: NfcEvent | null) {
    if (listeners.size === 0) return;
    const current = state();
    for (const listener of listeners) {
      try {
        listener(event, current);
      } catch (err) {
        log.error('An NFC listener failed', { err });
      }
    }
  }

  function enqueue(s: Session, work: () => Promise<void>) {
    s.queue = s.queue.then(work).catch((err: unknown) => log.error('Handling the NFC tag failed', { err }));
  }

  function endSession() {
    const s = session;
    if (!s) return;
    s.ended = true;
    session = null;
    if (s.tag) {
      log.info('NFC tag removed', { kind: s.tag.kind });
      publish({ kind: 'tag_removed', at: at(), uid: s.tag.uid });
    }
  }

  function beginSession(name: string, card: NfcCard, alreadyOnReader: boolean) {
    endSession();
    const s: Session = {
      reader: name,
      card,
      alreadyOnReader,
      tag: null,
      ended: false,
      queue: Promise.resolve(),
    };
    session = s;
    enqueue(s, async () => {
      const tag = await inspectTag(card, at());
      if (s.ended) return;
      s.tag = tag;
      log.info('NFC tag placed', {
        kind: tag.kind,
        chip: tag.chip,
        writable: tag.writable,
        already_on_reader: alreadyOnReader,
      });
      publish({
        kind: 'tag_placed',
        at: at(),
        tag: structuredClone(tag),
        already_on_reader: alreadyOnReader,
      });
      await writeIfWaiting(s);
    });
  }

  function recompute() {
    const choice = available ? chooseReader([...readers]) : { status: 'unavailable' as const, name: null };
    if (choice.status === reader.status && choice.name === activeName) return;
    const before = reader.status;
    const changedReader = choice.name !== activeName;
    activeName = choice.name;
    reader = {
      status: choice.status,
      name: choice.name === null ? null : displayReaderName(choice.name),
      since: at(),
    };
    log.info('NFC reader status', { status: reader.status, reader: reader.name });
    if (changedReader) endSession();
    if (choice.status === 'connected' && before !== 'connected')
      publish({ kind: 'reader_connected', at: at() });
    else if (before === 'connected' && choice.status !== 'connected')
      publish({ kind: 'reader_disconnected', at: at() });
    else publish(null);
    const card = activeName === null ? undefined : cards.get(activeName);
    // The card was on this reader before the reader became the one in use: nobody placed it just now.
    if (changedReader && activeName !== null && card) beginSession(activeName, card, true);
  }

  function onEvent(event: NfcHardwareEvent) {
    switch (event.type) {
      case 'available':
        available = true;
        break;
      case 'unavailable':
        available = false;
        readers.clear();
        cards.clear();
        attachedAtMs.clear();
        break;
      case 'reader_attached':
        readers.add(event.reader);
        attachedAtMs.set(event.reader, now().getTime());
        break;
      case 'reader_detached':
        readers.delete(event.reader);
        cards.delete(event.reader);
        attachedAtMs.delete(event.reader);
        break;
      case 'card_inserted': {
        cards.set(event.reader, event.card);
        // Reported right after its reader came up: the card lay there already (see the header).
        const cameUpAt = attachedAtMs.get(event.reader);
        const found = cameUpAt !== undefined && now().getTime() - cameUpAt < attachSettleMs;
        if (event.reader === activeName) beginSession(event.reader, event.card, found);
        return;
      }
      case 'card_removed':
        cards.delete(event.reader);
        if (session?.reader === event.reader) endSession();
        return;
    }
    recompute();
  }

  function finish(
    write: PendingWrite,
    status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out',
    failure: NfcWriteFailure | null,
    uid: string | null,
    data?: OpenSpoolData,
  ) {
    if (pending !== write) return;
    clearTimeout(write.timer);
    pending = null;
    const finishedAt = at();
    write.info = { ...write.info, status, failure, uid, finished_at: finishedAt };
    lastWrite = write.info;
    log.info('NFC write finished', { id: write.info.id, status, failure });
    publish({ kind: 'write_finished', at: finishedAt, write: structuredClone(write.info) });
    if (status === 'succeeded' && uid !== null && data) {
      write.resolve({ uid, openspool: data, written_at: finishedAt });
    } else {
      write.reject(writeError(status === 'succeeded' ? 'failed' : status, failure));
    }
  }

  /** Writes onto the tag of the session if a request waits for one; the session's queue runs it. */
  async function writeIfWaiting(s: Session) {
    const write = pending;
    const tag = s.tag;
    if (!write || write.info.status !== 'waiting' || s.ended || !tag) return;
    // A tag that could not be read (a failed connect, a tag placed askew) says nothing about which tag it is: the
    // request waits on, until the tag is placed again or the request times out.
    if (tag.kind === 'unreadable') return;
    if (write.expectedUid !== null && tag.uid !== write.expectedUid) {
      return finish(write, 'failed', 'uid_mismatch', tag.uid);
    }
    if (!tag.writable) return finish(write, 'failed', tag.refusal ?? 'unreadable', tag.uid);

    clearTimeout(write.timer);
    write.info = { ...write.info, status: 'writing', uid: tag.uid };
    lastWrite = write.info;
    publish(null);
    try {
      const data = await writeOpenSpool(s.card, write.record);
      // What the tag holds now, for the state; the read back above already confirmed the record.
      const fresh = s.ended ? null : await inspectTag(s.card, tag.placed_at);
      if (fresh && !s.ended && fresh.kind !== 'unreadable') s.tag = fresh;
      finish(write, 'succeeded', null, tag.uid, data);
    } catch (err) {
      const failure: NfcWriteFailure = s.ended
        ? 'tag_removed'
        : err instanceof TagError
          ? failureOf(err.reason)
          : err instanceof VerifyError
            ? 'verify_failed'
            : 'io_error';
      log.warn('NFC write failed', { failure, reason: err instanceof Error ? err.message : String(err) });
      finish(write, 'failed', failure, tag.uid);
    }
  }

  async function idle() {
    let queue: Promise<void> | undefined;
    do {
      queue = session?.queue;
      await queue;
    } while (queue !== session?.queue);
  }

  return {
    state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    write(request) {
      if (closing) return Promise.reject(writeError('failed', 'stopping'));
      if (pending) return Promise.reject(conflict((m) => m.nfc.busy));
      if (reader.status !== 'connected') return Promise.reject(unavailable((m) => m.nfc.noReader));
      const record = normalizeOpenSpoolRecord(request.openspool);
      try {
        openSpoolTagBytes(record);
      } catch {
        return Promise.reject(validationError((m) => m.nfc.invalidRecord));
      }
      const timeoutMs = (request.timeout_seconds ?? DEFAULT_WRITE_TIMEOUT_SECONDS) * 1000;
      const started = now();
      writeCount += 1;
      const info: NfcWrite = {
        id: writeCount,
        status: 'waiting',
        openspool: record,
        expected_uid: request.expected_uid === undefined ? null : normalizeUid(request.expected_uid),
        uid: null,
        failure: null,
        started_at: isoNow(started),
        expires_at: isoNow(new Date(started.getTime() + timeoutMs)),
        finished_at: null,
      };
      return new Promise<NfcWriteResult>((resolve, reject) => {
        const write: PendingWrite = {
          info,
          record,
          expectedUid: info.expected_uid,
          resolve,
          reject,
          timer: setTimeout(() => {
            if (write.info.status === 'waiting') finish(write, 'timed_out', null, null);
          }, timeoutMs),
        };
        pending = write;
        lastWrite = info;
        log.info('NFC write requested', { id: info.id, timeout_s: timeoutMs / 1000 });
        publish({ kind: 'write_started', at: info.started_at, write: structuredClone(info) });
        // A tag already read is written now; one still being read is written once it has been.
        const s = session;
        if (s?.tag) enqueue(s, () => writeIfWaiting(s));
      });
    },

    cancelWrite() {
      const write = pending;
      if (!write) return { cancelled: false };
      if (write.info.status === 'writing') throw conflict((m) => m.nfc.writeInProgress);
      finish(write, 'cancelled', null, null);
      return { cancelled: true };
    },

    idle,

    start() {
      hardware.start({ onEvent, watch: (name) => isCandidateReader(name, readerMatch) });
    },

    async close() {
      closing = true;
      const write = pending;
      if (write?.info.status === 'waiting') finish(write, 'failed', 'stopping', null);
      if (pending) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          idle(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, CLOSE_WAIT_MS);
          }),
        ]);
        clearTimeout(timer);
        if (pending) finish(pending, 'failed', 'stopping', null);
      }
      endSession();
      listeners.clear();
      await hardware.stop();
    },
  };
}
