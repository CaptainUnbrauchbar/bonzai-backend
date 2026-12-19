// A fake of the app's inventory in memory, for `MOCK_HARDWARE=true` without `APP_URL` and for tests: the bridge's
// app access runs without the internet. It follows the app's rules as far as the bridge depends on them – filament
// items only, the name built from material, variant and colour, the quantity from the empty and gross weight, the
// key-only route that changes only the spool fields sent (app v1.8.1; it can play an older app without it), and 409
// for an `nfc_uid` or `bambu_tray_uuid` another item has.
//
// Its generic receiver takes the outbox's deliveries (AP-27) on any path, as the app's intake for the bridge will:
// an entry counts once per idempotency key, a repeat of the key is recognised and has no second effect. It can be
// told to fail, time out, refuse or hang for the next deliveries. It answers `GET /api/bridge/hello` by contract 1,
// and can play an app without the channel (404 on `hello` and on every delivery) or one of another contract.
// With `checkChannel` it refuses a job event or a booking that does not fit contract 1 with 400, as the app does, and it
// keeps the progress snapshots of the requests (`PUT /api/bridge/requests/{id}/progress`), the latest per request.
// Bookings it answers like the app (`answerOf`): taken off its spools, `unassigned` or `spool_missing`.

import { isoNow } from '../../lib/time.ts';
import type { AppFailure } from '../../shared/spools.ts';
import {
  APP_CHANNEL_CONTRACT,
  AppRequestError,
  type AppDelivery,
  type AppHello,
  type AppDeliveryRequest,
  type AppInventory,
  type AppItem,
  type AppItemCreate,
  type AppSpoolFields,
  type AttributeValue,
  type CallOptions,
} from './client.ts';
import {
  BOOKINGS_PATH,
  BookingsBodySchema,
  EVENTS_PATH,
  EventsBodySchema,
  ProgressBodySchema,
  type ProgressAnswer,
  type ProgressBody,
} from '../../shared/channel.ts';

/** Unique per item in the app (AP-32); the fake refuses a second item with the same value, as the app does. */
const UNIQUE_KEYS = ['nfc_uid', 'bambu_tray_uuid'] as const;

export type SeedItem = Pick<AppItem, 'name' | 'quantity' | 'attributes'> & {
  /** The OrcaSlicer preset of the item's category in the app (derived there); none when left out. */
  slicer_preset?: string | null;
};

/**
 * The spools the fake starts with: one original Bambu spool, one with a tag, one without either; the first two with
 * the OrcaSlicer preset of their category, the third without one.
 */
export const FAKE_APP_SPOOLS: readonly SeedItem[] = [
  {
    name: 'PLA Basic White',
    quantity: 800,
    attributes: {
      material: 'PLA',
      zusatz: 'Basic',
      hersteller: 'Bambu Lab',
      farbe_name: 'White',
      farbe_hex: '#FFFFFF',
      durchmesser_mm: 1.75,
      temp_duese: '190–230',
      temp_bett: '45–65',
      nenngewicht_g: 1000,
      leergewicht_g: 256,
      bruttogewicht_g: 1056,
      bambu_tray_uuid: '0123456789ABCDEF0123456789ABCDEF',
      tray_info_idx: 'GFA00',
    },
    slicer_preset: 'Bambu PLA Basic @BBL P2S',
  },
  {
    name: 'PETG Black',
    quantity: 930,
    attributes: {
      material: 'PETG',
      hersteller: 'eSUN',
      farbe_name: 'Black',
      farbe_hex: '#1A1A1A',
      durchmesser_mm: 1.75,
      temp_duese: '230–250',
      temp_bett: '70–80',
      nenngewicht_g: 1000,
      nfc_uid: '04A1B2C3D4E5F6',
      tray_info_idx: 'GFG99',
    },
    slicer_preset: 'eSUN PETG @BBL P2S',
  },
  {
    name: 'PLA Matte Grey',
    quantity: 1000,
    attributes: {
      material: 'PLA',
      zusatz: 'Matte',
      hersteller: 'Polymaker',
      farbe_name: 'Grey',
      farbe_hex: '#8E9089',
      durchmesser_mm: 1.75,
      temp_duese: '190–220',
      nenngewicht_g: 1000,
    },
  },
];

/** How the fake answers one delivery. */
export type FakeDeliveryOutcome =
  /** Takes it: the default. */
  | 'accept'
  /** Takes it, but the answer is lost on the way back: the bridge sees a time-out. */
  | 'accept_then_timeout'
  /** The request never reaches the app's intake: a time-out. */
  | 'timeout'
  /** The connection fails. */
  | 'network'
  /** Takes nothing and answers only when the bridge gives up (aborts). */
  | 'hang'
  | 'server_error'
  /** 429 */
  | 'too_many_requests'
  /** 408 */
  | 'request_timeout'
  | 'unauthorized'
  | 'forbidden'
  /** 400: a permanent refusal. */
  | 'rejected'
  /** 413 */
  | 'payload_too_large'
  /** 415 */
  | 'unsupported_media_type'
  /** 404 for this one delivery (`setHello('no_endpoints')` plays an app without the channel). */
  | 'not_found';

/** An entry the fake took, once per idempotency key. */
export type FakeReceipt = {
  id: string;
  method: AppDeliveryRequest['method'];
  path: string;
  body: unknown;
  /** How often the key arrived and was taken; every one after the first had no effect. */
  receipts: number;
};

/**
 * What the fake's `hello` says: `ok` (contract 1), `no_endpoints` (an app from before the contract: 404 on `hello`
 * and on every delivery), `other_contract` (it speaks only contract 2) or `invalid` (a 200 the bridge cannot read).
 */
export type FakeHelloMode = 'ok' | 'no_endpoints' | 'other_contract' | 'invalid';

export type FakeAppControls = {
  /** Every call fails this way until cleared with `null`. */
  setFailure(failure: AppFailure | null): void;
  /** How the fake answers `hello` (and, for `no_endpoints`, every delivery) from now on. Default `ok`. */
  setHello(mode: FakeHelloMode): void;
  /**
   * What `limits` of the fake's `hello` holds from now on, as the app would send it: any value, `undefined` leaves the
   * field out (an app from before the limits). Default the contract's own.
   */
  setHelloLimits(limits: unknown): void;
  /** How often `hello` was asked. */
  helloCalls(): number;
  /** `false`: plays an app older than v1.8.1, without the key-only route for spool fields (404). Default `true`. */
  setSpoolFieldsRoute(available: boolean): void;
  /**
   * Sets the OrcaSlicer preset of an item as the app derives it from the item's category: as there, the item's
   * `updated_at` stays.
   */
  setSlicerPreset(id: number, name: string | null): void;
  /** `false`: plays an app without the derived `slicer_preset` (v1.9.0 and older): the field is absent. Default `true`. */
  setSlicerPresetField(available: boolean): void;
  /** The next deliveries are answered so, one each, in order; afterwards they are taken. */
  queueDeliveryOutcomes(...outcomes: FakeDeliveryOutcome[]): void;
  /** The entries taken, each once, in the order the fake took them. */
  received(): FakeReceipt[];
  /** Every delivery that arrived, repeats and refusals included: its key and how it was answered. */
  deliveryAttempts(): { id: string; outcome: FakeDeliveryOutcome | AppFailure }[];
  /** The most deliveries that were under way at the same time. */
  maxConcurrentDeliveries(): number;
  /** The items as the fake holds them. */
  items(): AppItem[];
  /** Changes an item as a person in the app would (for tests of a refresh). */
  edit(id: number, change: Partial<Pick<AppItem, 'name' | 'quantity' | 'attributes'>>): void;
  /** Deletes an item as a person in the app would. */
  remove(id: number): void;
  /** Every progress snapshot that arrived and was answered, in order, with its request. */
  progress(): { requestId: number; body: ProgressBody; answer: ProgressAnswer | AppFailure }[];
  /** The next snapshots are answered so, one each: a failure code (`not_found`: no such 3D request), else stored. */
  queueProgressOutcomes(...outcomes: (AppFailure | 'stored')[]): void;
};

/** A snapshot is older than the stored one of its request: not stored (contract, section 6). */
const olderThan = (body: ProgressBody, stored: ProgressBody | undefined) =>
  stored !== undefined && Date.parse(body.captured_at) < Date.parse(stored.captured_at);

function numberOf(value: AttributeValue | undefined): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    return Number(value);
  return undefined;
}

/** Bambu's generic filament IDs, as defaults of the fake's `filament_id`. */
const MATERIAL_DEFAULTS: Record<string, string> = { PLA: 'GFL99', PETG: 'GFG99', ABS: 'GFB99', TPU: 'GFU99' };

const STATUS: Partial<Record<AppFailure, number>> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rejected: 400,
  server_error: 503,
};

/** The answers of the receiver that refuse a delivery: status and failure as the client would report them. */
const REFUSALS: Partial<Record<FakeDeliveryOutcome, { failure: AppFailure; status: number }>> = {
  server_error: { failure: 'server_error', status: 503 },
  too_many_requests: { failure: 'rejected', status: 429 },
  request_timeout: { failure: 'rejected', status: 408 },
  unauthorized: { failure: 'unauthorized', status: 401 },
  forbidden: { failure: 'forbidden', status: 403 },
  rejected: { failure: 'rejected', status: 400 },
  payload_too_large: { failure: 'rejected', status: 413 },
  unsupported_media_type: { failure: 'rejected', status: 415 },
  not_found: { failure: 'not_found', status: 404 },
};

/** Waits until the caller aborts, then fails as the client does. */
function hangUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(new AppRequestError('aborted'));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export function createFakeApp(
  options: {
    items?: readonly SeedItem[];
    now?: () => Date;
    /** Refuses a body of `POST /api/bridge/events` or `…/bookings` that does not fit contract 1 (400), as the app does. */
    checkChannel?: boolean;
  } = {},
): {
  inventory: AppInventory;
  delivery: AppDelivery;
  controls: FakeAppControls;
} {
  const now = options.now ?? (() => new Date());
  const items = new Map<number, AppItem>();
  let nextId = 1;
  let failure: AppFailure | null = null;
  const outcomes: FakeDeliveryOutcome[] = [];
  const receipts = new Map<string, FakeReceipt>();
  const attempts: { id: string; outcome: FakeDeliveryOutcome | AppFailure }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let helloMode: FakeHelloMode = 'ok';
  let helloCount = 0;
  let helloLimits: unknown = {
    events_per_call: 5,
    bookings_per_call: 10,
    body_bytes: 65536,
    progress_interval_seconds: 30,
    progress_stale_seconds: 120,
  };
  let spoolFieldsRoute = true;
  let slicerPresetField = true;
  /** The OrcaSlicer preset per item, as the app derives it from the category. */
  const presets = new Map<number, string | null>();
  const noEndpoint = () =>
    new AppRequestError('not_found', 404, { code: 'not_found', message: 'Unknown path.' });
  const snapshots: { requestId: number; body: ProgressBody; answer: ProgressAnswer | AppFailure }[] = [];
  const storedProgress = new Map<number, ProgressBody>();
  const progressOutcomes: (AppFailure | 'stored')[] = [];

  // The app's read-only `filament_id` (AP-32): the spool's own, otherwise a default of its material. And its
  // read-only `slicer_preset`, the preset of the item's category (absent from an app without it).
  const clone = (item: AppItem): AppItem => {
    const own = item.attributes.tray_info_idx;
    const material = String(item.attributes.material ?? '').toUpperCase();
    const filamentId = typeof own === 'string' ? own : (MATERIAL_DEFAULTS[material] ?? null);
    const derived = slicerPresetField ? { slicer_preset: presets.get(item.id) ?? null } : {};
    return { ...item, attributes: { ...item.attributes }, filament_id: filamentId, ...derived };
  };

  function add(seed: SeedItem): AppItem {
    const stamp = isoNow(now());
    const item: AppItem = {
      id: nextId++,
      item_type: 'filament',
      name: seed.name,
      category: 'Filament',
      quantity: seed.quantity,
      unit: 'g',
      attributes: { ...seed.attributes },
      created_at: stamp,
      updated_at: stamp,
    };
    items.set(item.id, item);
    presets.set(item.id, seed.slicer_preset ?? null);
    return item;
  }
  for (const seed of options.items ?? FAKE_APP_SPOOLS) add(seed);

  function check(): void {
    if (!failure) return;
    const status = STATUS[failure] ?? null;
    throw new AppRequestError(
      failure,
      status,
      status ? { code: failure, message: `The fake app answers ${failure}.` } : null,
    );
  }

  function found(id: number): AppItem {
    const item = items.get(id);
    if (!item)
      throw new AppRequestError('not_found', 404, {
        code: 'not_found',
        message: `Item #${id} was not found.`,
      });
    return item;
  }

  function checkUnique(attributes: Record<string, AttributeValue>, self: number | null): void {
    for (const key of UNIQUE_KEYS) {
      const value = attributes[key];
      if (value === undefined) continue;
      const other = [...items.values()].find((item) => item.id !== self && item.attributes[key] === value);
      if (other) {
        throw new AppRequestError('conflict', 409, {
          code: 'conflict',
          message: `${key} is already used by item #${other.id} “${other.name}”.`,
          details: [{ path: `attributes.${key}`, message: `Already used by item #${other.id}.` }],
        });
      }
    }
  }

  const inventory: AppInventory = {
    async listFilaments() {
      check();
      const list = [...items.values()]
        .filter((item) => item.item_type === 'filament')
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(clone);
      return { items: list, skipped: 0 };
    },

    async getItem(id) {
      check();
      return clone(found(id));
    },

    async createItem(body: AppItemCreate) {
      check();
      const attributes = { ...body.attributes };
      checkUnique(attributes, null);
      const name =
        body.name ??
        ['material', 'zusatz', 'farbe_name']
          .map((key) => attributes[key])
          .filter((value) => value !== undefined && String(value).trim() !== '')
          .join(' ');
      if (!name) {
        throw new AppRequestError('rejected', 400, {
          code: 'validation_error',
          message: 'Invalid input – name: required',
          details: [{ path: 'name', message: 'required' }],
        });
      }
      const empty = numberOf(attributes.leergewicht_g);
      const gross = numberOf(attributes.bruttogewicht_g);
      const quantity =
        empty !== undefined && gross !== undefined ? Math.max(0, gross - empty) : (body.quantity ?? 0);
      if (empty !== undefined) attributes.bruttogewicht_g = empty + quantity;
      return clone(add({ name, quantity, attributes }));
    },

    async setSpoolFields(id, fields: AppSpoolFields) {
      check();
      if (!spoolFieldsRoute) throw noEndpoint();
      const item = found(id);
      const sent = Object.entries(fields).filter(
        (entry): entry is [string, string | null] => entry[1] !== undefined,
      );
      if (item.item_type !== 'filament' && sent.length > 0) {
        const key = sent[0]?.[0] ?? 'nfc_uid';
        throw new AppRequestError('rejected', 400, {
          code: 'validation_error',
          message: `Only filament can carry ${key}.`,
          details: [{ path: `attributes.${key}`, message: 'filament only' }],
        });
      }
      const values: Record<string, string> = {};
      for (const [key, value] of sent) if (value !== null && value !== '') values[key] = value;
      checkUnique(values, id);
      // Only these keys change: a weight or any other attribute set meanwhile stays.
      for (const [key, value] of sent) {
        if (value === null || value === '') delete item.attributes[key];
        else item.attributes[key] = value;
      }
      if (sent.length > 0) item.updated_at = isoNow(now());
      return clone(item);
    },
  };

  /** The answers to calls of bookings, per key: a repeat gets the first one again, with `duplicate`. */
  const bookingAnswers = new Map<string, { results: Record<string, unknown>[] }>();

  /**
   * Books like the app (contract 1, section 5): per booking, a spool that is there loses the grams (never below 0)
   * and the answer says what is left; no spool is `unassigned`, a spool it does not have `spool_missing`. Other
   * paths get no answer.
   */
  function answerOf(request: AppDeliveryRequest): unknown {
    if (request.path !== BOOKINGS_PATH) return null;
    const known = bookingAnswers.get(request.idempotencyKey);
    if (known) return { results: known.results.map((result) => ({ ...result, duplicate: true })) };
    const parsed = BookingsBodySchema.safeParse(request.body);
    if (!parsed.success) return null;
    const results = parsed.data.bookings.map((booking) => {
      if (booking.spool_id === null) return { id: booking.id, result: 'unassigned', duplicate: false };
      const item = items.get(booking.spool_id);
      if (!item || item.item_type !== 'filament')
        return { id: booking.id, result: 'spool_missing', duplicate: false };
      item.quantity = Math.max(0, Math.round((item.quantity - booking.grams) * 100) / 100);
      return {
        id: booking.id,
        result: 'booked',
        duplicate: false,
        spool: { id: item.id, remaining_g: item.quantity },
        cost_eur: null,
      };
    });
    const answer = { results };
    bookingAnswers.set(request.idempotencyKey, answer);
    return answer;
  }

  /** Takes an entry once per key; a repeat of the key only counts. */
  function take(request: AppDeliveryRequest): void {
    const known = receipts.get(request.idempotencyKey);
    if (known) {
      known.receipts += 1;
      return;
    }
    receipts.set(request.idempotencyKey, {
      id: request.idempotencyKey,
      method: request.method,
      path: request.path,
      body: structuredClone(request.body),
      receipts: 1,
    });
  }

  const delivery: AppDelivery = {
    async hello(): Promise<AppHello> {
      helloCount += 1;
      await Promise.resolve();
      check();
      if (helloMode === 'no_endpoints') throw noEndpoint();
      if (helloMode === 'invalid') throw new AppRequestError('invalid_response', 200);
      const contracts = helloMode === 'other_contract' ? [2] : [APP_CHANNEL_CONTRACT];
      return {
        contract: Math.max(...contracts),
        contracts,
        app_version: '1.9.0',
        now: isoNow(now()),
        token: 'bridge',
        ...(helloLimits === undefined ? {} : { limits: structuredClone(helloLimits) }),
        event_types: ['job_started', 'job_completed', 'job_failed', 'job_cancelled', 'job_outcome'],
      };
    },

    async deliver(request: AppDeliveryRequest, callOptions: CallOptions = {}) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        // An answer comes after a turn of the event loop, as over the network.
        await Promise.resolve();
        if (failure) {
          attempts.push({ id: request.idempotencyKey, outcome: failure });
          check();
        }
        if (helloMode === 'no_endpoints') {
          attempts.push({ id: request.idempotencyKey, outcome: 'not_found' });
          throw noEndpoint();
        }
        const schema =
          request.path === EVENTS_PATH
            ? EventsBodySchema
            : request.path === BOOKINGS_PATH
              ? BookingsBodySchema
              : null;
        if (options.checkChannel && schema) {
          const checked = schema.safeParse(request.body);
          if (!checked.success) {
            attempts.push({ id: request.idempotencyKey, outcome: 'rejected' });
            throw new AppRequestError('rejected', 400, {
              code: 'validation_error',
              message: 'The body does not fit contract 1.',
              details: checked.error.issues.map((issue) => ({
                path: issue.path.map(String).join('.'),
                message: issue.message,
              })),
            });
          }
        }
        const outcome = outcomes.shift() ?? 'accept';
        attempts.push({ id: request.idempotencyKey, outcome });
        const refusal = REFUSALS[outcome];
        if (refusal) {
          throw new AppRequestError(refusal.failure, refusal.status, {
            code: refusal.failure,
            message: `The fake app answers ${refusal.status}.`,
          });
        }
        switch (outcome) {
          case 'accept':
            take(request);
            return answerOf(request);
          case 'accept_then_timeout':
            take(request);
            answerOf(request);
            throw new AppRequestError('timeout');
          case 'timeout':
            throw new AppRequestError('timeout');
          case 'network':
            throw new AppRequestError('network');
          case 'hang':
            return await hangUntilAborted(callOptions.signal);
          default:
            throw new AppRequestError('invalid_response');
        }
      } finally {
        inFlight -= 1;
      }
    },

    async putProgress(requestId: number, body: ProgressBody) {
      await Promise.resolve();
      if (helloMode === 'no_endpoints') throw noEndpoint();
      if (options.checkChannel && !ProgressBodySchema.safeParse(body).success)
        throw new AppRequestError('rejected', 400, {
          code: 'validation_error',
          message: 'The snapshot does not fit contract 1.',
        });
      const outcome = failure ?? progressOutcomes.shift() ?? 'stored';
      if (outcome !== 'stored') {
        snapshots.push({ requestId, body: structuredClone(body), answer: outcome });
        const status = STATUS[outcome] ?? null;
        throw new AppRequestError(
          outcome,
          status,
          status ? { code: outcome, message: `The fake app answers ${outcome}.` } : null,
        );
      }
      const answer: ProgressAnswer = olderThan(body, storedProgress.get(requestId))
        ? { stored: false, reason: 'older' }
        : { stored: true };
      if (answer.stored) storedProgress.set(requestId, structuredClone(body));
      snapshots.push({ requestId, body: structuredClone(body), answer });
      return answer;
    },
  };

  const controls: FakeAppControls = {
    setFailure(next) {
      failure = next;
    },
    setHello(mode) {
      helloMode = mode;
    },
    setHelloLimits(limits) {
      helloLimits = limits;
    },
    helloCalls: () => helloCount,
    setSpoolFieldsRoute(available) {
      spoolFieldsRoute = available;
    },
    setSlicerPreset(id, name) {
      found(id);
      presets.set(id, name);
    },
    setSlicerPresetField(available) {
      slicerPresetField = available;
    },
    queueDeliveryOutcomes(...next) {
      outcomes.push(...next);
    },
    received: () => [...receipts.values()].map((receipt) => ({ ...receipt })),
    deliveryAttempts: () => attempts.map((attempt) => ({ ...attempt })),
    maxConcurrentDeliveries: () => maxInFlight,
    items: () => [...items.values()].map(clone),
    edit(id, change) {
      const item = found(id);
      Object.assign(item, change);
      item.updated_at = isoNow(now());
    },
    remove(id) {
      items.delete(id);
    },
    progress: () => snapshots.map((snapshot) => structuredClone(snapshot)),
    queueProgressOutcomes(...next) {
      progressOutcomes.push(...next);
    },
  };

  return { inventory, delivery, controls };
}
