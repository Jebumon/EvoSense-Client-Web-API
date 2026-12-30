import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AuthUser, DeviceModelsPage, UserRole } from '@evosensefleet/shared';
import type { D1Like, UserRecord } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { companies } from '../src/repositories/companyRepository';
import { users } from '../src/repositories/userRepository';
import deviceModelRoutes from '../src/routes/deviceModels';
import { giveModelPermissions, modelMatches, readModelInput } from '../src/services/deviceModelService';
import { sanitizePermissions } from '../src/services/permissionService';

const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64')}`;

/** Fake MySQL with the app's tables and the tracker server's database `trk`. */
const tables = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string) => tables.get(name) ?? tables.set(name, new Map()).get(name)!;
let failing = '';
const COLUMNS: Record<string, string[]> = {
  fleet_device_models: ['id', 'tenant_id', 'payload', 'updated_at'],
  fleet_images: ['id', 'mime', 'data', 'created_at'],
  fleet_settings: ['name', 'value', 'updated_at'],
  fleet_app_events: ['id', 'tenant_id', 'payload', 'created_at'],
  users: ['id', 'payload', 'updated_at'],
};
const db = {
  exec: async () => ({}),
  prepare: (sql: string) => ({
    bind: (...a: unknown[]) => {
      const rows = (): unknown[] => {
        if (failing && sql.includes(failing)) return [];
        if (sql.startsWith('SELECT DATABASE()')) return [{ db: 'app' }];
        if (/TABLE_SCHEMA AS s/.test(sql)) return [{ s: 'trk' }];
        if (/information_schema\.TABLES/.test(sql)) return tables.has(String(a[1] ?? 'none')) ? [{}] : [];
        if (sql.startsWith('SELECT (SELECT COUNT(*)')) return [{ total: String(table('fleet_device_models').size), enforce: table('fleet_settings').get('accept_only_listed_models')?.value ?? null }];
        if (sql.startsWith('SELECT COUNT(*) AS done')) return [{ done: table('fleet_settings').has('model_permissions_given') ? 1 : 0 }];
        if (/`trk`\.devices/.test(sql)) return Array.from(table('trk.devices').values());
        const name = /FROM (?:`trk`\.)?(\w+)/.exec(sql)?.[1] ?? '';
        if (!tables.has(name)) return [];
        if (/WHERE id = 1/.test(sql)) return [table(name).get('1')].filter(Boolean);
        return /WHERE id = \?/.test(sql) ? [table(name).get(String(a[0]))].filter(Boolean) : Array.from(table(name).values());
      };
      return {
        all: async () => rows(),
        first: async () => rows()[0] ?? null,
        run: async () => {
          if (sql.includes('device_model_rules')) table('device_model_rules').set('1', { payload: a[0] });
          const into = /^INSERT INTO (\w+)/.exec(sql)?.[1];
          if (into && COLUMNS[into]) table(into).set(String(a[0]), Object.fromEntries(COLUMNS[into].map((c, i) => [c, a[i]])));
          const from = /^DELETE FROM (\w+)/.exec(sql)?.[1];
          if (from) table(from).delete(String(a[0]));
          return { affectedRows: 1 };
        },
      };
    },
  }),
} as unknown as D1Like;

const app = new Hono();
app.route('/api/device-models', deviceModelRoutes);
const call = async (as: string, method: string, path: string, body?: unknown) => {
  const res = await app.request(`/api/device-models${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${as}` }, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: db });
  return { status: res.status, body: (await res.json()) as any };
};
function signedIn(id: string, role: UserRole, tenantId = 'company-parent') {
  const user = { id, name: id, email: `${id}@example.test`, role, tenantId, status: 'active', createdAt: '', permissions: sanitizePermissions([], role) } as AuthUser;
  sessions.set(id, { user, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
}
const tracker = (id: number, imei: string, model: string | null) => table('trk.devices').set(String(id), { id, imei, device_model: model, customer_id: 'company-parent', status: 'ACTIVE' });
const rules = () => JSON.parse(String(table('device_model_rules').get('1')?.payload));

tracker(1, '353816058851462', 'AT240');
tracker(2, '865190075127780', null);

beforeEach(() => {
  for (const name of [...tables.keys()]) if (name !== 'trk.devices') tables.delete(name);
  table('device_model_rules');
  table('device_refusals').set('1', { imei: '111111111111111', model: 'X1', protocol: 'gt06', ip_address: '203.0.113.5', first_at: '2026-12-01 10:00:00.000', last_at: '2026-12-02 10:00:00.000', attempts: 4 });
  failing = '';
  companies.clear();
  for (const id of ['company-parent', 'company-a', 'company-b']) companies.set(id, { id, name: id, parentCompanyId: id === 'company-parent' ? null : 'company-parent', status: 'active', createdAt: '' });
  signedIn('hq', 'manager');
  signedIn('a', 'manager', 'company-a');
  signedIn('b', 'manager', 'company-b');
  signedIn('op', 'operator');
});

test('input: tidied, the name is the code when nothing else is given, wrong IMEI starts are refused', () => {
  assert.deepEqual(readModelInput({ name: ' At240 ' }), { name: 'At240', manufacturer: '', notes: '', active: true, codes: ['AT240'], imeiPrefixes: [] });
  assert.deepEqual((readModelInput({ name: 'GS900', imeiPrefixes: ['86519007', '86519007'] }) as { codes: string[] }).codes, []);
  assert.match(String(readModelInput({ name: 'x', imeiPrefixes: ['123'] })), /8 to 15 digits/);
  assert.equal(readModelInput({}), 'Name is required');
  assert.ok(modelMatches({ codes: ['ES200BLE4G-PLUS'], imeiPrefixes: [] }, { model: 'ES200BLE4G' }));
});

test('a manager creates a model; the tracker server gets it; an operator can only look', async () => {
  assert.equal((await call('op', 'POST', '', { name: 'AT240' })).status, 403);
  const made = await call('hq', 'POST', '', { name: 'AT240', manufacturer: 'Astra' });
  assert.equal(made.status, 201);
  assert.deepEqual(rules(), { enforce: false, models: [{ name: 'AT240', codes: ['AT240'], imeiPrefixes: [] }] });
  assert.equal((await call('hq', 'POST', '', { name: 'at240' })).status, 409);
  const page = (await call('op', 'GET', '')).body as DeviceModelsPage;
  assert.deepEqual([page.models[0].deviceCount, page.canEnforce, page.trackerReady], [1, false, true]);
  assert.deepEqual(page.unmatched.map((d) => d.imei), ['865190075127780']);
  assert.deepEqual([page.refused[0].attempts, page.refused[0].lastAt], [4, '2026-12-02T10:00:00.000Z']);
  assert.equal(table('fleet_app_events').size, 1);
});

test('companies: a company sees its own and the parent company\'s models, and changes only its own', async () => {
  const hq = (await call('hq', 'POST', '', { name: 'HQ' })).body;
  const a = (await call('a', 'POST', '', { name: 'A' })).body;
  assert.deepEqual((await call('b', 'GET', '')).body.models.map((m: { name: string }) => m.name), ['HQ']);
  assert.deepEqual((await call('a', 'GET', '')).body.models.map((m: { canEdit: boolean }) => m.canEdit), [true, false]);
  assert.equal((await call('a', 'GET', '')).body.refused.length, 0);
  assert.equal((await call('a', 'PUT', `/${hq.id}`, { name: 'Mine' })).status, 403);
  assert.equal((await call('b', 'DELETE', `/${a.id}`)).status, 404);
  assert.equal((await call('a', 'PUT', '/acceptance', { enforce: true })).status, 403);
  assert.equal((await call('hq', 'DELETE', `/${a.id}`)).status, 200);
});

test('only accept listed models: warns before cutting devices off, also on later changes, and never with an empty list', async () => {
  assert.equal((await call('hq', 'PUT', '/acceptance', { enforce: true })).status, 409);
  const at = (await call('hq', 'POST', '', { name: 'AT240' })).body;
  const warned = await call('hq', 'PUT', '/acceptance', { enforce: true });
  assert.deepEqual([warned.status, warned.body.code, warned.body.count], [409, 'would_cut_off', 1]);
  assert.equal(rules().enforce, false);
  const gs = (await call('hq', 'POST', '', { name: 'GS900', imeiPrefixes: ['86519007'] })).body;
  assert.equal((await call('hq', 'PUT', '/acceptance', { enforce: true })).status, 200);
  assert.equal(rules().enforce, true);
  assert.equal((await call('hq', 'PUT', `/${gs.id}`, { name: 'GS900', imeiPrefixes: ['86519007'], active: false })).body.code, 'would_cut_off');
  assert.equal((await call('hq', 'DELETE', `/${gs.id}`)).body.code, 'would_cut_off');
  assert.equal((await call('hq', 'DELETE', `/${gs.id}?confirm=1`)).status, 200);
  const last = await call('hq', 'DELETE', `/${at.id}?confirm=1`);
  assert.equal(last.status, 409);
  assert.match(last.body.error, /last active model/);
});

test('a database that does not answer never changes what the tracker server accepts', async () => {
  await call('hq', 'POST', '', { name: 'AT240' });
  const before = JSON.stringify(rules());
  for (const part of ['SELECT (SELECT', 'SELECT payload FROM fleet_device_models']) {
    failing = part;
    assert.equal((await call('hq', 'GET', '')).status, 503);
    assert.equal(JSON.stringify(rules()), before);
  }
});

test('pictures: kept, replaced, removed; other files are refused whatever they claim to be', async () => {
  const m = (await call('hq', 'POST', '', { name: 'AT240' })).body;
  for (const bad of ['x', PNG.replace('iVBO', 'AAAA'), `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`, `data:image/png;base64,${'A'.repeat(700_000)}`]) {
    assert.equal((await call('hq', 'PUT', `/${m.id}/image`, { image: bad })).status, 400);
  }
  const url = (await call('hq', 'PUT', `/${m.id}/image`, { image: PNG })).body.imageUrl as string;
  const picture = await app.request(url, {}, { DB: db });
  assert.deepEqual([picture.status, picture.headers.get('content-type'), (await picture.arrayBuffer()).byteLength], [200, 'image/png', 11]);
  assert.notEqual((await call('hq', 'PUT', `/${m.id}/image`, { image: PNG })).body.imageUrl, url);
  assert.equal((await app.request(url, {}, { DB: db })).status, 404);
  assert.equal((await call('op', 'PUT', `/${m.id}/image`, { image: null })).status, 403);
  assert.equal((await call('hq', 'PUT', `/${m.id}/image`, { image: null })).body.imageUrl, null);
  assert.equal(table('fleet_images').size, 0);
});

test('existing users get the new permissions once, to match what they may do with devices', async () => {
  users.clear();
  const add = (id: string, role: UserRole, permissions: string[]) => users.set(id, { id, name: id, email: id, role, tenantId: 'company-parent', status: 'active', createdAt: '', permissions, passwordHash: '' } as unknown as UserRecord);
  add('m', 'manager', ['devices.view', 'devices.create']);
  add('v', 'operator', ['devices.view', 'devices.create']);
  add('n', 'manager', ['drivers.view']);
  assert.equal(await giveModelPermissions(db), 2);
  assert.deepEqual(users.get('m')!.permissions.slice(2), ['models.view', 'models.create']);
  assert.deepEqual(users.get('v')!.permissions.slice(2), ['models.view']);
  users.get('m')!.permissions = ['devices.view'] as never;
  assert.equal(await giveModelPermissions(db), 0, 'taking them away later sticks');
});
