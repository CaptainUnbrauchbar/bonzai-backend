// A fake of the app's inventory in memory, for `MOCK_HARDWARE=true` without `APP_URL` and for tests: the bridge's
// app access runs without the internet. It follows the app's rules as far as the bridge depends on them – filament
// items only, the name built from material, variant and colour, the quantity from the empty and gross weight,
// `attributes` replaced as a whole by an update, and 409 for an `nfc_uid` or `bambu_tray_uuid` another item has.

import { isoNow } from '../../lib/time.ts';
import type { AppFailure } from '../../shared/spools.ts';
import {
  AppRequestError,
  type AppInventory,
  type AppItem,
  type AppItemCreate,
  type AttributeValue,
} from './client.ts';

/** Unique per item in the app (AP-32); the fake refuses a second item with the same value, as the app does. */
const UNIQUE_KEYS = ['nfc_uid', 'bambu_tray_uuid'] as const;

export type SeedItem = Pick<AppItem, 'name' | 'quantity' | 'attributes'>;

/** The spools the fake starts with: one original Bambu spool, one with a tag, one without either. */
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

export type FakeAppControls = {
  /** Every call fails this way until cleared with `null`. */
  setFailure(failure: AppFailure | null): void;
  /** The items as the fake holds them. */
  items(): AppItem[];
  /** Changes an item as a person in the app would (for tests of a refresh). */
  edit(id: number, change: Partial<Pick<AppItem, 'name' | 'quantity' | 'attributes'>>): void;
  /** Deletes an item as a person in the app would. */
  remove(id: number): void;
};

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

export function createFakeApp(options: { items?: readonly SeedItem[]; now?: () => Date } = {}): {
  inventory: AppInventory;
  controls: FakeAppControls;
} {
  const now = options.now ?? (() => new Date());
  const items = new Map<number, AppItem>();
  let nextId = 1;
  let failure: AppFailure | null = null;

  // The app's read-only `filament_id` (AP-32): the spool's own, otherwise a default of its material.
  const clone = (item: AppItem): AppItem => {
    const own = item.attributes.tray_info_idx;
    const material = String(item.attributes.material ?? '').toUpperCase();
    const filamentId = typeof own === 'string' ? own : (MATERIAL_DEFAULTS[material] ?? null);
    return { ...item, attributes: { ...item.attributes }, filament_id: filamentId };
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

    async updateItem(id, patch) {
      check();
      const item = found(id);
      checkUnique(patch.attributes, id);
      const empty = numberOf(patch.attributes.leergewicht_g);
      const gross = numberOf(patch.attributes.bruttogewicht_g);
      const grossChanged = gross !== undefined && gross !== numberOf(item.attributes.bruttogewicht_g);
      item.attributes = { ...patch.attributes };
      if (grossChanged && empty !== undefined) item.quantity = Math.max(0, gross - empty);
      item.updated_at = isoNow(now());
      return clone(item);
    },
  };

  const controls: FakeAppControls = {
    setFailure(next) {
      failure = next;
    },
    items: () => [...items.values()].map(clone),
    edit(id, change) {
      const item = found(id);
      Object.assign(item, change);
      item.updated_at = isoNow(now());
    },
    remove(id) {
      items.delete(id);
    },
  };

  return { inventory, controls };
}
