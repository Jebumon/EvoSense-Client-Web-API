import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Asset, AuthUser, Driver } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { deleteAssetController, updateAssetController } from '../src/controllers/readController';

const company = (id: string, parent: string | null) => ({ id, name: id, parentCompanyId: parent, status: 'active', createdAt: '' });
const asset = (over: Partial<Asset> = {}): Asset => ({ id: 'asset-1', name: 'Truck', type: 'cargo', status: 'active', location: '', value: 10, createdAt: '', tenantId: 'company-acme', ...over });
const driver = (id: string, tenantId: string): Driver => ({ id, name: `Driver ${id}`, email: '', phone: '', licenseNumber: '', status: 'active', assignedDevices: [], createdAt: '', tenantId });

/** A fake MySQL with payload tables; `keepDeletedRows` simulates a DELETE that silently fails. */
function fakeDb(opts: { assets?: Asset[]; drivers?: Driver[]; keepDeletedRows?: boolean } = {}) {
  const assets = opts.assets ?? [asset()];
  const drivers = opts.drivers ?? [driver('drv-acme', 'company-acme'), driver('drv-other', 'company-other')];
  const companies = [company('company-parent', null), company('company-acme', 'company-parent'), company('company-other', 'company-parent')];
  const writes: Array<{ sql: string; args: unknown[] }> = [];
  const db: D1Like = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          const rows = async (): Promise<unknown[]> => {
            if (sql === 'SELECT payload FROM companies') return companies.map((p) => ({ payload: JSON.stringify(p) }));
            if (sql === 'SELECT payload FROM assets') return assets.map((p) => ({ payload: JSON.stringify(p) }));
            if (sql === 'SELECT payload FROM drivers') return drivers.map((p) => ({ payload: JSON.stringify(p) }));
            return [];
          };
          return {
            all: rows as never,
            first: (async () => (sql.startsWith('SELECT id FROM assets') ? assets.find((a) => a.id === args[0]) ?? null : null)) as never,
            run: async () => {
              writes.push({ sql, args });
              if (sql.startsWith('DELETE FROM assets') && !opts.keepDeletedRows) {
                const i = assets.findIndex((a) => a.id === args[0]);
                if (i >= 0) assets.splice(i, 1);
              }
              if (sql.startsWith('INSERT INTO assets')) {
                const next = JSON.parse(String(args[1])) as Asset;
                const i = assets.findIndex((a) => a.id === next.id);
                if (i >= 0) assets[i] = next;
              }
              return {};
            },
          };
        },
      };
    },
  };
  return { db, writes, assets };
}

function user(over: Partial<AuthUser> = {}): AuthUser {
  return { id: 'u1', name: 'Test', email: 't@example.test', role: 'admin', tenantId: 'company-parent', status: 'active', createdAt: '', permissions: [], ...over } as AuthUser;
}
function login(u: AuthUser): string {
  const token = `token-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}
async function call(method: 'PUT' | 'DELETE', token: string | null, body: unknown, db: D1Like) {
  const app = new Hono();
  app.put('/api/assets/:id', updateAssetController);
  app.delete('/api/assets/:id', deleteAssetController);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request('/api/assets/asset-1', { method, headers, body: method === 'PUT' ? JSON.stringify(body) : undefined }, { DB: db });
}

test('update asset: no session is 401, a viewer is 403', async () => {
  const { db } = fakeDb();
  assert.equal((await call('PUT', null, { name: 'X' }, db)).status, 401);
  assert.equal((await call('PUT', login(user({ role: 'viewer', permissions: ['assets.view'] as AuthUser['permissions'] })), { name: 'X' }, db)).status, 403);
});

test('update asset: settings are saved to the asset row only', async () => {
  const { db, writes, assets } = fakeDb();
  const res = await call('PUT', login(user()), { name: ' Cold truck ', type: 'refrigeration', status: 'maintenance', location: 'Depot', value: 2500 }, db);
  assert.equal(res.status, 200);
  assert.equal(assets[0].name, 'Cold truck');
  assert.equal(assets[0].status, 'maintenance');
  assert.equal(assets[0].value, 2500);
  assert.deepEqual(writes.map((w) => w.sql.split(' ').slice(0, 3).join(' ')), ['INSERT INTO assets', 'INSERT INTO fleet_app_events']);
});

test('update asset: bad status, empty name and bad value are 400', async () => {
  const { db } = fakeDb();
  const token = login(user());
  assert.equal((await call('PUT', token, { status: 'broken' }, db)).status, 400);
  assert.equal((await call('PUT', token, { name: '  ' }, db)).status, 400);
  assert.equal((await call('PUT', token, { value: 'abc' }, db)).status, 400);
});

test('update asset: a driver of the same company can be assigned and removed', async () => {
  const { db, assets } = fakeDb();
  const token = login(user());
  assert.equal((await call('PUT', token, { driverId: 'drv-acme' }, db)).status, 200);
  assert.equal(assets[0].driverId, 'drv-acme');
  assert.equal((await call('PUT', token, { driverId: null }, db)).status, 200);
  assert.equal(assets[0].driverId, '');
});

test('update asset: a driver of another company or an unknown driver is refused', async () => {
  const { db, assets } = fakeDb();
  const token = login(user());
  assert.equal((await call('PUT', token, { driverId: 'drv-other' }, db)).status, 400);
  assert.equal((await call('PUT', token, { driverId: 'drv-nobody' }, db)).status, 404);
  assert.equal(assets[0].driverId, undefined);
});

test('delete asset: removes the row', async () => {
  const { db, assets } = fakeDb();
  assert.equal((await call('DELETE', login(user()), undefined, db)).status, 200);
  assert.equal(assets.length, 0);
});

test('delete asset: a DELETE the database silently ignored is reported, not hidden', async () => {
  const { db, assets } = fakeDb({ keepDeletedRows: true });
  const res = await call('DELETE', login(user()), undefined, db);
  assert.equal(res.status, 500);
  assert.equal(assets.length, 1);
});

test('update asset: a vehicle takes a registration number and VIN, tidied up; other assets do not', async () => {
  const { db, assets } = fakeDb({ assets: [asset({ type: 'Car' })] });
  const token = login(user());
  assert.equal((await call('PUT', token, { registrationNumber: ' ab12  cde ', vin: 'wdb-9634031l123456' }, db)).status, 200);
  assert.equal(assets[0].registrationNumber, 'AB12 CDE');
  assert.equal(assets[0].vin, 'WDB9634031L123456');
  assert.equal((await call('PUT', token, { vin: 'WDB9634031L12345O' }, db)).status, 400); // the letter O
  assert.equal((await call('PUT', token, { registrationNumber: '<b>' }, db)).status, 400);
  assert.equal((await call('PUT', token, { vin: '', name: 'Car' }, db)).status, 200);
  assert.equal(assets[0].vin, undefined);
  assert.equal(assets[0].registrationNumber, 'AB12 CDE');
  assert.equal((await call('PUT', token, { type: 'Generator', registrationNumber: 'X1' }, db)).status, 400);
});
