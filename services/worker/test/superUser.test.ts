import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { FleetEvent, SystemSession, UserPermission, UserRole } from '@evosensefleet/shared';
import type { D1Like, UserRecord } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { companies } from '../src/repositories/companyRepository';
import { users } from '../src/repositories/userRepository';
import authRoutes from '../src/routes/auth';
import systemRoutes from '../src/routes/system';
import userRoutes from '../src/routes/users';
import { hasPermission, sanitizePermissions } from '../src/services/permissionService';
import { touchSession } from '../src/services/presenceService';
import { resetLimiter } from '../src/services/signInLimiter';
import { ensureFirstSuperUser } from '../src/services/superUserService';
import { hashPassword } from '../src/utils/crypto';

/** Fake MySQL: the users and sessions tables, plus everything inserted into the event and sign-in tables. */
function fakeDb() {
  const userRows = new Map<string, string>();
  const sessionRows = new Set<string>();
  const events: FleetEvent[] = [];
  const signIns: Array<{ email: string; ok: number; reason: string | null; ip: string | null }> = [];
  const db = {
    exec: async () => ({}),
    prepare: (sql: string) => ({
      bind: (...a: unknown[]) => ({
        all: async () => [],
        first: async () => {
          const payload = userRows.get(String(a[0]));
          return /FROM users WHERE id/.test(sql) && payload ? { id: a[0], payload } : null;
        },
        run: async () => {
          if (sql.startsWith('INSERT INTO users')) userRows.set(String(a[0]), String(a[1]));
          if (sql.startsWith('DELETE FROM users')) userRows.delete(String(a[0]));
          if (sql.startsWith('REPLACE INTO sessions')) sessionRows.add(String(a[0]));
          if (sql.startsWith('DELETE FROM sessions')) sessionRows.delete(String(a[0]));
          if (sql.startsWith('INSERT INTO fleet_app_events')) events.push(JSON.parse(String(a[2])));
          if (sql.startsWith('INSERT INTO fleet_sign_ins')) signIns.push({ email: String(a[0]), ok: Number(a[3]), reason: a[4] as string | null, ip: a[5] as string | null });
          return { affectedRows: 1 };
        },
      }),
    }),
  } as unknown as D1Like;
  return { db, userRows, sessionRows, events, signIns };
}

let store = fakeDb();
const app = new Hono();
app.use('*', async (c, next) => {
  touchSession(c);
  await next();
});
app.route('/api/auth', authRoutes);
app.route('/api/users', userRoutes);
app.route('/api/system', systemRoutes);

const PASSWORD = 'first-pass-1';
const PASSWORD_HASH = await hashPassword(PASSWORD);
function addUser(id: string, role: UserRole, over: Partial<UserRecord> = {}) {
  const user = { id, name: id, email: `${id}@example.test`, role, tenantId: 'company-parent', status: 'active', createdAt: '', permissions: sanitizePermissions([], role), passwordHash: PASSWORD_HASH, ...over } as UserRecord;
  users.set(id, user);
  store.userRows.set(id, JSON.stringify(user));
  return user;
}
async function call(method: string, path: string, token = '', body?: unknown) {
  const res = await app.request(path, { method, headers: { 'Content-Type': 'application/json', 'X-Real-IP': '203.0.113.7', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: store.db, incoming: { socket: { remoteAddress: '127.0.0.1' } } });
  return { status: res.status, body: (await res.json()) as any };
}
const signIn = async (id: string, password = PASSWORD) => (await call('POST', '/api/auth/login', '', { email: `${id}@example.test`, password })).body.token as string;

beforeEach(() => {
  store = fakeDb();
  resetLimiter();
  users.clear();
  sessions.clear();
  companies.clear();
  companies.set('company-parent', { id: 'company-parent', name: 'Parent', parentCompanyId: null, status: 'active', createdAt: '' });
  companies.set('company-acme', { id: 'company-acme', name: 'Acme', parentCompanyId: 'company-parent', status: 'active', createdAt: '' });
});

test('a Super User has every permission whatever is stored; an Admin has no system permissions unless given', () => {
  assert.ok(hasPermission(addUser('s0', 'super_user', { permissions: ['users.view'] }), 'system.manage'));
  assert.equal(hasPermission(addUser('a', 'admin'), 'system.view'), false);
  assert.ok(hasPermission(addUser('b', 'viewer', { permissions: ['system.view'] as UserPermission[] }), 'system.view'));
});

test('first Super User: created once from the server settings, never again', async () => {
  addUser('a', 'admin');
  const env = { SUPER_USER_EMAIL: 'root@example.test', SUPER_USER_PASSWORD: 'long-enough' };
  assert.equal(await ensureFirstSuperUser(store.db, {}), 'skipped');
  assert.equal(await ensureFirstSuperUser(store.db, { ...env, SUPER_USER_PASSWORD: 'short' }), 'failed');
  assert.equal(await ensureFirstSuperUser(store.db, env), 'created');
  assert.equal(await ensureFirstSuperUser(store.db, { ...env, SUPER_USER_EMAIL: 'other@example.test' }), 'skipped');
  assert.equal(Array.from(users.values()).filter((u) => u.role === 'super_user').length, 1);
});

test('first Super User: an existing account is promoted, not duplicated', async () => {
  addUser('a', 'operator', { tenantId: 'company-acme' });
  assert.equal(await ensureFirstSuperUser(store.db, { SUPER_USER_EMAIL: 'A@example.test', SUPER_USER_PASSWORD: 'long-enough' }), 'promoted');
  assert.equal(users.size, 1);
  assert.equal(users.get('a')!.tenantId, 'company-parent');
});

test('only a Super User can create or promote a Super User', async () => {
  addUser('a', 'admin');
  addUser('o', 'operator');
  addUser('s0', 'super_user');
  const admin = await signIn('a');
  const input = { name: 'S1', email: 's1@example.test', password: PASSWORD, role: 'super_user', tenantId: 'company-acme' };
  assert.equal((await call('POST', '/api/users', admin, input)).status, 403);
  assert.equal((await call('PUT', '/api/users/o', admin, { role: 'super_user' })).status, 403);
  assert.equal(users.get('o')!.role, 'operator', 'a refused change leaves nothing behind');
  const made = await call('POST', '/api/users', await signIn('s0'), input);
  assert.equal(made.status, 201);
  assert.equal(users.get(made.body.id)!.tenantId, 'company-parent');
  assert.equal(users.get(made.body.id)!.superUserBy, 's0');
});

test('hierarchy: 1 cannot touch 0; 0 can delete 1, and what 1 created answers to 0', async () => {
  addUser('s0', 'super_user');
  addUser('s1', 'super_user', { superUserBy: 's0' });
  addUser('s2', 'super_user', { superUserBy: 's1' });
  addUser('a', 'admin');
  const [t0, t1, admin] = [await signIn('s0'), await signIn('s1'), await signIn('a')];
  for (const token of [t1, admin]) {
    assert.equal((await call('DELETE', '/api/users/s0', token)).status, 403);
    assert.equal((await call('PUT', '/api/users/s0', token, { status: 'suspended' })).status, 403);
    assert.equal((await call('PUT', '/api/users/s0', token, { role: 'viewer' })).status, 403);
    assert.equal((await call('PUT', '/api/users/s0/password', token, { password: 'taken-over-1' })).status, 403);
  }
  const s0Session = (await call('GET', '/api/system/sessions', t1)).body.find((s: SystemSession) => s.user.id === 's0');
  assert.equal(s0Session.canSignOut, false);
  assert.equal((await call('POST', `/api/system/sessions/${s0Session.id}/sign-out`, t1)).status, 403);

  assert.equal((await call('DELETE', '/api/users/s1', t0)).status, 200);
  assert.equal(users.get('s2')!.superUserBy, 's0');
  assert.equal((await call('DELETE', '/api/users/s2', t0)).status, 200);
});

test('a Super User can delete themselves only when another active one remains', async () => {
  addUser('s0', 'super_user');
  addUser('s1', 'super_user', { superUserBy: 's0', status: 'suspended' });
  const t0 = await signIn('s0');
  assert.equal((await call('DELETE', '/api/users/s0', t0)).status, 409);
  assert.equal((await call('PUT', '/api/users/s0', t0, { role: 'admin' })).status, 409);
  assert.equal((await call('PUT', '/api/users/s1', t0, { status: 'active' })).status, 200);
  assert.equal((await call('DELETE', '/api/users/s0', t0)).status, 200);
  assert.equal((await call('GET', '/api/auth/me', t0)).status, 401);
});

test('a demoted Super User loses system access at once, in open sessions too', async () => {
  addUser('s0', 'super_user');
  addUser('s1', 'super_user', { superUserBy: 's0' });
  const t1 = await signIn('s1');
  assert.equal((await call('PUT', '/api/users/s1', await signIn('s0'), { role: 'admin' })).status, 200);
  assert.equal(users.get('s1')!.permissions.includes('system.view'), false);
  assert.equal((await call('GET', '/api/system/sessions', t1)).status, 403);
});

test('own password: needs the current one, and ends other sessions but not this one', async () => {
  addUser('v', 'viewer', { tenantId: 'company-acme' });
  const [here, elsewhere] = [await signIn('v'), await signIn('v')];
  assert.equal((await call('PUT', '/api/auth/password', here, { currentPassword: 'wrong', newPassword: 'second-pass-2' })).status, 400);
  assert.equal((await call('PUT', '/api/auth/password', here, { currentPassword: PASSWORD, newPassword: 'short' })).status, 400);
  assert.equal((await call('PUT', '/api/auth/password', here, { currentPassword: PASSWORD, newPassword: 'second-pass-2' })).status, 200);
  assert.equal((await call('GET', '/api/auth/me', here)).status, 200);
  assert.equal((await call('GET', '/api/auth/me', elsewhere)).status, 401);
  assert.equal(await signIn('v'), undefined);
  assert.ok(await signIn('v', 'second-pass-2'));
});

test("someone else's password: Super User may, Admin may not, and a system.manage holder not for a stronger user", async () => {
  addUser('s0', 'super_user');
  addUser('a', 'admin');
  addUser('h', 'viewer', { permissions: ['users.view', 'system.view', 'system.manage'] as UserPermission[] });
  const adminToken = await signIn('a');
  assert.equal((await call('PUT', '/api/users/h/password', adminToken, { password: 'new-pass-123' })).status, 403);
  assert.equal((await call('PUT', '/api/users/a/password', await signIn('h'), { password: 'new-pass-123' })).status, 403);
  assert.equal((await call('PUT', '/api/users/a/password', await signIn('s0'), { password: 'new-pass-123' })).status, 200);
  assert.equal((await call('GET', '/api/auth/me', adminToken)).status, 401);
  assert.ok(await signIn('a', 'new-pass-123'));
});

test('sessions: IP and link time are shown, tokens never; companies are kept apart and Super Users hidden', async () => {
  addUser('s0', 'super_user');
  addUser('h', 'viewer', { tenantId: 'company-acme', permissions: ['system.view'] as UserPermission[] });
  addUser('p', 'viewer');
  const [t0, holder] = [await signIn('s0'), await signIn('h')];
  await signIn('p');
  const all = (await call('GET', '/api/system/sessions', t0)).body as SystemSession[];
  assert.equal(all.length, 3);
  assert.ok(all.every((s) => s.online && s.onlineSince && s.ipAddress === '203.0.113.7'));
  assert.equal(all.filter((s) => s.current).length, 1);
  assert.equal(JSON.stringify(all).includes(t0), false);
  const own = (await call('GET', '/api/system/sessions', holder)).body as SystemSession[];
  assert.deepEqual(own.map((s) => s.user.id), ['h']);
});

test('forced sign-out and normal sign-out both delete the stored session', async () => {
  addUser('s0', 'super_user');
  addUser('v', 'viewer');
  const [t0, victim] = [await signIn('s0'), await signIn('v')];
  const target = ((await call('GET', '/api/system/sessions', t0)).body as SystemSession[]).find((s) => s.user.id === 'v')!;
  assert.equal((await call('POST', `/api/system/sessions/${target.id}/sign-out`, t0)).status, 200);
  assert.equal((await call('GET', '/api/auth/me', victim)).status, 401);
  assert.equal(store.sessionRows.has(victim), false);
  await call('POST', '/api/auth/logout', t0);
  assert.equal(store.sessionRows.size, 0);
});

test('sign-in attempts are recorded with the reason, and password hashes never leave the server', async () => {
  addUser('a', 'admin');
  await call('POST', '/api/auth/login', '', { email: 'nobody@example.test', password: 'x' });
  await signIn('a', 'wrong');
  const token = await signIn('a');
  assert.deepEqual(store.signIns.map((s) => [s.ok, s.reason, s.ip]), [[0, 'Unknown email', '203.0.113.7'], [0, 'Wrong password', '203.0.113.7'], [1, null, '203.0.113.7']]);
  assert.equal(JSON.stringify((await call('GET', '/api/users', token)).body).includes('passwordHash'), false);
  const updated = await call('PUT', '/api/users/a', token, { name: 'New name' });
  assert.equal(JSON.stringify(updated.body).includes('passwordHash'), false);
  assert.match(store.events[0].summary, /updated user a@example\.test/);
});
