// The outbox to the app (AP-27, scope: `Outbox`): events and usage bookings wait in SQLite until the app has taken
// them, so that none is lost to an outage of the internet or a restart of the bridge, and none counts twice. No Hono.
// docs/ARCHITECTURE.md, "Outbox".
//
// "Exactly once" is at least once from here and at most once there: every entry carries a UUID made by the bridge as
// its idempotency key, it is sent again after anything that leaves its fate open (a time-out, a lost connection, a
// 5xx, a 408 or 429) with the same key, and the app ignores a key it has seen.
//
// The gate (contract 1 of the bridge → app channel, `docs/BRIDGE_APP_CHANNEL.md` of the main repository, section 3):
// nothing is delivered until `GET /api/bridge/hello` answered 200 with the bridge's contract in `contracts`. It is
// asked only while an entry waits: for the first entry after the start, and again after a delivery met 401, 403 or
// 404. An app from before the contract answers 404 on every path: without the gate it would have every entry parked on
// its first try. A closed gate parks nothing; the entries wait, and `hello` is asked again – every hour for an app
// without the channel, another contract or an answer that cannot be read; after 15 min (or once the app is reached
// again) for a refused token; with the growing delay below (or once the app is reached again) when the app could not
// be reached. With nothing waiting nothing is asked: once the last waiting entry is delivered or expired, the asking
// stops, and the next entry asks at once if the time for the next ask has passed, otherwise at that time. A request of
// the spool copy that succeeds never opens the gate: it proves that the app is there, not that it has the channel.
//
// The worker delivers one entry at a time, in the order they were made (so the entries of one print stay in their
// order), through the bridge's client of the app:
//   - after a failure that may pass, the entry waits, 2 s, 4 s, 8 s … up to 5 min for failures in a row, and the
//     entries behind it wait too;
//   - 404 parks nothing: the entry waits, and the gate closes until `hello` decides;
//   - a refusal of the entry itself (400, 413, 415 and any other 4xx but 401, 403, 404, 408 and 429) parks it with
//     its error and the app's own code and message, and the next one goes; an admin can send a parked entry again
//     (`retry`): it waits at its old place in the order with its same id, so the app still knows a repeat;
//   - 401 or 403 closes the gate (the token is wrong);
//   - an entry whose time to live runs out before it went out is marked expired and never sent – a parked one too,
//     so `parked` counts the entries that can still be sent again;
//   - when the app is reached again, the waiting entries go at once (through an open gate);
//   - at the stop of the bridge the delivery under way is cut off and its entry stays waiting: after the restart it
//     goes again with the same key.

import { randomUUID } from 'node:crypto';
import {
  APP_CHANNEL_CONTRACT,
  AppRequestError,
  type AppDelivery,
  type AppHello,
  type AppInventory,
} from '../../adapters/app/client.ts';
import type { Database } from '../../db/database.ts';
import { conflict, notFound } from '../../lib/errors.ts';
import type { Logger } from '../../lib/log.ts';
import { isoNow } from '../../lib/time.ts';
import { CHANNEL_LIMITS, resolveChannelLimits, type ChannelLimits } from '../../shared/channel.ts';
import type {
  OutboxGateReason,
  OutboxGateState,
  OutboxState,
  OutboxWorkerState,
} from '../../shared/outbox.ts';
import type { AppFailure } from '../../shared/spools.ts';
import { createOutboxStore, type OutboxAppError, type OutboxRow } from './store.ts';

/** An entry for the app. */
export type OutboxEntryInput = {
  /** What it is, for the log and `GET /api/outbox`, such as `job_event` (1 to 64 characters). */
  kind: string;
  /** The target in the app's API, such as `/api/bridge/events`. */
  path: string;
  /** Default `POST`. */
  method?: 'POST' | 'PUT';
  /** The body; stored as JSON. Never logged and never shown through the API. */
  payload: unknown;
  /** Time to live in milliseconds: not delivered by then, the entry is dropped (marked expired). */
  ttlMs?: number;
  /** The idempotency key to use, a UUID in lower case, when the caller puts it into the payload too; otherwise one is made. */
  id?: string;
};

/** What the outbox says about itself; the route puts the texts into the language of the request. */
export type OutboxStatus = {
  worker: OutboxWorkerState;
  pending: number;
  /** Of the pending entries, those of a kind held back (`held`): they wait and are not sent. */
  held: number;
  parked: number;
  expired: number;
  oldestPendingAt: string | null;
  nextAttemptAt: string | null;
  lastDeliveredAt: string | null;
  /** Whether the app speaks the bridge's contract, as its last `hello` said, and why not. */
  gate: {
    state: OutboxGateState;
    reason: OutboxGateReason | null;
    /** The HTTP status of the answer that closed it; `null` without one. */
    status: number | null;
    since: string;
    checkedAt: string | null;
    /** `null` while open and while nothing waits: `hello` is asked only for a waiting entry. */
    nextCheckAt: string | null;
    appVersion: string | null;
    contracts: number[] | null;
  };
  lastError: { code: AppFailure; status: number | null; at: string } | null;
  /**
   * Entries that could not be written since the start of the bridge, so that their change was kept without them
   * (`lost`): how many, when the last one was, and its kind. Kept in memory only; the log has a line for each run.
   */
  lost: { count: number; lastAt: string | null; lastKind: string | null };
};

export type OutboxEntryView = Pick<
  OutboxRow,
  | 'id'
  | 'kind'
  | 'method'
  | 'path'
  | 'state'
  | 'created_at'
  | 'expires_at'
  | 'attempts'
  | 'last_attempt_at'
  | 'delivered_at'
  | 'last_error'
  | 'last_status'
> & {
  next_attempt_at: string | null;
  /** The app's own error of the last failed try, as it sent it; `null` without one. */
  app_error: OutboxAppError | null;
};

export interface Outbox {
  /**
   * Adds an entry and returns its id. Synchronous and without a transaction of its own: call it inside the
   * transaction of the change it reports, so that both are kept or neither. The worker looks once that is over.
   */
  enqueue(input: OutboxEntryInput): string;
  /** Begins delivering, with what waited from before a restart. */
  start(): void;
  /** Stops cleanly: cuts off the delivery under way, whose entry stays waiting. */
  stop(): Promise<void>;
  /**
   * A sender outside the outbox wants the gate (the progress snapshots, which are never queued): with nothing
   * waiting, `hello` is asked once as if an entry waited – at once while unchecked or when the time of the next ask
   * has passed, otherwise not now. It never opens the gate itself.
   */
  askGate(): void;
  /**
   * Another request of the bridge reached the app: waiting entries go now (through an open gate), and a gate closed
   * because the app could not be reached or refused the token asks `hello` again. It never opens the gate itself.
   */
  appReachable(): void;
  /**
   * A sender could not write its entry (the job events: a change kept without its event). Counted for `status()`;
   * the sender logs it.
   */
  lost(kind: string): void;
  /** Tells `listener` whenever the gate opens after it was unchecked or closed; returns the unsubscribe. */
  onGateOpened(listener: () => void): () => void;
  /**
   * The limits in force for the app now: its `hello`'s where valid, the contract's constants after a closed gate and
   * until the next `hello` (and for an app that sends none).
   */
  limits(): ChannelLimits;
  status(): OutboxStatus;
  /**
   * Sends a parked entry again: it waits at its old place in the order, due at once, with its same id as the
   * idempotency key. Throws 404 for an unknown id and 409 for an entry that is not parked – waiting, delivered, or
   * expired (a parked one whose time to live has run out is marked expired here).
   */
  retry(id: string): OutboxEntryView;
  /**
   * An admin drops a parked entry on purpose (the usage booking nobody will send again): it is deleted for good.
   * Throws 404 for an unknown id and 409 for an entry that is not parked – waiting, delivered or expired (a parked
   * one whose time to live has run out is marked expired here, and refused as such). Logs the id and the kind, never
   * the payload.
   */
  drop(id: string): void;
  /** Newest first. */
  list(options: { state?: OutboxState; limit: number }): OutboxEntryView[];
}

export type OutboxOptions = {
  db: Database;
  log: Logger;
  /** `null`: the app access is off; entries are kept and wait, and nothing is delivered. */
  delivery: AppDelivery | null;
  now?: () => Date;
  /** The first wait after a failure that may pass; doubled for each further one. Default 2 s. */
  retryBaseMs?: number;
  /** The longest wait. Default 5 min. */
  retryMaxMs?: number;
  /** How long the gate stays closed for a refused token before `hello` is asked again. Default 15 min. */
  pauseRetryMs?: number;
  /**
   * How long the gate stays closed for an app without the channel, another contract or an unreadable `hello` before
   * it is asked again. Default 1 h.
   */
  helloRecheckMs?: number;
  /**
   * Told after an entry was delivered, with the app's answer (`null` for a 2xx without a body the bridge can read):
   * the usage bookings read the result per booking. It never changes the entry's fate; one that throws is logged.
   */
  onDelivered?: (entry: { id: string; kind: string; path: string }, answer: unknown) => void;
  /**
   * Kinds of entries held back: they stay waiting – neither sent nor parked nor dropped – and the others go past
   * them; they go once a start no longer holds them. The bookings while `APP_SEND_BOOKINGS` is off: the switch is the
   * brake against a double deduction, also for the bookings that waited from before.
   */
  held?: readonly string[];
};

/** The kind of a usage booking (`services/channel/bookings.ts`). */
export const BOOKING_OUTBOX_KIND = 'booking';
/**
 * Kinds whose parked entries the prune never deletes by age: a booking nobody sent again is filament never deducted,
 * so it stays until an admin sends it again (`retry`) or drops it (`drop`).
 */
const KEEP_PARKED_KINDS: readonly string[] = [BOOKING_OUTBOX_KIND];

/** Delivered entries are kept this long, parked and expired ones this long, for a look afterwards. */
const KEEP_DELIVERED_MS = 7 * 24 * 3600_000;
const KEEP_DROPPED_MS = 30 * 24 * 3600_000;
const PRUNE_EVERY_MS = 3600_000;
/** A UUID in lower case, as `randomUUID` makes it. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** More than this between the app's clock (`hello.now`) and the bridge's is worth a warning (contract, section 3). */
const CLOCK_SKEW_MS = 5 * 60_000;
/** A closed gate for these reasons asks `hello` again when another request reaches the app; the rest wait the hour. */
const RECHECK_WHEN_REACHED: ReadonlySet<OutboxGateReason> = new Set([
  'unreachable',
  'unauthorized',
  'forbidden',
]);

type Outcome =
  | { kind: 'delivered' }
  | { kind: 'aborted' }
  | { kind: 'retry' | 'park'; code: AppFailure; status: number | null }
  /** 404: the app may not have the channel (any more); `hello` decides, the entry waits. */
  | { kind: 'gate'; status: number | null }
  | { kind: 'pause'; code: 'unauthorized' | 'forbidden'; status: number | null };

/** What a failed delivery means for the entry. */
function outcomeOf(error: unknown): Outcome {
  if (!(error instanceof AppRequestError)) return { kind: 'retry', code: 'network', status: null };
  const { failure, status } = error;
  switch (failure) {
    case 'aborted':
      return { kind: 'aborted' };
    case 'unauthorized':
    case 'forbidden':
      return { kind: 'pause', code: failure, status };
    case 'not_found':
      return { kind: 'gate', status };
    case 'network':
    case 'timeout':
    case 'server_error':
    case 'invalid_response':
      return { kind: 'retry', code: failure, status };
    default:
      // 408 and 429 pass with time; any other 4xx (400, 413, 415, …) is the entry's own and stays a refusal.
      return status === 408 || status === 429
        ? { kind: 'retry', code: failure, status }
        : { kind: 'park', code: failure, status };
  }
}

/** The longest message of the app the outbox keeps (migration 0010). */
const APP_MESSAGE_CHARS = 500;

/** The app's own error of a failed try, trimmed for the database; never a header or a payload. */
function appErrorOf(error: unknown): OutboxAppError | null {
  if (!(error instanceof AppRequestError) || !error.appError) return null;
  const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const code = clean(error.appError.code).slice(0, 64);
  const message = Array.from(clean(error.appError.message)).slice(0, APP_MESSAGE_CHARS).join('');
  return code === '' ? null : { code, message };
}

/** An entry as the API shows it. */
function viewOf(row: OutboxRow): OutboxEntryView {
  return {
    id: row.id,
    kind: row.kind,
    method: row.method,
    path: row.path,
    state: row.state,
    created_at: row.created_at,
    expires_at: row.expires_at,
    attempts: row.attempts,
    next_attempt_at: row.state === 'pending' ? row.next_attempt_at : null,
    last_attempt_at: row.last_attempt_at,
    delivered_at: row.delivered_at,
    last_error: row.last_error,
    last_status: row.last_status,
    app_error:
      row.app_error_code === null ? null : { code: row.app_error_code, message: row.app_error_message ?? '' },
  };
}

/** A time as the database holds it (to the second), rounded up so that an entry is never tried early. */
function isoCeil(ms: number): string {
  return isoNow(new Date(Math.ceil(ms / 1000) * 1000));
}

export function createOutbox(options: OutboxOptions): Outbox {
  const { db, log, delivery } = options;
  const now = options.now ?? (() => new Date());
  const retryBaseMs = options.retryBaseMs ?? 2_000;
  const retryMaxMs = options.retryMaxMs ?? 300_000;
  const pauseRetryMs = options.pauseRetryMs ?? 900_000;
  const helloRecheckMs = options.helloRecheckMs ?? 3_600_000;
  const held = options.held ?? [];
  const store = createOutboxStore(db);
  const abort = new AbortController();

  let started = false;
  let stopped = false;
  let delivering = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  /** A wake-up came while a round ran: one more round afterwards. */
  let again = false;
  /** `hello` is under way. */
  let checking = false;
  /** `askGate` was called: the next round asks `hello` even with nothing waiting. */
  let gateAsked = false;
  /** The gate; `nextCheckAt` `null`: ask `hello` at the next round. Times in milliseconds. */
  let gate = {
    state: 'unchecked' as OutboxGateState,
    reason: null as OutboxGateReason | null,
    status: null as number | null,
    since: now().getTime(),
    checkedAt: null as number | null,
    nextCheckAt: null as number | null,
    appVersion: null as string | null,
    contracts: null as number[] | null,
  };
  /** The limits in force: the contract's until a `hello` opens the gate, the app's from then until the gate closes. */
  let limits: ChannelLimits = { ...CHANNEL_LIMITS };
  /** The invalid fields of the last `hello` that was logged, so that a repeat is not logged again. */
  let warnedLimits = '';
  /** The failure code of the current row of failures, so that it is logged once. */
  let failingWith: AppFailure | null = null;
  /**
   * Failures in a row that may pass: the wait grows with them, and starts again from 2 s once the app answers or is
   * reached again – an entry that waited out a long outage is not held back for minutes after it.
   */
  let streak = 0;
  let prunedAt = -Infinity;
  /** Entries a sender could not write since the start (`lost`). */
  let lost: OutboxStatus['lost'] = { count: 0, lastAt: null, lastKind: null };
  const gateListeners = new Set<() => void>();

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  function schedule(ms: number): void {
    clearTimer();
    timer = setTimeout(wake, Math.max(0, ms));
    timer.unref();
  }

  function wake(): void {
    if (!started || stopped || !delivery) return;
    if (running) {
      again = true;
      return;
    }
    clearTimer();
    again = false;
    running = pump()
      .catch((error: unknown) => {
        // A fault of the database or a bug: logged, and the next wake-up tries again.
        log.error('The outbox stopped a round', { err: error });
        schedule(retryMaxMs);
      })
      .finally(() => {
        running = null;
        if (again) wake();
      });
  }

  function prune(at: number): void {
    if (at - prunedAt < PRUNE_EVERY_MS) return;
    prunedAt = at;
    const removed = store.prune(
      isoNow(new Date(at - KEEP_DELIVERED_MS)),
      isoNow(new Date(at - KEEP_DROPPED_MS)),
      KEEP_PARKED_KINDS,
    );
    if (removed > 0) log.debug('Old outbox entries removed', { removed });
  }

  /** A function, so that a check after `await checkGate()` reads the gate as that call left it. */
  const gateOpen = () => gate.state === 'open';

  /** The wait after `streak` failures in a row that may pass. */
  const backoff = () => Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(streak - 1, 30));

  function closeGate(reason: OutboxGateReason, status: number | null, at: number, nextCheckAt: number): void {
    const changed = gate.state !== 'closed' || gate.reason !== reason;
    gate = { ...gate, state: 'closed', reason, status, since: changed ? at : gate.since, nextCheckAt };
    // A connection that is gone takes its limits with it: the contract's stand until the next hello.
    limits = { ...CHANNEL_LIMITS };
    if (changed) {
      log.warn('The outbox holds its entries back until the app’s hello says otherwise', {
        reason,
        status,
        next_check_at: isoNow(new Date(nextCheckAt)),
      });
    }
  }

  function openGate(hello: AppHello, at: number): void {
    const changed = gate.state !== 'open';
    gate = {
      state: 'open',
      reason: null,
      status: null,
      since: changed ? at : gate.since,
      checkedAt: at,
      nextCheckAt: null,
      appVersion: hello.app_version ?? null,
      contracts: hello.contracts,
    };
    const resolved = resolveChannelLimits(hello.limits);
    limits = resolved.limits;
    const invalid = resolved.invalid.join(',');
    if (invalid !== warnedLimits) {
      warnedLimits = invalid;
      if (invalid !== '')
        log.warn(
          'The app’s hello has limits that are missing or out of range; the contract’s stand for them',
          {
            fields: resolved.invalid,
          },
        );
    }
    if (changed) {
      log.info('The app speaks the bridge’s contract; the outbox delivers', {
        contract: APP_CHANNEL_CONTRACT,
        app_version: gate.appVersion,
      });
      for (const listener of [...gateListeners]) {
        try {
          listener();
        } catch (error) {
          log.error('A listener of the outbox’s gate failed', { err: error });
        }
      }
    }
    const appNow = hello.now === undefined ? NaN : Date.parse(hello.now);
    if (Number.isFinite(appNow) && Math.abs(appNow - at) > CLOCK_SKEW_MS)
      log.warn('The app’s clock and the bridge’s differ by more than 5 minutes', { app_now: hello.now });
  }

  /** Asks `hello` and opens or closes the gate by its answer. Nothing is parked here. */
  async function checkGate(): Promise<void> {
    let hello: AppHello | null = null;
    let error: unknown = null;
    checking = true;
    try {
      hello = await (delivery as AppDelivery).hello({ signal: abort.signal });
    } catch (caught) {
      error = caught;
    } finally {
      checking = false;
    }
    if (stopped) return;
    const at = now().getTime();
    gate.checkedAt = at;
    if (hello) {
      if (hello.contracts.includes(APP_CHANNEL_CONTRACT)) return openGate(hello, at);
      gate.appVersion = hello.app_version ?? null;
      gate.contracts = hello.contracts;
      return closeGate('contract', 200, at, at + helloRecheckMs);
    }
    const failure = error instanceof AppRequestError ? error : null;
    const status = failure?.status ?? null;
    if (failure?.failure === 'aborted') return;
    if (failure?.failure === 'unauthorized' || failure?.failure === 'forbidden')
      return closeGate(failure.failure, status, at, at + pauseRetryMs);
    if (failure?.failure === 'not_found') return closeGate('no_endpoints', status, at, at + helloRecheckMs);
    const passes =
      !failure ||
      ['network', 'timeout', 'server_error'].includes(failure.failure) ||
      status === 408 ||
      status === 429 ||
      (failure.failure === 'invalid_response' && (status === null || status >= 300));
    if (passes) {
      streak += 1;
      return closeGate('unreachable', status, at, at + backoff());
    }
    // A 200 that is not the contract's shape, or another 4xx: not this contract's app.
    closeGate('invalid_answer', status, at, at + helloRecheckMs);
  }

  async function pump(): Promise<void> {
    while (!stopped && delivery) {
      const at = now().getTime();
      prune(at);
      const expired = store.expire(isoNow(new Date(at)));
      if (expired > 0) log.info('Outbox entries expired before they could be delivered', { expired });
      // Nothing waits and nobody asked for the gate: no `hello` and no timer; the gate stays as it is, and the next
      // entry wakes the worker.
      const head = store.head(held);
      const asked = gateAsked && !gateOpen();
      gateAsked = false;
      if (!head && !asked) return;
      /** Looks again at `due`, or earlier when a time to live runs out before. */
      const wakeAt = (due: number): void => {
        const expiry = store.nextExpiry();
        schedule((expiry === null ? due : Math.min(due, Date.parse(expiry))) - at);
      };
      if (!gateOpen()) {
        // A closed gate keeps the time of its next ask; one that has passed is asked at once.
        if (gate.nextCheckAt !== null && at < gate.nextCheckAt)
          return head ? wakeAt(gate.nextCheckAt) : undefined;
        await checkGate();
        // Cut off by the stop: nothing more this round.
        if (!gateOpen() && (gate.nextCheckAt === null || stopped)) return;
        continue;
      }

      if (!head) return;
      const due = Date.parse(head.next_attempt_at);
      if (due > at) return wakeAt(due);
      await deliverOne(head);
    }
  }

  async function deliverOne(entry: OutboxRow): Promise<void> {
    let outcome: Outcome;
    let appError: OutboxAppError | null = null;
    let answer: unknown = null;
    delivering = true;
    try {
      answer = await (delivery as AppDelivery).deliver(
        {
          method: entry.method,
          path: entry.path,
          body: JSON.parse(entry.payload_json) as unknown,
          idempotencyKey: entry.id,
        },
        { signal: abort.signal },
      );
      outcome = { kind: 'delivered' };
    } catch (error) {
      outcome = outcomeOf(error);
      appError = appErrorOf(error);
    } finally {
      delivering = false;
    }
    // Cut off by the stop: it stays waiting and goes again with the same key after the restart.
    if (stopped || outcome.kind === 'aborted') return;

    const at = now();
    const fields = { entry: entry.id, kind: entry.kind };
    switch (outcome.kind) {
      case 'delivered':
        streak = 0;
        store.delivered(entry.id, isoNow(at));
        if (failingWith) log.info('The outbox reaches the app again', { ...fields, after: failingWith });
        failingWith = null;
        log.debug('Outbox entry delivered', { ...fields, attempts: entry.attempts + 1 });
        try {
          options.onDelivered?.({ id: entry.id, kind: entry.kind, path: entry.path }, answer);
        } catch (error) {
          log.error('The answer to a delivered outbox entry could not be taken', { ...fields, err: error });
        }
        return;
      case 'park':
        streak = 0;
        store.failed(entry.id, isoNow(at), outcome.code, outcome.status, null, appError);
        log.warn('The app refused an outbox entry; it is parked', {
          ...fields,
          failure: outcome.code,
          status: outcome.status,
        });
        return;
      case 'pause':
        // Due again as soon as `hello` opens the gate.
        store.failed(entry.id, isoNow(at), outcome.code, outcome.status, isoNow(at), appError);
        closeGate(outcome.code, outcome.status, at.getTime(), at.getTime() + pauseRetryMs);
        return;
      case 'gate':
        // Never parked: the app may be one from before the contract (a rollback, another APP_URL). The entry waits
        // its delay, and `hello` is asked at once and decides.
        streak += 1;
        store.failed(
          entry.id,
          isoNow(at),
          'not_found',
          outcome.status,
          isoCeil(at.getTime() + backoff()),
          appError,
        );
        closeGate('no_endpoints', outcome.status, at.getTime(), at.getTime());
        return;
      case 'retry': {
        const attempts = entry.attempts + 1;
        streak += 1;
        const wait = backoff();
        store.failed(
          entry.id,
          isoNow(at),
          outcome.code,
          outcome.status,
          isoCeil(at.getTime() + wait),
          appError,
        );
        if (failingWith !== outcome.code) {
          log.warn('An outbox entry could not be delivered; it waits and goes again', {
            ...fields,
            failure: outcome.code,
            status: outcome.status,
            attempts,
          });
        }
        failingWith = outcome.code;
        return;
      }
    }
  }

  return {
    enqueue(input) {
      const id = input.id ?? randomUUID();
      if (!UUID.test(id)) throw new Error('An outbox entry needs a UUID in lower case as its id');
      if (!input.path.startsWith('/api/')) throw new Error('An outbox entry targets a path of the app’s API');
      const at = now();
      const created = isoNow(at);
      store.insert({
        id,
        kind: input.kind,
        method: input.method ?? 'POST',
        path: input.path,
        payload_json: JSON.stringify(input.payload ?? null),
        created_at: created,
        expires_at: input.ttlMs === undefined ? null : isoCeil(at.getTime() + input.ttlMs),
        next_attempt_at: created,
      });
      // After the caller's transaction: it is synchronous, so it is over by the time the timer fires.
      if (started && !stopped && delivery) setTimeout(wake, 0).unref();
      return id;
    },

    start() {
      if (started || stopped) return;
      started = true;
      const { pending } = store.counts();
      if (pending > 0)
        log.info('Outbox entries wait from before', { pending, delivering: delivery !== null });
      wake();
    },

    askGate() {
      if (!started || stopped || !delivery || gateOpen()) return;
      gateAsked = true;
      wake();
    },

    async stop() {
      stopped = true;
      clearTimer();
      abort.abort();
      await running;
    },

    appReachable() {
      if (!started || stopped || !delivery) return;
      streak = 0;
      // The app is there and takes the token for its spools; whether it has the channel, only `hello` says.
      if (gate.state === 'closed' && gate.reason !== null && RECHECK_WHEN_REACHED.has(gate.reason))
        gate.nextCheckAt = now().getTime();
      try {
        store.dueNow(isoNow(now()));
      } catch (error) {
        // The entries then go at their own time; the caller's request to the app stays as it was.
        log.error('The outbox could not make its waiting entries due', { err: error });
      }
      wake();
    },

    lost(kind) {
      lost = { count: lost.count + 1, lastAt: isoNow(now()), lastKind: kind };
    },

    limits: () => limits,
    onGateOpened(listener) {
      gateListeners.add(listener);
      return () => {
        gateListeners.delete(listener);
      };
    },

    status() {
      // A parked entry past its time to live is expired now, not after the worker's next round.
      store.expireParked(isoNow(now()));
      const counts = store.counts();
      const head = store.head(held);
      const heldBack = store.heldCount(held);
      // What waits to be sent: the held entries do not.
      const waiting = counts.pending - heldBack;
      const worker: OutboxWorkerState = !delivery
        ? 'off'
        : stopped
          ? 'stopped'
          : checking || (gate.state === 'unchecked' && waiting > 0)
            ? 'checking'
            : delivering
              ? 'delivering'
              : gate.state === 'closed'
                ? 'paused'
                : waiting > 0
                  ? 'waiting'
                  : 'idle';
      const iso = (ms: number | null) => (ms === null ? null : isoNow(new Date(ms)));
      return {
        worker,
        pending: counts.pending,
        held: heldBack,
        parked: counts.parked,
        expired: counts.expired,
        oldestPendingAt: store.oldestPendingAt(),
        nextAttemptAt: head?.next_attempt_at ?? null,
        lastDeliveredAt: store.lastDeliveredAt(),
        gate: {
          state: gate.state,
          reason: gate.reason,
          status: gate.status,
          since: isoNow(new Date(gate.since)),
          checkedAt: iso(gate.checkedAt),
          // Asked only while entries wait.
          nextCheckAt: gate.state === 'open' || waiting === 0 ? null : iso(gate.nextCheckAt),
          appVersion: gate.appVersion,
          contracts: gate.contracts,
        },
        lastError:
          head?.last_error && head.last_attempt_at
            ? { code: head.last_error, status: head.last_status, at: head.last_attempt_at }
            : null,
        lost: { ...lost },
      };
    },

    retry(id) {
      const at = isoNow(now());
      if (!store.retry(id, at)) {
        const row = store.byId(id);
        if (!row) throw notFound((m) => m.outbox.unknownEntry(id));
        // Parked, but its time to live has run out: it is never sent any more. Only this entry is marked: the
        // waiting ones are the worker's (one may be under delivery right now).
        if (row.state === 'parked') store.expireEntry(id, at);
        const state = row.state === 'parked' ? 'expired' : row.state;
        throw conflict((m) => m.outbox.notParked[state]);
      }
      const row = store.byId(id) as OutboxRow;
      log.info('An admin sends a parked outbox entry again', { entry: id, kind: row.kind });
      if (started && !stopped && delivery) setTimeout(wake, 0).unref();
      return viewOf(row);
    },

    drop(id) {
      // A parked entry past its time to live is expired already, as the list shows it.
      store.expireEntry(id, isoNow(now()));
      const row = store.byId(id);
      if (!row) throw notFound((m) => m.outbox.unknownEntry(id));
      if (row.state !== 'parked') {
        const state = row.state;
        throw conflict((m) => m.outbox.notDroppable[state]);
      }
      store.dropParked(id);
      log.info('An admin drops a parked outbox entry', { entry: id, kind: row.kind });
    },

    list({ state, limit }) {
      store.expireParked(isoNow(now()));
      return store.list(limit, state).map(viewOf);
    },
  };
}

/**
 * Wraps the app's inventory so that every request of it that succeeds tells the outbox that the app is reachable:
 * the spool refresh every few minutes, a create, a link. So waiting entries go as soon as the access is back. The
 * signal never changes the request's answer: a create the app took must not look failed (a person would create the
 * spool twice), so a failure of the signal is logged and the app's answer passed on.
 */
export function signalReachable(inventory: AppInventory, reachable: () => void, log: Logger): AppInventory {
  const after = async <T>(call: Promise<T>): Promise<T> => {
    const result = await call;
    try {
      reachable();
    } catch (error) {
      log.error('Telling the outbox that the app is reachable failed', { err: error });
    }
    return result;
  };
  return {
    listFilaments: (callOptions) => after(inventory.listFilaments(callOptions)),
    getItem: (id, callOptions) => after(inventory.getItem(id, callOptions)),
    createItem: (body, callOptions) => after(inventory.createItem(body, callOptions)),
    setSpoolFields: (id, fields, callOptions) => after(inventory.setSpoolFields(id, fields, callOptions)),
  };
}
