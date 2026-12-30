import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AuthUser, UserPermission } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { companies } from '../src/repositories/companyRepository';
import { users } from '../src/repositories/userRepository';
import { sanitizePermissions } from '../src/services/permissionService';
import { createUserController, updateUserController } from '../src/controllers/userController';
import { updateCompanyController } from '../src/controllers/companyController';

const perms = (list: string[]) => list as UserPermission[];

test('an action permission brings its module View with it', () => {
  const result = sanitizePermissions(perms(['assets.delete', 'users.update']), 'operator');
  assert.ok(result.includes('assets.view') && result.includes('users.view'));
  assert.equal(result.includes('devices.view'), false);
});

test('alerts and events only have View; unknown permissions are dropped', () => {
  assert.deepEqual(sanitizePermissions(perms(['alerts.view', 'bogus.delete']), 'viewer').sort(), ['alerts.view']);
});

function authUser(over: Partial<AuthUser> = {}): AuthUser {
  return { id: 'm1', name: 'Mgr', email: 'm@example.test', role: 'operator', tenantId: 'company-acme', status: 'active', createdAt: '', permissions: perms(['users.view', 'users.create', 'users.update']), ...over } as AuthUser;
}
function login(u: AuthUser): string {
  const token = `token-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}
function seed() {
  companies.set('company-parent', { id: 'company-parent', name: 'Parent', parentCompanyId: null, status: 'active', createdAt: '' });
  companies.set('company-acme', { id: 'company-acme', name: 'Acme', parentCompanyId: 'company-parent', status: 'active', createdAt: '' });
}
/** Fake MySQL that keeps only the users table. */
const userRows = new Map<unknown, unknown>();
const noDb = {
  prepare: (sql: string) => ({
    bind: (...args: unknown[]) => ({
      all: async () => [],
      first: async () => (sql.startsWith('SELECT payload FROM users') && userRows.has(args[0]) ? { payload: userRows.get(args[0]) } : null),
      run: async () => (sql.startsWith('INSERT INTO users') ? void userRows.set(args[0], args[1]) : undefined) ?? {},
    }),
  }),
} as unknown as D1Like;

async function postUser(token: string, body: unknown) {
  const app = new Hono();
  app.post('/api/users', createUserController);
  return app.request('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }, { DB: noDb });
}
const newUser = (permissions: string[], email = `n${Math.random().toString(36).slice(2)}@example.test`) => ({ name: 'New', email, password: 'Password1!', role: 'operator', phone: '', tenantId: 'company-acme', permissions });

test('create user: cannot hand out permissions you do not have, and the reply names them', async () => {
  seed();
  const res = await postUser(login(authUser()), newUser(['users.view', 'companies.delete']));
  assert.equal(res.status, 403);
  assert.match(((await res.json()) as { error: string }).error, /companies\.delete/);
});

test('create user: an empty permission list is refused instead of silently becoming role defaults', async () => {
  seed();
  const res = await postUser(login(authUser()), newUser([]));
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /at least one permission/);
});

test('create user: permissions you hold can be granted', async () => {
  seed();
  const res = await postUser(login(authUser()), newUser(['users.view']));
  assert.equal(res.status, 201);
});

test('update user: only newly added permissions are checked against yours', async () => {
  seed();
  users.set('target', { id: 'target', name: 'T', email: 't@example.test', role: 'operator', tenantId: 'company-acme', status: 'active', createdAt: '', passwordHash: 'x', permissions: perms(['users.view', 'companies.delete']) } as never);
  const app = new Hono();
  app.put('/api/users/:id', updateUserController);
  const token = login(authUser());
  const put = (permissions: string[]) => app.request('/api/users/target', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ permissions }) }, { DB: noDb });
  assert.equal((await put(['users.view', 'companies.delete'])).status, 200); // already had it
  assert.equal((await put(['users.view', 'companies.delete', 'devices.delete'])).status, 403); // new and not yours
});

/** Fake MySQL for companies. */
function companyDb(rows: Array<{ id: string; name: string; parentCompanyId: string | null; status: string; createdAt: string }>, ignoreWrites = false) {
  const db: D1Like = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            all: (async () => (sql === 'SELECT payload FROM companies' ? rows.map((r) => ({ payload: JSON.stringify(r) })) : [])) as never,
            first: (async () => {
              const found = sql.startsWith('SELECT payload FROM companies WHERE') ? rows.find((r) => r.id === args[0]) : undefined;
              return found ? { payload: JSON.stringify(found) } : null;
            }) as never,
            run: async () => {
              if (!ignoreWrites && sql.startsWith('INSERT INTO companies')) {
                const next = JSON.parse(String(args[1]));
                const i = rows.findIndex((r) => r.id === next.id);
                if (i >= 0) rows[i] = next;
              }
              return {};
            },
          };
        },
      };
    },
  };
  return db;
}
async function putCompany(token: string, id: string, body: unknown, db: D1Like) {
  const app = new Hono();
  app.put('/api/companies/:id', updateCompanyController);
  return app.request(`/api/companies/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }, { DB: db });
}
const rows = () => [
  { id: 'company-parent', name: 'Parent', parentCompanyId: null, status: 'active', createdAt: '' },
  { id: 'company-acme', name: 'Acme', parentCompanyId: 'company-parent', status: 'active', createdAt: '' },
];
const admin = () => login(authUser({ role: 'admin', tenantId: 'company-parent', permissions: perms(['companies.view', 'companies.edit']) }));

test('edit company: renames and deactivates, saved to the table', async () => {
  const r = rows();
  const res = await putCompany(admin(), 'company-acme', { name: ' Acme Ltd ', status: 'inactive' }, companyDb(r));
  assert.equal(res.status, 200);
  assert.equal(r[1].name, 'Acme Ltd');
  assert.equal(r[1].status, 'inactive');
});

test('edit company: needs companies.edit, rejects bad input, protects the parent, reports a lost write', async () => {
  const noEdit = login(authUser({ role: 'viewer', tenantId: 'company-parent', permissions: perms(['companies.view']) }));
  assert.equal((await putCompany(noEdit, 'company-acme', { name: 'X' }, companyDb(rows()))).status, 403);
  const token = admin();
  assert.equal((await putCompany(token, 'company-acme', { name: ' ' }, companyDb(rows()))).status, 400);
  assert.equal((await putCompany(token, 'company-acme', { status: 'gone' }, companyDb(rows()))).status, 400);
  assert.equal((await putCompany(token, 'company-parent', { status: 'inactive' }, companyDb(rows()))).status, 400);
  assert.equal((await putCompany(token, 'company-nope', { name: 'X' }, companyDb(rows()))).status, 404);
  assert.equal((await putCompany(token, 'company-acme', { name: 'X' }, companyDb(rows(), true))).status, 500);
});
