import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AuthUser, DevicePlan, PlanCatalogItem, PlanOrder } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { approveOrderController, cancelOrderController, createCatalogController, createOrderController, getCatalogController, getDevicePlansController, getOrdersController, rejectOrderController, setDevicePlanController } from '../src/controllers/planController';
import { addMonths, extendedExpiry, planStatus } from '../src/services/planService';

const NOW = Date.parse('2026-12-10T12:00:00Z');

test('addMonths keeps month ends sensible', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2026-11-15', 3), '2027-02-15');
  assert.equal(addMonths('2026-12-10', 12), '2027-12-10');
});

test('status: none, active, expiring (30 days), expired', () => {
  assert.equal(planStatus(null, NOW).status, 'no_plan');
  assert.equal(planStatus({ expiresAt: '2027-06-01' }, NOW).status, 'active');
  assert.equal(planStatus({ expiresAt: '2027-01-09' }, NOW).status, 'expiring');
  assert.equal(planStatus({ expiresAt: '2026-12-10' }, NOW).daysLeft, 0); // valid through the expiry day
  assert.equal(planStatus({ expiresAt: '2026-12-09' }, NOW).status, 'expired');
});

test('extending starts from the current expiry, or from today once expired', () => {
  assert.equal(extendedExpiry('2027-03-01', 12, NOW), '2028-03-01');
  assert.equal(extendedExpiry('2026-01-01', 12, NOW), '2027-12-10');
  assert.equal(extendedExpiry(undefined, 1, NOW), '2027-01-10');
});

// ---- endpoints ----
const company = (id: string, parent: string | null) => ({ id, name: id, parentCompanyId: parent, status: 'active', createdAt: '' });
function fakeDb() {
  const plans = new Map<string, string>();
  const catalog = new Map<string, string>();
  const orders = new Map<string, string>();
  const db: D1Like = {
    exec: async () => undefined,
    prepare(sql: string) {
      return {
        bind(...a: unknown[]) {
          const rows = async (): Promise<unknown[]> => {
            if (sql === 'SELECT payload FROM companies') return [company('company-parent', null), company('company-acme', 'company-parent'), company('company-other', 'company-parent')].map((p) => ({ payload: JSON.stringify(p) }));
            if (sql === 'SELECT payload FROM assets') return [];
            if (sql === 'SELECT payload FROM fleet_app_devices') {
              return [{ id: 'DEV-1', name: 'Van tracker', tenantId: 'company-acme', imei: '1' }, { id: 'DEV-2', name: 'Other tracker', tenantId: 'company-other', imei: '2' }].map((d) => ({ payload: JSON.stringify(d) }));
            }
            if (sql === 'SELECT payload FROM fleet_device_plans') return [...plans.values()].map((payload) => ({ payload }));
            if (sql === 'SELECT payload FROM fleet_plan_catalog') return [...catalog.values()].map((payload) => ({ payload }));
            if (sql.startsWith('SELECT payload FROM fleet_plan_orders ORDER')) return [...orders.values()].map((payload) => ({ payload }));
            if (sql.startsWith('SELECT payload FROM fleet_plan_orders WHERE id')) return orders.has(String(a[0])) ? [{ payload: orders.get(String(a[0])) }] : [];
            return [];
          };
          return {
            all: rows as never,
            first: (async () => (await rows())[0] ?? null) as never,
            run: async () => {
              if (sql.startsWith('INSERT INTO fleet_device_plans')) plans.set(String(a[0]), String(a[3]));
              if (sql.startsWith('INSERT INTO fleet_plan_catalog')) catalog.set(String(a[0]), String(a[1]));
              if (sql.startsWith('INSERT INTO fleet_plan_orders')) orders.set(String(a[0]), String(a[4]));
              if (sql.startsWith('DELETE FROM fleet_plan_catalog')) catalog.delete(String(a[0]));
              return { affectedRows: 1 };
            },
          };
        },
      };
    },
  };
  return { db, plans, catalog, orders };
}
const user = (over: Partial<AuthUser> = {}): AuthUser => ({ id: 'u1', name: 'T', email: 't@x.test', role: 'manager', tenantId: 'company-acme', status: 'active', createdAt: '', permissions: [], ...over }) as AuthUser;
const login = (u: AuthUser) => {
  const token = `t-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
};
async function call(db: D1Like, token: string | null, method: string, path: string, body?: unknown) {
  const app = new Hono();
  app.get('/api/plans/devices', getDevicePlansController);
  app.get('/api/plans/catalog', getCatalogController);
  app.post('/api/plans/catalog', createCatalogController);
  app.get('/api/plans/orders', getOrdersController);
  app.post('/api/plans/orders/:id/approve', approveOrderController);
  app.post('/api/plans/orders/:id/reject', rejectOrderController);
  app.post('/api/plans/orders/:id/cancel', cancelOrderController);
  app.put('/api/devices/:id/plan', setDevicePlanController);
  app.post('/api/devices/:id/plan/orders', createOrderController);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: db });
}
const hq = () => login(user({ id: 'hq', role: 'admin', tenantId: 'company-parent' }));

test('plans: only HQ runs the catalogue; customers see the active plans', async () => {
  const { db } = fakeDb();
  const customer = login(user());
  assert.equal((await call(db, customer, 'POST', '/api/plans/catalog', { name: '1 year', months: 12, price: 50 })).status, 403);
  assert.equal((await call(db, hq(), 'POST', '/api/plans/catalog', { name: '1 year', months: 0, price: 50 })).status, 400);
  assert.equal((await call(db, hq(), 'POST', '/api/plans/catalog', { name: '1 year', months: 12, price: 50, currency: 'usd' })).status, 201);
  await call(db, hq(), 'POST', '/api/plans/catalog', { name: 'Old', months: 6, price: 30, active: false });
  const seen = async (t: string) => ((await (await call(db, t, 'GET', '/api/plans/catalog')).json()) as PlanCatalogItem[]).map((p) => p.name);
  assert.deepEqual(await seen(customer), ['1 year']);
  assert.deepEqual((await seen(hq())).sort(), ['1 year', 'Old']);
});

test('plans: HQ sets a device’s expiry; the list shows only the caller’s devices', async () => {
  const { db, plans } = fakeDb();
  const customer = login(user());
  assert.equal((await call(db, customer, 'PUT', '/api/devices/DEV-1/plan', { planName: 'Basic', expiresAt: '2027-12-31' })).status, 403);
  assert.equal((await call(db, hq(), 'PUT', '/api/devices/DEV-1/plan', { planName: 'Basic', expiresAt: '31/12/2027' })).status, 400);
  assert.equal((await call(db, hq(), 'PUT', '/api/devices/DEV-1/plan', { planName: 'Basic', expiresAt: '2027-12-31' })).status, 200);
  assert.equal((JSON.parse([...plans.values()][0]) as DevicePlan).expiresAt, '2027-12-31');
  const mine = (await (await call(db, customer, 'GET', '/api/plans/devices')).json()) as Array<{ deviceId: string; status: string }>;
  assert.deepEqual(mine.map((d) => [d.deviceId, d.status]), [['DEV-1', 'active']]);
  assert.equal((await (await call(db, hq(), 'GET', '/api/plans/devices')).json() as unknown[]).length, 2);
});

test('plans: a customer asks, HQ approves, and the expiry moves', async () => {
  const { db } = fakeDb();
  const customer = login(user());
  await call(db, hq(), 'POST', '/api/plans/catalog', { name: '1 year', months: 12, price: 50 });
  const planId = (((await (await call(db, customer, 'GET', '/api/plans/catalog')).json()) as PlanCatalogItem[])[0]).id;
  await call(db, hq(), 'PUT', '/api/devices/DEV-1/plan', { planName: 'Basic', expiresAt: '2099-01-31' });

  assert.equal((await call(db, customer, 'POST', '/api/devices/DEV-2/plan/orders', { planId })).status, 404); // another company’s device
  assert.equal((await call(db, customer, 'POST', '/api/devices/DEV-1/plan/orders', { planId: 'nope' })).status, 400);
  const res = await call(db, customer, 'POST', '/api/devices/DEV-1/plan/orders', { planId, approve: true }); // a customer can't self-approve
  assert.equal(res.status, 201);
  const order = (await res.json()) as PlanOrder;
  assert.equal(order.status, 'pending');
  assert.equal((await call(db, customer, 'POST', '/api/devices/DEV-1/plan/orders', { planId })).status, 409);

  assert.equal((await call(db, customer, 'POST', `/api/plans/orders/${order.id}/approve`, {})).status, 403);
  const approved = (await (await call(db, hq(), 'POST', `/api/plans/orders/${order.id}/approve`, { paymentRef: 'INV-42' })).json()) as PlanOrder;
  assert.equal(approved.status, 'approved');
  assert.equal(approved.newExpiresAt, '2100-01-31');
  assert.equal(approved.paymentRef, 'INV-42');
  assert.equal((await call(db, hq(), 'POST', `/api/plans/orders/${order.id}/approve`, {})).status, 409);
  const list = (await (await call(db, customer, 'GET', '/api/plans/devices')).json()) as Array<{ plan: DevicePlan }>;
  assert.equal(list[0].plan.expiresAt, '2100-01-31');
});

test('plans: reject, cancel, and HQ can add validity at once', async () => {
  const { db } = fakeDb();
  const customer = login(user());
  await call(db, hq(), 'POST', '/api/plans/catalog', { name: '3 months', months: 3, price: 15 });
  const planId = (((await (await call(db, customer, 'GET', '/api/plans/catalog')).json()) as PlanCatalogItem[])[0]).id;

  const first = (await (await call(db, customer, 'POST', '/api/devices/DEV-1/plan/orders', { planId })).json()) as PlanOrder;
  assert.equal(((await (await call(db, hq(), 'POST', `/api/plans/orders/${first.id}/reject`, { note: 'unpaid' })).json()) as PlanOrder).status, 'rejected');

  const second = (await (await call(db, customer, 'POST', '/api/devices/DEV-1/plan/orders', { planId })).json()) as PlanOrder;
  assert.equal((await call(db, login(user({ id: 'someone-else' })), 'POST', `/api/plans/orders/${second.id}/cancel`)).status, 403);
  assert.equal(((await (await call(db, customer, 'POST', `/api/plans/orders/${second.id}/cancel`)).json()) as PlanOrder).status, 'cancelled');

  const direct = (await (await call(db, hq(), 'POST', '/api/devices/DEV-1/plan/orders', { planId, approve: true, paymentRef: 'CASH' })).json()) as PlanOrder;
  assert.equal(direct.status, 'approved');
  assert.ok(direct.newExpiresAt && direct.newExpiresAt > new Date().toISOString().slice(0, 10));
  assert.equal(((await (await call(db, customer, 'GET', '/api/plans/orders')).json()) as PlanOrder[]).length, 3);
});
