import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Asset, AuthUser } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { setAssetDeviceController, getAssetsController, deleteAssetController } from '../src/controllers/readController';
import { attachAssetsToDevices, checkAssetDeviceLink, enrichAssetsWithDevices } from '../src/services/assetDeviceService';
import { clearTrackerDeviceCache, mapDevice, PARENT_COMPANY_ID, type TrackerDeviceRow } from '../src/services/trackerDeviceService';

function asset(over: Partial<Asset> = {}): Asset {
  return { id: 'asset-1', name: 'Trailer 1', type: 'trailer', status: 'active', deviceId: '', location: '', createdAt: '2026-01-01T00:00:00Z', tenantId: 'company-acme', ...over };
}
function device(over: Partial<DeviceRecord> = {}): DeviceRecord {
  return { id: 'tracker-7', name: 'GPS 7', tenantId: 'company-acme', status: 'online', location: '', lastSeen: '', battery: 80, temperature: 0, speed: 0, createdAt: '', ...over } as DeviceRecord;
}

test('link check: same company device is fine', () => {
  assert.deepEqual(checkAssetDeviceLink(asset(), device(), [asset()]), { ok: true });
});
test('link check: other company device is 400', () => {
  const r = checkAssetDeviceLink(asset(), device({ tenantId: 'company-other' }), [asset()]);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, 400);
});
test('link check: anyCompany lifts the same-company rule but not the one-asset rule', () => {
  assert.deepEqual(checkAssetDeviceLink(asset(), device({ tenantId: 'company-other' }), [asset()], true), { ok: true });
  const busy = asset({ id: 'asset-2', deviceId: 'tracker-7' });
  assert.equal(checkAssetDeviceLink(asset(), device({ tenantId: 'company-other' }), [asset(), busy], true).ok, false);
});
test('link check: unassigned tracker is 400', () => {
  const r = checkAssetDeviceLink(asset({ tenantId: PARENT_COMPANY_ID }), device({ tenantId: PARENT_COMPANY_ID, unassigned: true }), []);
  assert.equal(!r.ok && r.status, 400);
});
test('link check: device already on another asset is 409, same asset is fine', () => {
  const other = asset({ id: 'asset-2', name: 'Crane', deviceId: 'tracker-7' });
  const r = checkAssetDeviceLink(asset(), device(), [asset(), other]);
  assert.equal(!r.ok && r.status, 409);
  assert.deepEqual(checkAssetDeviceLink(other, device(), [other]), { ok: true });
});
test('enrich/attach: asset carries device data and device carries asset', () => {
  const a = asset({ deviceId: 'tracker-7' });
  const d = device();
  assert.equal(enrichAssetsWithDevices([a], [d])[0].device?.battery, 80);
  assert.equal(enrichAssetsWithDevices([asset({ deviceId: 'gone' })], [d])[0].device, null);
  const [withAsset] = attachAssetsToDevices([d], [a]);
  assert.equal(withAsset.assetId, 'asset-1');
  assert.equal(withAsset.assetName, 'Trailer 1');
  assert.equal(attachAssetsToDevices([d], [asset()])[0].assetId, undefined);
});

// ---- endpoint ----
const trackerRow = (id: number, customer: string | null, status = 'ACTIVE'): TrackerDeviceRow => ({
  id, device_uid: null, imei: `35600000000000${id}`, serial_number: null, customer_id: customer, device_model: null, manufacturer: null,
  firmware_version: null, iccid: null, imsi: null, phone_number: null, status, last_seen_at: null, registered_at: null,
});

function fakeDb(assets: Asset[]) {
  const rows = new Map(assets.map((a) => [a.id, a]));
  const writes: Array<{ sql: string; args: unknown[] }> = [];
  const trackers = [trackerRow(7, 'company-acme'), trackerRow(8, 'company-other'), trackerRow(9, 'company-acme')];
  const db: D1Like = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            all: (async () => {
              if (sql.includes('SELECT DATABASE()')) return [{ db: 'evosense' }];
              if (sql.includes('information_schema.COLUMNS')) return [{ s: 'evosense' }];
              if (sql === 'SELECT payload FROM companies') return ['company-parent', 'company-acme', 'company-other'].map((id) => ({ payload: JSON.stringify({ id, name: id }) }));
              if (sql === 'SELECT payload FROM assets') return [...rows.values()].map((a) => ({ payload: JSON.stringify(a) }));
              if (sql.trim().startsWith('SELECT id, device_uid')) return trackers;
              return [];
            }) as never,
            first: async () => null,
            run: async () => {
              writes.push({ sql, args });
              if (sql.startsWith('DELETE FROM assets')) rows.delete(String(args[0]));
              if (sql.startsWith('INSERT INTO assets')) rows.set(String(args[0]), JSON.parse(String(args[1])));
              return {};
            },
          };
        },
      };
    },
  };
  return { db, writes, rows };
}

function login(over: Partial<AuthUser>): string {
  const token = `t-${Math.random().toString(36).slice(2)}`;
  const user = { id: 'u', name: 'U', email: 'u@example.test', role: 'admin', tenantId: 'company-acme', status: 'active', createdAt: '', permissions: [], ...over } as AuthUser;
  sessions.set(token, { user, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}

async function put(token: string | null, body: unknown, db: D1Like, id = 'asset-1') {
  const app = new Hono();
  app.put('/api/assets/:id/device', setAssetDeviceController);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(`/api/assets/${id}/device`, { method: 'PUT', headers, body: JSON.stringify(body) }, { DB: db });
}

test('endpoint: 401 without session, 403 for a viewer', async () => {
  clearTrackerDeviceCache();
  const { db, writes } = fakeDb([asset()]);
  assert.equal((await put(null, { deviceId: 'tracker-7' }, db)).status, 401);
  assert.equal((await put(login({ role: 'viewer' }), { deviceId: 'tracker-7' }, db)).status, 403);
  assert.equal(writes.length, 0);
});

test('endpoint: links a same-company device, returns asset with device data, then removes it', async () => {
  clearTrackerDeviceCache();
  const { db, rows } = fakeDb([asset()]);
  const token = login({});
  const res = await put(token, { deviceId: 'tracker-7' }, db);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Asset;
  assert.equal(body.deviceId, 'tracker-7');
  assert.equal(body.device?.id, 'tracker-7');
  assert.equal(rows.get('asset-1')?.deviceId, 'tracker-7');
  assert.equal('device' in (rows.get('asset-1') as object), false, 'device data is not stored on the asset row');

  const removed = await put(token, { deviceId: null }, db);
  assert.equal(removed.status, 200);
  assert.equal(rows.get('asset-1')?.deviceId, '');
});

test('endpoint: other-company device 400, busy device 409, unknown 404, bad body 400', async () => {
  clearTrackerDeviceCache();
  const { db } = fakeDb([asset(), asset({ id: 'asset-2', name: 'Crane', deviceId: 'tracker-9' })]);
  const token = login({ tenantId: PARENT_COMPANY_ID });
  assert.equal((await put(login({ tenantId: 'company-acme' }), { deviceId: 'tracker-8' }, db)).status, 404, 'a customer cannot even see another company device');
  assert.equal((await put(token, { deviceId: 'tracker-9' }, db)).status, 409);
  assert.equal((await put(token, { deviceId: 'tracker-99' }, db)).status, 404);
  assert.equal((await put(token, { deviceId: 5 }, db)).status, 400);
  assert.equal((await put(token, { deviceId: 'tracker-7' }, db, 'asset-nope')).status, 404);
});

test('endpoint: a user of another company cannot touch the asset', async () => {
  clearTrackerDeviceCache();
  const { db, writes } = fakeDb([asset()]);
  const res = await put(login({ tenantId: 'company-other' }), { deviceId: 'tracker-8' }, db);
  assert.equal(res.status, 404);
  assert.equal(writes.length, 0);
});

test('list: assets come back with their device data', async () => {
  clearTrackerDeviceCache();
  const { db } = fakeDb([asset({ deviceId: 'tracker-7' })]);
  const app = new Hono();
  app.get('/api/assets', getAssetsController);
  const res = await app.request('/api/assets', { headers: { Authorization: `Bearer ${login({})}` } }, { DB: db });
  const list = (await res.json()) as Asset[];
  assert.equal(list[0].device?.id, 'tracker-7');
  assert.ok(mapDevice);
});

test('delete: needs assets.delete, stays in scope, removes the row', async () => {
  clearTrackerDeviceCache();
  const { db, rows } = fakeDb([asset()]);
  const app = new Hono();
  app.delete('/api/assets/:id', deleteAssetController);
  const del = (token: string, id = 'asset-1') =>
    app.request(`/api/assets/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }, { DB: db });
  assert.equal((await del(login({ role: 'viewer' }))).status, 403);
  assert.equal((await del(login({ tenantId: 'company-other' }))).status, 404);
  assert.equal(rows.has('asset-1'), true);
  assert.equal((await del(login({}), 'asset-nope')).status, 404);
  assert.equal((await del(login({}))).status, 200);
  assert.equal(rows.has('asset-1'), false);
});

test('endpoint: a parent user can link a device from another company', async () => {
  clearTrackerDeviceCache();
  const { db, rows } = fakeDb([asset()]);
  const res = await put(login({ tenantId: PARENT_COMPANY_ID }), { deviceId: 'tracker-8' }, db);
  assert.equal(res.status, 200);
  assert.equal(rows.get('asset-1')?.deviceId, 'tracker-8');
});
