import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { D1Like, UserRecord } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { companies } from '../src/repositories/companyRepository';
import { assets } from '../src/repositories/deviceRepository';
import { users } from '../src/repositories/userRepository';
import companyRoutes from '../src/routes/companies';
import dataRoutes from '../src/routes/data';
import telemetryRoutes from '../src/routes/telemetry';
import userRoutes from '../src/routes/users';
import { sanitizePermissions } from '../src/services/permissionService';
import { hydrateStateIfNeeded } from '../src/services/stateService';
import { ensureFirstSuperUser } from '../src/services/superUserService';

/** Fake MySQL that, like the real adapter, answers a failed query with "nothing". */
function fakeDb() {
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  const table = (name: string) => tables.get(name) ?? tables.set(name, new Map()).get(name)!;
  const state = { failing: false, failOnce: '', oldState: null as string | null };
  const db = {
    exec: async () => ({}),
    prepare: (sql: string) => ({
      bind: (...a: unknown[]) => {
        const name = /(?:FROM|INTO|UPDATE) (\w+)/.exec(sql)?.[1] ?? '';
        const rows = () => {
          if (state.failing) return [];
          if (state.failOnce && sql.startsWith(state.failOnce)) {
            state.failOnce = '';
            return [];
          }
          if (name === 'app_state') return state.oldState ? [{ payload: state.oldState }] : [];
          if (/COUNT\(\*\) AS count/.test(sql)) return [{ count: String(table(name).size) }];
          return /WHERE id = \?/.test(sql) ? [table(name).get(String(a[0]))].filter(Boolean) : Array.from(table(name).values());
        };
        return {
          all: async () => rows(),
          first: async () => rows()[0] ?? null,
          run: async () => {
            if (state.failing) return {};
            if (/^(INSERT|REPLACE) INTO/.test(sql)) table(name).set(String(a[0]), { id: a[0], token: a[0], device_id: a[0], payload: a[1], updated_at: a[2], expires_at: a[2] });
            if (/^DELETE FROM/.test(sql)) table(name).delete(String(a[0]));
            return { affectedRows: 1 };
          },
        };
      },
    }),
  } as unknown as D1Like;
  const put = (name: string, id: string, payload: unknown) => table(name).set(id, { id, payload: JSON.stringify(payload), updated_at: 't' });
  return { db, table, put, state };
}

let store = fakeDb();
const hydrate = () => hydrateStateIfNeeded({ env: { DB: store.db } } as unknown as Context);
const app = new Hono();
app.use('*', async (_c, next) => {
  await hydrate();
  await next();
});
app.route('/api/companies', companyRoutes);
app.route('/api/users', userRoutes);
app.route('/api/telemetry', telemetryRoutes);
app.route('/api', dataRoutes);
const call = (method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: body ? JSON.stringify(body) : undefined }, { DB: store.db });

const person = (id: string, role: 'admin' | 'super_user') => ({ id, name: id, email: `${id}@example.test`, role, tenantId: 'company-parent', status: 'active', createdAt: '', permissions: sanitizePermissions([], role), passwordHash: 'x' }) as unknown as UserRecord;
const asset = (id: string) => ({ id, name: id, type: 'cargo', status: 'active', deviceId: '', location: '', value: 0, createdAt: '', tenantId: 'company-parent' });

function fill() {
  store.put('companies', 'company-parent', { id: 'company-parent', name: 'Parent', parentCompanyId: null, status: 'active', createdAt: '' });
  store.put('users', 'root', person('root', 'super_user'));
  store.put('users', 'u-admin', person('u-admin', 'admin'));
  store.put('assets', 'asset-001', asset('asset-001'));
  store.table('sessions').set('t', { token: 't', payload: JSON.stringify(person('root', 'super_user')), expires_at: new Date(Date.now() + 3_600_000).toISOString() });
}

beforeEach(() => {
  store = fakeDb();
  for (const map of [companies, users, assets, sessions]) map.clear();
});

test('deleted seeded users and assets stay deleted, also after a failed database read', async () => {
  fill();
  assert.equal((await call('DELETE', '/api/users/u-admin')).status, 200);
  assert.equal((await call('DELETE', '/api/assets/asset-001')).status, 200);
  store.state.failing = true;
  await hydrate();
  assert.ok(users.has('root'), 'a failed read keeps the users already loaded');
  store.state.failing = false;
  // One failed read, as when the server starts while the database is busy; writes still work.
  users.clear();
  store.state.failOnce = 'SELECT payload FROM users';
  await hydrate();
  store.state.oldState = JSON.stringify({ companies: [], users: [person('u-admin', 'admin')], devices: [], drivers: [], assets: [asset('asset-001')], alerts: [] });
  store.state.failOnce = 'SELECT COUNT(*) AS count FROM companies';
  await hydrate();
  await hydrate();
  assert.deepEqual(Array.from(store.table('users').keys()), ['root']);
  assert.equal(store.table('assets').size, 0);
});

test('creating things and telemetry save only their own rows, so nothing deleted meanwhile comes back', async () => {
  fill();
  // What another request still has in memory while the rows are being deleted.
  const stale = new Hono();
  stale.use('*', async (_c, next) => {
    await hydrate();
    store.table('users').delete('u-admin');
    store.table('assets').delete('asset-001');
    await next();
  });
  stale.route('/api/companies', companyRoutes);
  stale.route('/api/telemetry', telemetryRoutes);
  stale.route('/api', dataRoutes);
  const send = (path: string, body: unknown) => {
    fill();
    return stale.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, body: JSON.stringify(body) }, { DB: store.db });
  };
  for (const [path, body, status] of [
    ['/api/assets', { name: 'New', type: 'cargo' }, 201],
    ['/api/companies', { name: 'New', parentCompanyId: 'company-parent' }, 201],
    ['/api/telemetry/device', { deviceId: 'D1', battery: 5, temperature: 20, speed: 0 }, 200],
  ] as const) {
    assert.equal((await send(path, body)).status, status, path);
    assert.equal(store.table('users').has('u-admin'), false, path);
    assert.equal(store.table('assets').has('asset-001'), false, path);
  }
  assert.equal(store.table('assets').size, 1);
  assert.equal(store.table('companies').size, 3, 'parent, the new one and On Stock');
  assert.deepEqual([store.table('devices').size, store.table('alerts').size, store.table('device_events').size], [1, 1, 1]);
});

test('the old single-row state is moved only into a database that is really empty', async () => {
  store.state.oldState = JSON.stringify({ companies: [], users: [person('u-old', 'admin')], devices: [], drivers: [], assets: [asset('asset-old')], alerts: [] });
  await hydrate();
  assert.ok(store.table('users').has('u-old'));
  assert.ok(store.table('companies').has('company-parent'));
  store.table('users').delete('u-old');
  store.put('users', 'root', person('root', 'super_user'));
  store.table('companies').clear();
  await hydrate();
  assert.equal(store.table('users').has('u-old'), false);
});

test('a new database starts with the parent company and no demo data; the first Super User is created', async () => {
  await hydrate();
  assert.deepEqual([store.table('companies').size, store.table('users').size, store.table('assets').size, store.table('drivers').size], [1, 0, 0, 0]);
  const env = { SUPER_USER_EMAIL: 'root@example.test', SUPER_USER_PASSWORD: 'long-enough' };
  store.state.failing = true;
  assert.equal(await ensureFirstSuperUser(store.db, env), 'skipped');
  store.state.failing = false;
  assert.equal(await ensureFirstSuperUser(store.db, { ...env, SUPER_USER_PASSWORD: 'admin123' }), 'failed');
  assert.equal(await ensureFirstSuperUser(store.db, env), 'created');
});
