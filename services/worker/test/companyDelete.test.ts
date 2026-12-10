import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AuthUser } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { deleteCompanyController } from '../src/controllers/companyController';
import { companies } from '../src/repositories/companyRepository';

type Row = { id: string; name: string; parentCompanyId: string | null };

/** A fake MySQL holding app payload rows (companies plus empty devices/assets/drivers). */
function fakeDb(rows: Row[], tables: Record<string, unknown[]> = {}) {
  const deletes: string[] = [];
  const db: D1Like = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          const answer = async (): Promise<unknown[]> => {
            if (sql === 'SELECT payload FROM companies') return rows.map((r) => ({ payload: JSON.stringify({ ...r, status: 'active', createdAt: '' }) }));
            const table = /^SELECT payload FROM (\w+)$/.exec(sql)?.[1];
            if (table) return (tables[table] ?? []).map((payload) => ({ payload: JSON.stringify(payload) }));
            return [];
          };
          return {
            all: answer as never,
            first: async () => null,
            run: async () => {
              if (sql.startsWith('DELETE FROM companies')) {
                deletes.push(String(args[0]));
                const i = rows.findIndex((r) => r.id === args[0]);
                if (i >= 0) rows.splice(i, 1);
              }
              return {};
            },
          };
        },
      };
    },
  };
  return { db, deletes };
}

function user(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'u1', name: 'Test User', email: 'test@example.test', role: 'admin', tenantId: 'company-parent',
    status: 'active', createdAt: new Date().toISOString(), permissions: [], ...overrides,
  } as AuthUser;
}

function login(u: AuthUser): string {
  const token = `token-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}

async function del(token: string | null, id: string, db: D1Like) {
  const app = new Hono();
  app.delete('/api/companies/:id', deleteCompanyController);
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  return app.request(`/api/companies/${id}`, { method: 'DELETE', headers }, { DB: db });
}

const base = (): Row[] => [
  { id: 'company-parent', name: 'Parent', parentCompanyId: null },
  { id: 'company-acme', name: 'Acme', parentCompanyId: 'company-parent' },
];

test('delete company: no session is 401', async () => {
  assert.equal((await del(null, 'company-acme', fakeDb(base()).db)).status, 401);
});

test('delete company: an empty company is removed from the table and memory', async () => {
  const { db, deletes } = fakeDb(base());
  companies.set('company-acme', { id: 'company-acme', name: 'Acme', parentCompanyId: 'company-parent', status: 'active', createdAt: '' });
  const res = await del(login(user()), 'company-acme', db);
  assert.equal(res.status, 200);
  assert.deepEqual(deletes, ['company-acme']);
  assert.equal(companies.has('company-acme'), false);
});

test('delete company: unknown id is 404', async () => {
  assert.equal((await del(login(user()), 'company-nope', fakeDb(base()).db)).status, 404);
});

test('delete company: the parent company cannot be deleted', async () => {
  const { db, deletes } = fakeDb(base());
  assert.equal((await del(login(user({ tenantId: 'company-acme' })), 'company-parent', db)).status, 403);
  assert.equal((await del(login(user()), 'company-parent', db)).status, 400);
  assert.equal(deletes.length, 0);
});

test('delete company: a company with a child company, device or asset is 409 and kept', async () => {
  const rows = [...base(), { id: 'company-sub', name: 'Sub', parentCompanyId: 'company-acme' }];
  const a = fakeDb(rows);
  assert.equal((await del(login(user()), 'company-acme', a.db)).status, 409);
  const b = fakeDb(base(), { assets: [{ id: 'asset-1', name: 'Truck', tenantId: 'company-acme' }] });
  const res = await del(login(user()), 'company-acme', b.db);
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /1 asset/);
  assert.equal(a.deletes.length + b.deletes.length, 0);
});

test('delete company: a viewer without companies.delete is 403', async () => {
  const { db, deletes } = fakeDb(base());
  const res = await del(login(user({ role: 'viewer', permissions: ['companies.view'] as AuthUser['permissions'] })), 'company-acme', db);
  assert.equal(res.status, 403);
  assert.equal(deletes.length, 0);
});
