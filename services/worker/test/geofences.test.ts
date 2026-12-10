import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Asset, AuthUser, Geofence } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { createGeofenceController, deleteGeofenceController, getGeofencesController, updateGeofenceController } from '../src/controllers/geofenceController';
import { setAssetOdometerController, updateAssetController, getAssetsController, setAssetNotificationSettingsController, getAssetNotificationSettingsController } from '../src/controllers/readController';
import { markNotificationsReadController, getNotificationsController } from '../src/controllers/notificationController';
import { DEFAULT_EVENT_TOGGLES, recipientsFor, type EventToggles } from '../src/services/notificationService';

const company = (id: string, parent: string | null) => ({ id, name: id, parentCompanyId: parent, status: 'active', createdAt: '' });
const companies = [company('company-parent', null), company('company-acme', 'company-parent'), company('company-other', 'company-parent'), company('company-acme-sub', 'company-acme')];

function user(over: Partial<AuthUser> = {}): AuthUser {
  return { id: 'u1', name: 'Test', email: 't@example.test', role: 'manager', tenantId: 'company-acme', status: 'active', createdAt: '', permissions: [], ...over } as AuthUser;
}
function login(u: AuthUser): string {
  const token = `token-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}

/** A fake MySQL that understands just the statements these features use. */
function fakeDb(seed: { assets?: Asset[] } = {}) {
  const geofences = new Map<string, { payload: string; owner: string; scope: string }>();
  const assets = [...(seed.assets ?? [])];
  const odometers = new Map<string, number>();
  const deviceUnits = new Map<string, string>();
  const settings = new Map<string, string>();
  const notifications: Array<{ id: number; user: string; payload: string; read: string | null }> = [];
  const writes: string[] = [];
  const db: D1Like = {
    exec: async () => undefined,
    prepare(sql: string) {
      return {
        bind(...a: unknown[]) {
          const rows = async (): Promise<unknown[]> => {
            if (sql === 'SELECT payload FROM companies') return companies.map((p) => ({ payload: JSON.stringify(p) }));
            if (sql === 'SELECT payload FROM assets') return assets.map((p) => ({ payload: JSON.stringify(p) }));
            if (sql === 'SELECT payload FROM fleet_geofences') return [...geofences.values()].map((g) => ({ payload: g.payload }));
            if (sql.startsWith('SELECT payload FROM fleet_geofences WHERE id')) return geofences.has(String(a[0])) ? [{ payload: geofences.get(String(a[0]))!.payload }] : [];
            if (sql.startsWith('SELECT COUNT(*) AS n FROM fleet_geofences')) return [{ n: [...geofences.values()].filter((g) => g.scope === 'user' && g.owner === a[0]).length }];
            if (sql.startsWith('SELECT asset_id, odometer_m')) return [...odometers].map(([asset_id, odometer_m]) => ({ asset_id, odometer_m }));
            if (sql.startsWith('SELECT device_id, unit_system')) return [...deviceUnits].map(([device_id, unit_system]) => ({ device_id, unit_system }));
            if (sql.startsWith('SELECT events_json FROM fleet_notification_settings')) return settings.has(`${a[0]}|${a[1]}`) ? [{ events_json: settings.get(`${a[0]}|${a[1]}`) }] : [];
            if (sql.startsWith('SELECT id, payload, read_at FROM fleet_notifications')) return notifications.filter((n) => n.user === a[0]).reverse().map((n) => ({ id: n.id, payload: n.payload, read_at: n.read }));
            if (sql.startsWith('SELECT COUNT(*) AS n FROM fleet_notifications')) return [{ n: notifications.filter((n) => n.user === a[0] && !n.read).length }];
            return [];
          };
          return {
            all: rows as never,
            first: (async () => (await rows())[0] ?? null) as never,
            run: async () => {
              writes.push(sql.split(' ').slice(0, 3).join(' '));
              if (sql.startsWith('INSERT INTO fleet_geofences')) geofences.set(String(a[0]), { payload: String(a[4]), owner: String(a[3]), scope: String(a[2]) });
              if (sql.startsWith('DELETE FROM fleet_geofences')) geofences.delete(String(a[0]));
              if (sql.startsWith('INSERT INTO fleet_asset_odometers')) odometers.set(String(a[0]), Number(a[1]));
              if (sql.startsWith('INSERT INTO fleet_device_settings')) deviceUnits.set(String(a[0]), String(a[1]));
              if (sql.startsWith('INSERT INTO fleet_notification_settings')) settings.set(`${a[0]}|${a[1]}`, String(a[2]));
              if (sql.startsWith('INSERT INTO assets')) {
                const next = JSON.parse(String(a[1])) as Asset;
                const i = assets.findIndex((x) => x.id === next.id);
                if (i >= 0) assets[i] = next;
              }
              if (sql.startsWith('UPDATE fleet_notifications')) notifications.filter((n) => n.user === a[1]).forEach((n) => (n.read = String(a[0])));
              return { affectedRows: 1 };
            },
          };
        },
      };
    },
  };
  return { db, geofences, odometers, deviceUnits, notifications, writes, assets };
}

const asset = (over: Partial<Asset> = {}): Asset => ({ id: 'asset-1', name: 'Van 1', type: 'van', status: 'active', location: '', createdAt: '', tenantId: 'company-acme', ...over });
const shape = { type: 'circle', center: { lat: 51.5, lng: -0.12 }, radiusM: 250 };

async function call(db: D1Like, token: string | null, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.get('/api/geofences', getGeofencesController);
  app.post('/api/geofences', createGeofenceController);
  app.put('/api/geofences/:id', updateGeofenceController);
  app.delete('/api/geofences/:id', deleteGeofenceController);
  app.get('/api/assets', getAssetsController);
  app.put('/api/assets/:id', updateAssetController);
  app.put('/api/assets/:id/odometer', setAssetOdometerController);
  app.get('/api/assets/:id/notification-settings', getAssetNotificationSettingsController);
  app.put('/api/assets/:id/notification-settings', setAssetNotificationSettingsController);
  app.get('/api/notifications', getNotificationsController);
  app.post('/api/notifications/read', markNotificationsReadController);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: db });
}

test('geofences: no session is 401', async () => {
  assert.equal((await call(fakeDb().db, null, 'GET', '/api/geofences')).status, 401);
});

test('geofences: anyone can add a personal one; only managers and admins add app-wide ones', async () => {
  const { db, geofences } = fakeDb();
  const operator = login(user({ id: 'op', role: 'operator', permissions: ['devices.view'] as AuthUser['permissions'] }));
  const manager = login(user({ id: 'mgr', role: 'manager' }));

  assert.equal((await call(db, operator, 'POST', '/api/geofences', { name: 'Home', shape })).status, 201);
  assert.equal((await call(db, operator, 'POST', '/api/geofences', { name: 'Depot', scope: 'app', shape })).status, 403);
  const res = await call(db, manager, 'POST', '/api/geofences', { name: 'Depot', scope: 'app', shape });
  assert.equal(res.status, 201);
  const made = (await res.json()) as Geofence;
  assert.equal(made.scope, 'app');
  assert.equal(made.tenantId, 'company-acme');
  assert.equal(geofences.size, 2);
});

test('geofences: bad shapes and names are 400', async () => {
  const { db } = fakeDb();
  const t = login(user());
  assert.equal((await call(db, t, 'POST', '/api/geofences', { name: ' ', shape })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/geofences', { name: 'x', shape: { type: 'circle', center: { lat: 99, lng: 0 }, radiusM: 100 } })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/geofences', { name: 'x', shape: { type: 'circle', center: { lat: 1, lng: 0 }, radiusM: 5 } })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/geofences', { name: 'x', shape: { type: 'polygon', points: [{ lat: 1, lng: 1 }] } })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/geofences', { name: 'x' })).status, 400);
});

test('geofences: personal ones are private; app-wide ones are seen by the company and its users', async () => {
  const { db } = fakeDb();
  const mgr = login(user({ id: 'mgr' }));
  const colleague = login(user({ id: 'col', role: 'viewer' }));
  const sub = login(user({ id: 'sub', role: 'viewer', tenantId: 'company-acme-sub' }));
  const outsider = login(user({ id: 'out', role: 'manager', tenantId: 'company-other' }));
  await call(db, mgr, 'POST', '/api/geofences', { name: 'Mine', shape });
  await call(db, mgr, 'POST', '/api/geofences', { name: 'Shared', scope: 'app', shape });

  const names = async (token: string) => ((await (await call(db, token, 'GET', '/api/geofences')).json()) as Geofence[]).map((g) => g.name);
  assert.deepEqual(await names(mgr), ['Mine', 'Shared']);
  assert.deepEqual(await names(colleague), ['Shared']);
  assert.deepEqual(await names(sub), ['Shared']);
  assert.deepEqual(await names(outsider), []);
});

test('geofences: editing and deleting follow ownership and role', async () => {
  const { db, geofences } = fakeDb();
  const mgr = login(user({ id: 'mgr' }));
  const viewer = login(user({ id: 'col', role: 'viewer' }));
  const personal = (await (await call(db, mgr, 'POST', '/api/geofences', { name: 'Mine', shape })).json()) as Geofence;
  const shared = (await (await call(db, mgr, 'POST', '/api/geofences', { name: 'Shared', scope: 'app', shape })).json()) as Geofence;

  assert.equal((await call(db, viewer, 'PUT', `/api/geofences/${personal.id}`, { name: 'Hijack' })).status, 404);
  assert.equal((await call(db, viewer, 'PUT', `/api/geofences/${shared.id}`, { name: 'Hijack' })).status, 403);
  assert.equal((await call(db, viewer, 'DELETE', `/api/geofences/${shared.id}`)).status, 403);

  const ok = await call(db, mgr, 'PUT', `/api/geofences/${shared.id}`, { name: 'Renamed', notifyOnExit: false, deviceIds: ['tracker-1'] });
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as Geofence;
  assert.deepEqual([body.name, body.notifyOnExit, body.deviceIds], ['Renamed', false, ['tracker-1']]);
  assert.equal((await call(db, mgr, 'DELETE', `/api/geofences/${personal.id}`)).status, 200);
  assert.equal(geofences.size, 1);
});

test('odometer: set in miles is stored in metres; only vehicles; shown on the asset', async () => {
  const { db, odometers } = fakeDb({ assets: [asset(), asset({ id: 'asset-2', type: 'crane' })] });
  const t = login(user());
  const res = await call(db, t, 'PUT', '/api/assets/asset-1/odometer', { value: 100, unitSystem: 'imperial' });
  assert.equal(res.status, 200);
  assert.ok(Math.abs((odometers.get('asset-1') ?? 0) - 160_934.4) < 0.01);
  assert.ok(Math.abs(((await res.json()) as Asset).odometerM! - 160_934.4) < 0.01);

  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-2/odometer', { value: 5 })).status, 400);
  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-1/odometer', { value: -1 })).status, 400);
  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-1/odometer', { value: 'abc' })).status, 400);
  assert.equal((await call(db, login(user({ role: 'viewer', permissions: ['assets.view'] as AuthUser['permissions'] })), 'PUT', '/api/assets/asset-1/odometer', { value: 5 })).status, 403);

  const list = (await (await call(db, t, 'GET', '/api/assets')).json()) as Asset[];
  assert.equal(list.find((a) => a.id === 'asset-1')?.odometerM, odometers.get('asset-1'));
  assert.equal(list.find((a) => a.id === 'asset-2')?.odometerM, undefined);
});

test('units: an asset with no device keeps its own unit; the odometer then defaults to it', async () => {
  const { db, odometers, deviceUnits } = fakeDb({ assets: [asset()] });
  const t = login(user());
  assert.equal(((await (await call(db, t, 'PUT', '/api/assets/asset-1', { unitSystem: 'imperial' })).json()) as Asset).unitSystem, 'imperial');
  assert.equal(deviceUnits.size, 0);
  await call(db, t, 'PUT', '/api/assets/asset-1/odometer', { value: 1 });
  assert.ok(Math.abs((odometers.get('asset-1') ?? 0) - 1609.344) < 0.001);
  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-1', { unitSystem: 'furlongs' })).status, 400);
});

test('speed limit is stored in m/s and validated', async () => {
  const { db, assets } = fakeDb({ assets: [asset()] });
  const t = login(user());
  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-1', { speedLimitMps: 22.2 })).status, 200);
  assert.equal(assets[0].speedLimitMps, 22.2);
  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-1', { speedLimitMps: 500 })).status, 400);
  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-1', { speedLimitMps: null })).status, 200);
  assert.equal(assets[0].speedLimitMps, undefined);
});

test('notification settings: defaults, then the user’s own choice', async () => {
  const { db } = fakeDb({ assets: [asset()] });
  const t = login(user({ id: 'u9' }));
  const read = async () => ((await (await call(db, t, 'GET', '/api/assets/asset-1/notification-settings')).json()) as { events: EventToggles }).events;
  assert.deepEqual(await read(), DEFAULT_EVENT_TOGGLES);
  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-1/notification-settings', { events: { geofence_exit: false, ignition_on: true, bogus: true } })).status, 200);
  assert.deepEqual(await read(), { ...DEFAULT_EVENT_TOGGLES, geofence_exit: false, ignition_on: true });
  assert.equal((await call(db, t, 'PUT', '/api/assets/asset-1/notification-settings', {})).status, 400);
});

test('notifications: only the user’s own, and read marks only theirs', async () => {
  const { db, notifications } = fakeDb();
  notifications.push({ id: 1, user: 'u1', payload: JSON.stringify({ type: 'geofence_enter', title: 'A', message: 'a', deviceId: 'd', createdAt: '2026-01-01T00:00:00Z' }), read: null });
  notifications.push({ id: 2, user: 'u2', payload: JSON.stringify({ type: 'geofence_exit', title: 'B', message: 'b', deviceId: 'd', createdAt: '2026-01-01T00:00:00Z' }), read: null });
  const t = login(user({ id: 'u1' }));
  const res = (await (await call(db, t, 'GET', '/api/notifications')).json()) as { notifications: Array<{ title: string }>; unreadCount: number };
  assert.deepEqual(res.notifications.map((n) => n.title), ['A']);
  assert.equal(res.unreadCount, 1);
  assert.equal((await call(db, t, 'POST', '/api/notifications/read', { all: true })).status, 200);
  assert.equal(notifications[1].read, null);
  assert.ok(notifications[0].read);
  assert.equal((await call(db, t, 'POST', '/api/notifications/read', {})).status, 400);
});

// ---- who gets notified ----
const gf = (over: Partial<Geofence> = {}): Geofence => ({ id: 'g1', name: 'Depot', scope: 'app', tenantId: 'company-acme', ownerUserId: 'mgr', shape: shape as Geofence['shape'], deviceIds: [], notifyOnEnter: true, notifyOnExit: true, active: true, createdAt: '', updatedAt: '', ...over });
const people = [
  { id: 'mgr', role: 'manager', tenantId: 'company-acme', status: 'active' },
  { id: 'col', role: 'viewer', tenantId: 'company-acme', status: 'active' },
  { id: 'off', role: 'viewer', tenantId: 'company-acme', status: 'suspended' },
  { id: 'out', role: 'viewer', tenantId: 'company-other', status: 'active' },
  { id: 'boss', role: 'admin', tenantId: 'company-parent', status: 'active' },
];
const device = { id: 'tracker-1', tenantId: 'company-acme' };

test('recipients: an app-wide geofence tells everyone who can see the device', () => {
  const ids = recipientsFor({ type: 'geofence_enter' }, device, { id: 'asset-1' }, gf(), people, companies, new Map()).map((u) => u.id);
  assert.deepEqual(ids.sort(), ['boss', 'col', 'mgr']);
});

test('recipients: a personal geofence tells only its owner', () => {
  const ids = recipientsFor({ type: 'geofence_exit' }, device, { id: 'asset-1' }, gf({ scope: 'user', ownerUserId: 'col' }), people, companies, new Map()).map((u) => u.id);
  assert.deepEqual(ids, ['col']);
});

test('recipients: a user can switch an event off for an asset; other events are opt-in', () => {
  const off = new Map<string, EventToggles>([['col|asset-1', { ...DEFAULT_EVENT_TOGGLES, geofence_enter: false }]]);
  assert.deepEqual(recipientsFor({ type: 'geofence_enter' }, device, { id: 'asset-1' }, gf(), people, companies, off).map((u) => u.id).sort(), ['boss', 'mgr']);
  assert.deepEqual(recipientsFor({ type: 'ignition_on' }, device, { id: 'asset-1' }, undefined, people, companies, new Map()), []);
  const optIn = new Map<string, EventToggles>([['mgr|asset-1', { ...DEFAULT_EVENT_TOGGLES, ignition_on: true }]]);
  assert.deepEqual(recipientsFor({ type: 'ignition_on' }, device, { id: 'asset-1' }, undefined, people, companies, optIn).map((u) => u.id), ['mgr']);
});

test('recipients: a geofence limited to some devices ignores the others; inactive ones tell nobody', () => {
  assert.deepEqual(recipientsFor({ type: 'geofence_enter' }, device, undefined, gf({ deviceIds: ['tracker-9'] }), people, companies, new Map()), []);
  assert.deepEqual(recipientsFor({ type: 'geofence_enter' }, device, undefined, gf({ active: false }), people, companies, new Map()), []);
});
