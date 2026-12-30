import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import type { D1Like, UserRecord } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { users } from '../src/repositories/userRepository';
import authRoutes from '../src/routes/auth';
import { disablePublishedPasswords, upgradeOldPasswords } from '../src/services/passwordUpgradeService';
import { sanitizePermissions } from '../src/services/permissionService';
import { attemptSucceeded, clearAttempts, resetLimiter, takeAttempt } from '../src/services/signInLimiter';
import { hashPassword, needsRehash, storesPublishedPassword, verifyPassword, wrapOldHash } from '../src/utils/crypto';

const old = (password: string) => createHash('sha256').update(`${password}evosensefleet-demo-salt-2024`).digest('hex');
type Row = { id: string; payload: string; updated_at: string };
const rows = new Map<string, Row>();
const db = {
  exec: async () => ({}),
  prepare: (sql: string) => ({
    bind: (...a: unknown[]) => ({
      all: async () => (sql.includes('FROM users') ? Array.from(rows.values(), (r) => ({ ...r })) : []),
      first: async () => (/FROM users WHERE id/.test(sql) ? rows.get(String(a[0])) ?? null : null),
      run: async () => {
        if (sql.startsWith('INSERT INTO users')) rows.set(String(a[0]), { id: String(a[0]), payload: String(a[1]), updated_at: `${a[2]}+` });
        if (sql.startsWith('UPDATE users')) {
          const row = rows.get(String(a[2]));
          if (!row || row.updated_at !== a[3]) return { affectedRows: 0 };
          Object.assign(row, { payload: a[0], updated_at: a[1] });
        }
        return { affectedRows: 1 };
      },
    }),
  }),
} as unknown as D1Like;

function add(id: string, passwordHash: string, over: Partial<UserRecord> = {}) {
  const user = { id, name: id, email: `${id}@example.test`, role: 'admin', tenantId: 'company-parent', status: 'active', createdAt: '', permissions: sanitizePermissions([], 'admin'), passwordHash, ...over } as UserRecord;
  users.set(id, user);
  rows.set(id, { id, payload: JSON.stringify(user), updated_at: 't0' });
}
const stored = (id: string) => (JSON.parse(rows.get(id)!.payload) as UserRecord).passwordHash;

const app = new Hono();
app.route('/api/auth', authRoutes);
const signIn = (email: string, password: string, ip = '203.0.113.7') =>
  app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': ip }, body: JSON.stringify({ email, password }) }, { DB: db, incoming: { socket: { remoteAddress: '127.0.0.1' } } });

beforeEach(() => {
  rows.clear();
  users.clear();
  sessions.clear();
  resetLimiter();
});

test('hashes: salted, only the right password matches, and nonsense never does', async () => {
  const [a, b] = await Promise.all([hashPassword('secret-one'), hashPassword('secret-one')]);
  assert.notEqual(a, b);
  assert.ok(a.startsWith('scrypt$') && !needsRehash(a));
  assert.ok(await verifyPassword('secret-one', a));
  for (const bad of [a, 'disabled', '', undefined, 'scrypt$x']) assert.equal(await verifyPassword('secret-two', bad), false);
});

test('old hashes are wrapped at start, and the password still works and is stored in the new form', async () => {
  add('a', old('my-old-pass'));
  assert.equal(await upgradeOldPasswords(db), 1);
  assert.match(stored('a'), /^scrypt-sha256\$/);
  assert.equal(users.get('a')!.passwordHash, stored('a'));
  assert.equal(await upgradeOldPasswords(db), 0);
  assert.equal((await signIn('a@example.test', 'wrong')).status, 401);
  assert.equal((await signIn('a@example.test', 'my-old-pass')).status, 200);
  assert.match(stored('a'), /^scrypt\$/);
  assert.equal((await signIn('a@example.test', 'my-old-pass')).status, 200);
});

test('an old hash also works before it is wrapped', async () => {
  add('a', old('my-old-pass'));
  assert.equal((await signIn('a@example.test', 'my-old-pass')).status, 200);
  assert.match(stored('a'), /^scrypt\$/);
});

test('demo accounts with a published password are switched off once another Super User exists', async () => {
  add('u-admin', (await wrapOldHash(old('admin123')))!, { email: 'admin@evosensefleet.com' });
  add('u-manager', await hashPassword('changed-by-owner'), { email: 'manager@evosensefleet.com' });
  assert.ok(await storesPublishedPassword(stored('u-admin')));
  assert.deepEqual(await disablePublishedPasswords(db), [], 'nobody is locked out while there is no Super User');
  assert.equal((await signIn('admin@evosensefleet.com', 'admin123')).status, 200);
  add('root', await hashPassword('root-pass-1'), { role: 'super_user' });
  assert.deepEqual(await disablePublishedPasswords(db), ['u-admin'], 'still recognised after a sign-in');
  assert.equal(sessions.size, 0);
  assert.equal((await signIn('admin@evosensefleet.com', 'admin123')).status, 401);
  assert.equal((await signIn('manager@evosensefleet.com', 'changed-by-owner')).status, 200);
});

test('sign-in: five wrong passwords block that address, also when sent together; others still get in', async () => {
  add('a', await hashPassword('right-pass'));
  const answers = await Promise.all(Array.from({ length: 8 }, () => signIn('A@example.test'.toLowerCase(), 'wrong')));
  assert.deepEqual(answers.map((r) => r.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429]);
  const blocked = await signIn('a@example.test', 'right-pass');
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 800);
  assert.match(((await blocked.json()) as { error: string }).error, /Try again in 15 minutes/);
  assert.equal((await signIn('a@example.test', 'right-pass', '198.51.100.9')).status, 200);
  clearAttempts('a@example.test');
  assert.equal((await signIn('a@example.test', 'right-pass')).status, 200);
});

test('limits: expiry, one address on many accounts, one account from many addresses, IPv6 networks, unknown proxies', () => {
  const now = 1_000_000;
  for (let i = 0; i < 5; i += 1) assert.equal(takeAttempt('x', '203.0.113.1', now), 0);
  assert.equal(takeAttempt('x', '203.0.113.1', now), 900);
  assert.equal(takeAttempt('x', '203.0.113.1', now + 900_000), 0);

  resetLimiter();
  for (let i = 0; i < 50; i += 1) assert.equal(takeAttempt(`u${i}`, '203.0.113.1', now), 0);
  assert.ok(takeAttempt('u99', '203.0.113.1', now) > 0);
  for (let i = 0; i < 60; i += 1) assert.equal(takeAttempt(`v${i}`, '127.0.0.1', now), 0, 'the proxy itself is not blocked');

  resetLimiter();
  for (let i = 0; i < 100; i += 1) assert.equal(takeAttempt('x', `198.51.100.${i}`, now), 0);
  assert.ok(takeAttempt('x', '203.0.113.200', now) > 0);

  resetLimiter();
  for (let i = 0; i < 5; i += 1) assert.equal(takeAttempt('x', `2001:db8::${i + 1}`, now), 0);
  assert.ok(takeAttempt('x', '2001:0db8:0:0:9::1', now) > 0);

  resetLimiter();
  for (let i = 0; i < 200; i += 1) {
    assert.equal(takeAttempt('good', '203.0.113.1', now), 0);
    attemptSucceeded('good', '203.0.113.1');
  }
});
