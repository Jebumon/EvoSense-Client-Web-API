import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { Asset, AuthUser, MaintenanceRecord } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { completeMaintenanceController, createMaintenanceController, deleteMaintenanceController, getMaintenanceController, updateMaintenanceController } from '../src/controllers/maintenanceController';
import { maintenanceStatus, markDone } from '../src/services/maintenanceService';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const rec = (over: Partial<MaintenanceRecord> = {}): MaintenanceRecord => ({ id: 'm1', assetId: 'asset-1', tenantId: 'company-acme', kind: 'service', name: 'Service', history: [], createdAt: '', updatedAt: '', ...over });

test('status: by date, by distance, whichever comes first', () => {
  assert.equal(maintenanceStatus({}, 0, NOW).status, 'unscheduled');
  assert.equal(maintenanceStatus({ nextDueDate: '2027-03-01' }, 0, NOW).status, 'ok');
  assert.equal(maintenanceStatus({ nextDueDate: '2026-12-20' }, 0, NOW).status, 'due_soon');
  assert.equal(maintenanceStatus({ nextDueDate: '2026-12-10' }, 0, NOW).status, 'due_soon'); // due today
  assert.equal(maintenanceStatus({ nextDueDate: '2026-12-09' }, 0, NOW).status, 'overdue');
  assert.equal(maintenanceStatus({ nextDueOdometerM: 60_000_000 }, 50_000_000, NOW).status, 'ok');
  assert.equal(maintenanceStatus({ nextDueOdometerM: 50_500_000 }, 50_000_000, NOW).status, 'due_soon');
  assert.equal(maintenanceStatus({ nextDueOdometerM: 49_000_000 }, 50_000_000, NOW).status, 'overdue');
  assert.equal(maintenanceStatus({ nextDueDate: '2027-03-01', nextDueOdometerM: 49_000_000 }, 50_000_000, NOW).status, 'overdue');
  assert.equal(maintenanceStatus({ nextDueOdometerM: 49_000_000 }, undefined, NOW).status, 'unscheduled');
});

test('mark done: logs it and works out the next due from the intervals', () => {
  const done = markDone(rec({ intervalDays: 180, intervalM: 10_000_000 }), { date: '2026-12-10', odometerM: 52_000_000, cost: 120 });
  assert.equal(done.lastDate, '2026-12-10');
  assert.equal(done.nextDueDate, '2027-06-08');
  assert.equal(done.nextDueOdometerM, 62_000_000);
  assert.equal(done.history.length, 1);
  assert.equal(markDone(rec(), { date: '2026-12-10' }).nextDueDate, undefined);
});

// ---- endpoints ----
const asset = (over: Partial<Asset> = {}): Asset => ({ id: 'asset-1', name: 'Van 1', type: 'van', status: 'active', location: '', createdAt: '', tenantId: 'company-acme', ...over });
const company = (id: string, parent: string | null) => ({ id, name: id, parentCompanyId: parent, status: 'active', createdAt: '' });

function fakeDb() {
  const records = new Map<string, string>();
  const odometers = new Map<string, number>([['asset-1', 50_000_000]]);
  const db: D1Like = {
    exec: async () => undefined,
    prepare(sql: string) {
      return {
        bind(...a: unknown[]) {
          const rows = async (): Promise<unknown[]> => {
            if (sql === 'SELECT payload FROM companies') return [company('company-parent', null), company('company-acme', 'company-parent'), company('company-other', 'company-parent')].map((p) => ({ payload: JSON.stringify(p) }));
            if (sql === 'SELECT payload FROM assets') return [{ payload: JSON.stringify(asset()) }];
            if (sql.startsWith('SELECT payload FROM fleet_maintenance WHERE asset_id')) return [...records.values()].map((payload) => ({ payload })).filter((r) => JSON.parse(r.payload).assetId === a[0]);
            if (sql.startsWith('SELECT asset_id, odometer_m')) return [...odometers].map(([asset_id, odometer_m]) => ({ asset_id, odometer_m }));
            return [];
          };
          return {
            all: rows as never,
            first: (async () => (await rows())[0] ?? null) as never,
            run: async () => {
              if (sql.startsWith('INSERT INTO fleet_maintenance')) records.set(String(a[0]), String(a[3]));
              if (sql.startsWith('DELETE FROM fleet_maintenance')) records.delete(String(a[0]));
              return { affectedRows: 1 };
            },
          };
        },
      };
    },
  };
  return { db, records };
}
const user = (over: Partial<AuthUser> = {}): AuthUser => ({ id: 'u1', name: 'T', email: 't@x.test', role: 'manager', tenantId: 'company-acme', status: 'active', createdAt: '', permissions: [], ...over }) as AuthUser;
const login = (u: AuthUser) => {
  const token = `t-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
};
async function call(db: D1Like, token: string | null, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.get('/api/assets/:id/maintenance', getMaintenanceController);
  app.post('/api/assets/:id/maintenance', createMaintenanceController);
  app.put('/api/assets/:id/maintenance/:rid', updateMaintenanceController);
  app.post('/api/assets/:id/maintenance/:rid/done', completeMaintenanceController);
  app.delete('/api/assets/:id/maintenance/:rid', deleteMaintenanceController);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: db });
}

test('maintenance: create, list with status, mark done, edit, delete', async () => {
  const { db, records } = fakeDb();
  const t = login(user());
  assert.equal((await call(db, null, 'GET', '/api/assets/asset-1/maintenance')).status, 401);

  const created = await call(db, t, 'POST', '/api/assets/asset-1/maintenance', { kind: 'oil_change', name: 'Oil change', lastDate: '2026-06-01', intervalM: 10_000_000, nextDueOdometerM: 49_000_000 });
  assert.equal(created.status, 201);
  const made = (await created.json()) as MaintenanceRecord;
  assert.equal(made.status, 'overdue');
  await call(db, t, 'POST', '/api/assets/asset-1/maintenance', { kind: 'service', name: 'Service', nextDueDate: '2099-01-01' });

  const list = (await (await call(db, t, 'GET', '/api/assets/asset-1/maintenance')).json()) as { odometerM: number; records: MaintenanceRecord[] };
  assert.equal(list.odometerM, 50_000_000);
  assert.deepEqual(list.records.map((r) => [r.name, r.status]), [['Oil change', 'overdue'], ['Service', 'ok']]);

  const done = (await (await call(db, t, 'POST', `/api/assets/asset-1/maintenance/${made.id}/done`, { date: '2026-12-10', cost: 80 })).json()) as MaintenanceRecord;
  assert.equal(done.status, 'ok');
  assert.equal(done.nextDueOdometerM, 60_000_000); // current odometer + interval
  assert.equal(done.history[0].cost, 80);

  assert.equal((await call(db, t, 'PUT', `/api/assets/asset-1/maintenance/${made.id}`, { name: 'Oil + filter' })).status, 200);
  assert.equal(JSON.parse(records.get(made.id)!).name, 'Oil + filter');
  assert.equal((await call(db, t, 'DELETE', `/api/assets/asset-1/maintenance/${made.id}`)).status, 200);
  assert.equal((await call(db, t, 'DELETE', `/api/assets/asset-1/maintenance/${made.id}`)).status, 404);
});

test('maintenance: bad input is 400; viewers can read but not change; other companies see nothing', async () => {
  const { db } = fakeDb();
  const t = login(user());
  assert.equal((await call(db, t, 'POST', '/api/assets/asset-1/maintenance', { name: '' })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/assets/asset-1/maintenance', { name: 'x', nextDueDate: '31/12/2026' })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/assets/asset-1/maintenance', { name: 'x', kind: 'nope' })).status, 400);
  assert.equal((await call(db, t, 'POST', '/api/assets/asset-1/maintenance', { name: 'x', intervalM: -5 })).status, 400);

  const viewer = login(user({ role: 'viewer', permissions: ['assets.view'] as AuthUser['permissions'] }));
  assert.equal((await call(db, viewer, 'GET', '/api/assets/asset-1/maintenance')).status, 200);
  assert.equal((await call(db, viewer, 'POST', '/api/assets/asset-1/maintenance', { name: 'x' })).status, 403);
  assert.equal((await call(db, login(user({ tenantId: 'company-other' })), 'GET', '/api/assets/asset-1/maintenance')).status, 404);
});
