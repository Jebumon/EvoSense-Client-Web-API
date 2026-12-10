import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Asset, AuthUser, Driver } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { createDriverController, deleteDriverController } from '../src/controllers/driverController';

const company = (id: string, parent: string | null) => ({ id, name: id, parentCompanyId: parent, status: 'active', createdAt: '' });
const driver = (id: string, tenantId: string, licenseNumber = 'L-1'): Driver => ({ id, name: `Driver ${id}`, email: 'd@example.test', phone: '1', licenseNumber, status: 'active', assignedDevices: [], createdAt: '', tenantId });

/** Fake MySQL with payload tables; `ignoreWrites` simulates statements that silently fail. */
function fakeDb(opts: { drivers?: Driver[]; assets?: Asset[]; ignoreWrites?: boolean } = {}) {
  const drivers = opts.drivers ?? [];
  const assets = opts.assets ?? [];
  const companies = [company('company-parent', null), company('company-acme', 'company-parent'), company('company-other', 'company-parent')];
  const tables: Record<string, Array<{ id: string }>> = { drivers, assets };
  const db: D1Like = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            all: (async () => {
              if (sql === 'SELECT payload FROM companies') return companies.map((p) => ({ payload: JSON.stringify(p) }));
              const t = /^SELECT payload FROM (\w+)$/.exec(sql)?.[1];
              return t && tables[t] ? tables[t].map((p) => ({ payload: JSON.stringify(p) })) : [];
            }) as never,
            first: (async () => {
              const t = /^SELECT id FROM (\w+) WHERE id = \?$/.exec(sql)?.[1];
              if (t && tables[t]) return tables[t].find((r) => r.id === args[0]) ?? null;
              const p = /^SELECT payload FROM (\w+) WHERE id = \?$/.exec(sql)?.[1];
              const found = p && tables[p] ? tables[p].find((r) => r.id === args[0]) : undefined;
              return found ? { payload: JSON.stringify(found) } : null;
            }) as never,
            run: async () => {
              if (opts.ignoreWrites) return {};
              const ins = /^INSERT INTO (\w+)/.exec(sql)?.[1];
              if (ins && tables[ins]) {
                const next = JSON.parse(String(args[1])) as { id: string };
                const i = tables[ins].findIndex((r) => r.id === next.id);
                if (i >= 0) tables[ins][i] = next;
                else tables[ins].push(next);
              }
              const del = /^DELETE FROM (\w+)/.exec(sql)?.[1];
              if (del && tables[del]) {
                const i = tables[del].findIndex((r) => r.id === args[0]);
                if (i >= 0) tables[del].splice(i, 1);
              }
              return {};
            },
          };
        },
      };
    },
  };
  return { db, drivers, assets };
}

function user(over: Partial<AuthUser> = {}): AuthUser {
  return { id: 'u1', name: 'Test', email: 't@example.test', role: 'admin', tenantId: 'company-parent', status: 'active', createdAt: '', permissions: [], ...over } as AuthUser;
}
function login(u: AuthUser): string {
  const token = `token-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}
async function call(method: 'POST' | 'DELETE', path: string, token: string | null, body: unknown, db: D1Like) {
  const app = new Hono();
  app.post('/api/drivers', createDriverController);
  app.delete('/api/drivers/:id', deleteDriverController);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(path, { method, headers, body: method === 'POST' ? JSON.stringify(body) : undefined }, { DB: db });
}
const valid = { name: 'Sam', email: 'sam@example.test', phone: '555', licenseNumber: 'AB-123', tenantId: 'company-acme' };
const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

test('create driver: saved and returned for the chosen company', async () => {
  const { db, drivers } = fakeDb();
  const res = await call('POST', '/api/drivers', login(user()), valid, db);
  assert.equal(res.status, 201);
  assert.equal(drivers.length, 1);
  assert.equal((drivers[0] as Driver).tenantId, 'company-acme');
});

test('create driver: each missing field has its own message', async () => {
  const { db } = fakeDb();
  const token = login(user());
  assert.match(await errorOf(await call('POST', '/api/drivers', token, { ...valid, name: '' }, db)), /Name is required/);
  assert.match(await errorOf(await call('POST', '/api/drivers', token, { ...valid, email: 'nope' }, db)), /not a valid email/);
  assert.match(await errorOf(await call('POST', '/api/drivers', token, { ...valid, phone: '' }, db)), /Phone is required/);
  assert.match(await errorOf(await call('POST', '/api/drivers', token, { ...valid, licenseNumber: '' }, db)), /Licence number is required/);
});

test('create driver: duplicate licence in a company is 409 and names the driver', async () => {
  const { db } = fakeDb({ drivers: [driver('drv-1', 'company-acme', 'AB-123')] });
  const res = await call('POST', '/api/drivers', login(user()), valid, db);
  assert.equal(res.status, 409);
  assert.match(await errorOf(res), /already exists.*Driver drv-1/);
});

test('create driver: unknown company 404, a customer cannot add to another company 403, viewer 403, no session 401', async () => {
  const { db } = fakeDb();
  assert.equal((await call('POST', '/api/drivers', login(user()), { ...valid, tenantId: 'company-nope' }, db)).status, 404);
  assert.equal((await call('POST', '/api/drivers', login(user({ tenantId: 'company-acme' })), { ...valid, tenantId: 'company-other' }, db)).status, 403);
  assert.equal((await call('POST', '/api/drivers', login(user({ role: 'viewer', permissions: ['drivers.view'] as AuthUser['permissions'] })), valid, db)).status, 403);
  assert.equal((await call('POST', '/api/drivers', null, valid, db)).status, 401);
});

test('create driver: a database that ignores the write is reported as 500', async () => {
  const { db, drivers } = fakeDb({ ignoreWrites: true });
  const res = await call('POST', '/api/drivers', login(user()), valid, db);
  assert.equal(res.status, 500);
  assert.match(await errorOf(res), /did not save the driver/);
  assert.equal(drivers.length, 0);
});

test('delete driver: removes the row and frees the assets that used it', async () => {
  const asset = { id: 'asset-1', name: 'Truck', type: 'cargo', status: 'active', location: '', createdAt: '', tenantId: 'company-acme', driverId: 'drv-1' } as Asset;
  const { db, drivers, assets } = fakeDb({ drivers: [driver('drv-1', 'company-acme')], assets: [asset] });
  const res = await call('DELETE', '/api/drivers/drv-1', login(user()), undefined, db);
  assert.equal(res.status, 200);
  assert.equal(drivers.length, 0);
  assert.equal(assets[0].driverId, '');
});

test('delete driver: unknown 404, another company 404, viewer 403, ignored delete 500', async () => {
  const { db } = fakeDb({ drivers: [driver('drv-1', 'company-other')] });
  assert.equal((await call('DELETE', '/api/drivers/nope', login(user()), undefined, db)).status, 404);
  assert.equal((await call('DELETE', '/api/drivers/drv-1', login(user({ tenantId: 'company-acme' })), undefined, db)).status, 404);
  assert.equal((await call('DELETE', '/api/drivers/drv-1', login(user({ role: 'viewer', permissions: ['drivers.view'] as AuthUser['permissions'] })), undefined, db)).status, 403);
  const stuck = fakeDb({ drivers: [driver('drv-2', 'company-acme')], ignoreWrites: true });
  const res = await call('DELETE', '/api/drivers/drv-2', login(user()), undefined, stuck.db);
  assert.equal(res.status, 500);
  assert.match(await errorOf(res), /did not delete this driver/);
});
