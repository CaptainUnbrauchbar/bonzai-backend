// The routes of the app access with tokens, over the fake app; and the bridge without app access.

import { describe, expect, it } from 'vitest';
import { createFakeApp } from '../../src/adapters/app/fake.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrate } from '../../src/db/migrate.ts';
import { silentLogger } from '../../src/lib/log.ts';
import { createSpoolService } from '../../src/services/spools/service.ts';
import type { ErrorResponse } from '../../src/shared/schemas.ts';
import { AppAccessStatusSchema, SpoolListSchema, SpoolSchema } from '../../src/shared/spools.ts';
import { as, testApp } from '../helpers.ts';

const UID = '04A1B2C3D4E5F6';
const NEW_UID = '04C0FFEE123456';

function appWithFake() {
  const db = openDatabase(':memory:');
  migrate(db);
  const fake = createFakeApp({ now: () => new Date('2026-12-18T10:00:00Z') });
  const spools = createSpoolService({
    db,
    app: fake.inventory,
    source: 'fake',
    syncIntervalMinutes: 10,
    log: silentLogger,
    now: () => new Date('2026-12-18T12:00:00Z'),
  });
  return { app: testApp({}, silentLogger, undefined, { spools }), fake, spools };
}

const post = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: as('panel', { 'Content-Type': 'application/json', ...headers }),
  body: JSON.stringify(body),
});

describe('without app access', () => {
  it('says it is off and refuses the spool routes with 503', async () => {
    const app = testApp({ appMissing: 'APP_API_TOKEN' });

    const status = AppAccessStatusSchema.parse(
      await (await app.request('/api/app-access', { headers: as() })).json(),
    );
    expect(status).toMatchObject({
      configured: false,
      source: null,
      missing_variable: 'APP_API_TOKEN',
      spool_count: 0,
      last_error: null,
    });
    for (const [path, init] of [
      ['/api/spools', { headers: as() }],
      [`/api/spools/by-nfc-uid/${UID}`, { headers: as() }],
      ['/api/app-access/refresh', { method: 'POST', headers: as() }],
      ['/api/spools', post({ material: 'PLA', nfc_uid: UID })],
    ] as const) {
      const res = await app.request(path, init);
      expect(res.status, path).toBe(503);
      expect(((await res.json()) as ErrorResponse).error.message).toContain('APP_API_TOKEN');
    }
  });
});

describe('with the fake app', () => {
  it('refreshes, then answers lookups and the search to the panel', async () => {
    const { app } = appWithFake();

    const refreshed = await app.request('/api/app-access/refresh', { method: 'POST', headers: as('panel') });
    expect(refreshed.status).toBe(200);
    expect(AppAccessStatusSchema.parse(await refreshed.json())).toMatchObject({
      configured: true,
      source: 'fake',
      reachable: true,
      spool_count: 3,
      last_success_at: '2026-12-18T12:00:00Z',
    });

    const byUid = await app.request(`/api/spools/by-nfc-uid/${UID.toLowerCase()}`, { headers: as('panel') });
    expect(SpoolSchema.parse(await byUid.json())).toMatchObject({ id: 2, name: 'PETG Black' });
    const byTray = await app.request('/api/spools/by-tray-uuid/0123456789abcdef0123456789abcdef', {
      headers: as(),
    });
    expect(SpoolSchema.parse(await byTray.json()).name).toBe('PLA Basic White');
    const found = await app.request('/api/spools?q=pla&limit=5', { headers: as('panel') });
    expect(SpoolListSchema.parse(await found.json()).spools.map((s) => s.id)).toEqual([1, 3]);
  });

  it('refreshes once more after a refresh under way, so that a change the caller knows of is in the copy', async () => {
    const { app, fake, spools } = appWithFake();
    // The periodic refresh read its list before a weighing in the app; the app asks for a refresh after it.
    const running = spools.refresh();
    fake.controls.edit(2, { quantity: 427 });
    const res = await app.request('/api/app-access/refresh', { method: 'POST', headers: as() });
    await running;
    expect(res.status).toBe(200);
    expect(spools.find(2)?.quantity_g).toBe(427);
  });

  it('answers 404 in the language of the request, and 400 for a malformed UID', async () => {
    const { app, spools } = appWithFake();
    await spools.refresh();

    const res = await app.request('/api/spools/by-nfc-uid/04000000000000', {
      headers: as('panel', { 'Accept-Language': 'de' }),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as ErrorResponse).error.message).toBe(
      'Keine Spule in der App hat den Tag 04000000000000.',
    );
    expect((await app.request('/api/spools/by-nfc-uid/xyz', { headers: as() })).status).toBe(400);
  });

  it('shows why the last refresh failed, in the language of the request', async () => {
    const { app, fake } = appWithFake();
    fake.controls.setFailure('forbidden');

    const res = await app.request('/api/app-access/refresh', { method: 'POST', headers: as('panel') });
    expect(res.status).toBe(503);

    const status = AppAccessStatusSchema.parse(
      await (
        await app.request('/api/app-access', { headers: as('panel', { 'Accept-Language': 'de' }) })
      ).json(),
    );
    expect(status.last_error).toEqual({
      code: 'forbidden',
      message: 'Der Token der Bridge (APP_API_TOKEN) gehört niemandem, der in der App Admin ist.',
      at: '2026-12-18T12:00:00Z',
    });
  });

  it('creates a spool (201) and refuses a tag that is taken (409 with the spool)', async () => {
    const { app, spools } = appWithFake();
    await spools.refresh();

    const created = await app.request(
      '/api/spools',
      post({ material: 'PETG', color_name: 'Blue', nfc_uid: NEW_UID }),
    );
    expect(created.status).toBe(201);
    expect(SpoolSchema.parse(await created.json())).toMatchObject({ name: 'PETG Blue', nfc_uid: NEW_UID });

    const taken = await app.request('/api/spools', post({ material: 'PETG', nfc_uid: UID }));
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({
      error: { code: 'conflict', details: [{ path: 'spools.nfc_uid_taken' }] },
      spool: { id: 2, nfc_uid: UID },
    });
  });

  it('refuses a create without a tag UID or Bambu spool ID with a translated message', async () => {
    const { app } = appWithFake();

    const res = await app.request('/api/spools', post({ material: 'PLA' }, { 'Accept-Language': 'de' }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorResponse).error.details).toEqual([
      {
        path: 'nfc_uid',
        message: 'Gib die UID des Tags (nfc_uid) oder die Bambu-Spulen-ID (bambu_tray_uuid) an.',
      },
    ]);
  });

  it('links a spool, and refuses to replace its tag without replace', async () => {
    const { app, spools } = appWithFake();
    await spools.refresh();

    const linked = await app.request('/api/spools/3/link', post({ nfc_uid: NEW_UID }));
    expect(linked.status).toBe(200);
    expect(SpoolSchema.parse(await linked.json())).toMatchObject({ id: 3, nfc_uid: NEW_UID });

    const again = await app.request('/api/spools/2/link', post({ nfc_uid: '04D00D00D00D00' }));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { details: [{ path: 'spools.already_linked' }] } });
  });

  it('keeps the slicer out', async () => {
    const { app } = appWithFake();
    for (const path of ['/api/app-access', '/api/spools', `/api/spools/by-nfc-uid/${UID}`]) {
      expect((await app.request(path, { headers: as('slicer') })).status, path).toBe(403);
    }
  });
});
