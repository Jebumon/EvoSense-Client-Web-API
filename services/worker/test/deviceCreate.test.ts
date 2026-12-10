import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AuthUser, FleetDevice } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { createDeviceController, deleteDeviceController, getDevicesController, updateDeviceController } from '../src/controllers/deviceController';

const company = (id: string, parent: string | null) => ({ id, name: id, parentCompanyId: parent, status: 'active', createdAt: '' });
const companies = [company('company-parent', null), company('company-acme', 'company-parent'), company('company-other', 'company-parent')];

/** A fake MySQL: payload tables, fleet_app_devices with a unique IMEI, and optionally an ingestion `devices` table. */
function fakeDb(trackerImeis: string[] = []) {
  const appDevices = new Map<string, { imei: string; payload: string }>();
  const db: D1Like = {
    exec: async () => undefined,
    prepare(sql: string) {
      return {
        bind(...a: unknown[]) {
          const rows = async (): Promise<unknown[]> => {
            if (sql === 'SELECT payload FROM companies') return companies.map((p) => ({ payload: JSON.stringify(p) }));
            if (sql === 'SELECT payload FROM fleet_app_devices') return [...appDevices.values()].map((d) => ({ payload: d.payload }));
            if (sql.startsWith('SELECT payload FROM fleet_app_devices WHERE id')) return appDevices.has(String(a[0])) ? [{ payload: appDevices.get(String(a[0]))!.payload }] : [];
            if (sql.startsWith('SELECT id FROM fleet_app_devices WHERE imei')) {
              const hit = [...appDevices].find(([, d]) => d.imei === a[0]);
              return hit ? [{ id: hit[0] }] : [];
            }
            if (sql === 'SELECT DATABASE() AS db') return [{ db: 'evosense' }];
            if (sql.includes('information_schema.COLUMNS')) return [{ s: 'evosense' }]; // schema lookups are cached per process, so always advertise it
            if (/FROM `evosense`\.devices WHERE imei/.test(sql)) return trackerImeis.includes(String(a[0])) ? [{ id: 9 }] : [];
            return [];
          };
          return {
            all: rows as never,
            first: (async () => (await rows())[0] ?? null) as never,
            run: async () => {
              if (sql.startsWith('INSERT INTO fleet_app_devices')) {
                if ([...appDevices.values()].some((d) => d.imei === a[1])) return {}; // unique key: the adapter reports a failed write as {}
                appDevices.set(String(a[0]), { imei: String(a[1]), payload: String(a[3]) });
                return { affectedRows: 1 };
              }
              if (sql.startsWith('UPDATE fleet_app_devices')) {
                const id = String(a[3]);
                if (appDevices.has(id)) appDevices.set(id, { imei: appDevices.get(id)!.imei, payload: String(a[1]) });
                return { affectedRows: 1 };
              }
              if (sql.startsWith('DELETE FROM fleet_app_devices')) appDevices.delete(String(a[0]));
              return { affectedRows: 1 };
            },
          };
        },
      };
    },
  };
  return { db, appDevices };
}

const user = (over: Partial<AuthUser> = {}): AuthUser =>
  ({ id: 'u1', name: 'Test', email: 't@example.test', role: 'admin', tenantId: 'company-parent', status: 'active', createdAt: '', permissions: [], ...over }) as AuthUser;
function login(u: AuthUser) {
  const token = `token-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}
async function call(db: D1Like, token: string | null, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.get('/api/devices', getDevicesController);
  app.post('/api/devices', createDeviceController);
  app.put('/api/devices/:id', updateDeviceController);
  app.delete('/api/devices/:id', deleteDeviceController);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: db });
}

test('a created device is stored in its own table and shows up in the list', async () => {
  const { db, appDevices } = fakeDb();
  const t = login(user());
  const res = await call(db, t, 'POST', '/api/devices', { name: 'Van tracker', imei: '356000000000001', tenantId: 'company-acme' });
  assert.equal(res.status, 201);
  assert.equal(appDevices.size, 1);
  const list = (await (await call(db, t, 'GET', '/api/devices')).json()) as FleetDevice[];
  assert.deepEqual(list.map((d) => d.name), ['Van tracker']);
  assert.equal(list[0].unitSystem, 'metric');
});

test('the same IMEI can not be added twice, even with spaces around it', async () => {
  const { db, appDevices } = fakeDb();
  const t = login(user());
  assert.equal((await call(db, t, 'POST', '/api/devices', { name: 'A', imei: '356000000000001' })).status, 201);
  const again = await call(db, t, 'POST', '/api/devices', { name: 'B', imei: ' 356000000000001 ' });
  assert.equal(again.status, 409);
  assert.match(((await again.json()) as { error: string }).error, /already exists/);
  assert.equal(appDevices.size, 1);
});

test('an IMEI the ingestion backend already registered is refused', async () => {
  const { db, appDevices } = fakeDb(['356000000000002']);
  const res = await call(db, login(user()), 'POST', '/api/devices', { name: 'A', imei: '356000000000002' });
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /tracker/);
  assert.equal(appDevices.size, 0);
});

test('bad IMEI, missing name, unknown or foreign company, missing permission', async () => {
  const { db } = fakeDb();
  const t = login(user());
  assert.equal((await call(db, t, 'POST', '/api/devices', { name: 'A', imei: '123' })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/devices', { name: ' ', imei: '356000000000003' })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/devices', { name: 'A', imei: '356000000000003', tenantId: 'nope' })).status, 404);
  const acme = login(user({ tenantId: 'company-acme' }));
  assert.equal((await call(db, acme, 'POST', '/api/devices', { name: 'A', imei: '356000000000003', tenantId: 'company-other' })).status, 403);
  const viewer = login(user({ role: 'viewer', permissions: ['devices.view'] as AuthUser['permissions'] }));
  assert.equal((await call(db, viewer, 'POST', '/api/devices', { name: 'A', imei: '356000000000003' })).status, 403);
});

test('rename and delete work on an app device and are scoped to the company', async () => {
  const { db, appDevices } = fakeDb();
  const t = login(user());
  const made = (await (await call(db, t, 'POST', '/api/devices', { name: 'A', imei: '356000000000004', tenantId: 'company-acme' })).json()) as FleetDevice;
  assert.equal((await call(db, t, 'PUT', `/api/devices/${made.id}`, { name: 'Renamed' })).status, 200);
  assert.equal(JSON.parse([...appDevices.values()][0].payload).name, 'Renamed');
  const other = login(user({ tenantId: 'company-other' }));
  assert.equal((await call(db, other, 'DELETE', `/api/devices/${made.id}`)).status, 403);
  assert.equal((await call(db, t, 'DELETE', `/api/devices/${made.id}`)).status, 200);
  assert.equal(appDevices.size, 0);
  assert.equal((await call(db, t, 'DELETE', `/api/devices/${made.id}`)).status, 404);
});
