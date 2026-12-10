import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AuthUser } from '@evosensefleet/shared';
import type { D1Like, UserRecord } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { users } from '../src/repositories/userRepository';
import { companies } from '../src/repositories/companyRepository';
import { deleteUserController } from '../src/controllers/userController';

/** Fake MySQL: a users table (ids) and recorded statements; `ignoreWrites` simulates a silently failing DELETE. */
function fakeDb(rowIds: string[], ignoreWrites = false) {
  const rows = [...rowIds];
  const calls: string[] = [];
  const db: D1Like = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            all: (async () => []) as never,
            first: (async () => (sql.startsWith('SELECT id FROM users') && rows.includes(String(args[0])) ? { id: args[0] } : null)) as never,
            run: async () => {
              calls.push(sql);
              if (!ignoreWrites && sql.startsWith('DELETE FROM users')) rows.splice(rows.indexOf(String(args[0])), 1);
              return {};
            },
          };
        },
      };
    },
  };
  return { db, rows, calls };
}

function authUser(over: Partial<AuthUser> = {}): AuthUser {
  return { id: 'admin-1', name: 'Admin', email: 'admin@example.test', role: 'admin', tenantId: 'company-parent', status: 'active', createdAt: '', permissions: [], ...over } as AuthUser;
}
function login(u: AuthUser): string {
  const token = `token-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}
function seedUser(id: string, tenantId = 'company-acme') {
  users.set(id, { id, name: id, email: `${id}@example.test`, role: 'operator', tenantId, status: 'active', createdAt: '', permissions: [], passwordHash: 'x' } as unknown as UserRecord);
}
function setup() {
  companies.set('company-parent', { id: 'company-parent', name: 'Parent', parentCompanyId: null, status: 'active', createdAt: '' });
  companies.set('company-acme', { id: 'company-acme', name: 'Acme', parentCompanyId: 'company-parent', status: 'active', createdAt: '' });
}
async function del(token: string | null, id: string, db: D1Like) {
  const app = new Hono();
  app.delete('/api/users/:id', deleteUserController);
  return app.request(`/api/users/${id}`, { method: 'DELETE', headers: token ? { Authorization: `Bearer ${token}` } : {} }, { DB: db });
}

test('delete user: removes the table row and memory, and signs the user out', async () => {
  setup();
  seedUser('victim');
  const victimToken = login(authUser({ id: 'victim', tenantId: 'company-acme' }));
  const { db, rows, calls } = fakeDb(['victim']);
  const res = await del(login(authUser()), 'victim', db);
  assert.equal(res.status, 200);
  assert.equal(rows.length, 0);
  assert.equal(users.has('victim'), false);
  assert.equal(sessions.has(victimToken), false);
  assert.ok(calls.some((s) => s.startsWith('DELETE FROM sessions')));
});

test('delete user: a DELETE the database ignored is reported and the user is kept', async () => {
  setup();
  seedUser('stuck');
  const { db } = fakeDb(['stuck'], true);
  const res = await del(login(authUser()), 'stuck', db);
  assert.equal(res.status, 500);
  assert.match(((await res.json()) as { error: string }).error, /did not delete this user/);
  assert.equal(users.has('stuck'), true);
});

test('delete user: not yourself, not without permission, not unknown', async () => {
  setup();
  seedUser('admin-1', 'company-parent');
  const { db } = fakeDb(['admin-1']);
  assert.equal((await del(login(authUser()), 'admin-1', db)).status, 400);
  assert.equal((await del(login(authUser({ role: 'viewer', permissions: ['users.view'] as AuthUser['permissions'] })), 'admin-1', db)).status, 403);
  assert.equal((await del(login(authUser()), 'nobody', db)).status, 404);
  assert.equal((await del(null, 'admin-1', db)).status, 401);
});
