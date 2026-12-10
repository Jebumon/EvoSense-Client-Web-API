import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import type { AuthUser } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import { sessions } from '../src/repositories/authRepository';
import { assignDeviceCompanyController } from '../src/controllers/deviceController';
import {
  clearTrackerDeviceCache,
  isUnassignedTracker,
  mapDevice,
  mergeTrackerDevices,
  PARENT_COMPANY_ID,
  resolveCompanyForCustomer,
  toTrackerCustomerId,
  type TrackerDeviceRow,
} from '../src/services/trackerDeviceService';

// ---------- mapping ----------

function row(overrides: Partial<TrackerDeviceRow> = {}): TrackerDeviceRow {
  return {
    id: 7,
    device_uid: null,
    imei: '356000000000007',
    serial_number: null,
    customer_id: null,
    device_model: null,
    manufacturer: null,
    firmware_version: null,
    iccid: null,
    imsi: null,
    phone_number: null,
    status: 'ON-STOCK',
    last_seen_at: null,
    registered_at: null,
    ...overrides,
  };
}

const companies = new Set([PARENT_COMPANY_ID, 'company-acme']);

test('ON-STOCK tracker with no customer is unassigned under the parent company', () => {
  const device = mapDevice(row(), undefined, undefined, companies);
  assert.equal(device.id, 'tracker-7');
  assert.equal(device.tenantId, PARENT_COMPANY_ID);
  assert.equal(device.trackerStatus, 'ON-STOCK');
  assert.equal(device.unassigned, true);
  assert.equal(device.status, 'offline');
});

test('ON-STOCK tracker with customer_id company-parent is unassigned', () => {
  assert.equal(mapDevice(row({ customer_id: 'company-parent' }), undefined, undefined, companies).unassigned, true);
});

test('ON-STOCK tracker with an unknown customer_id falls back to the parent and is unassigned', () => {
  const device = mapDevice(row({ customer_id: 'nobody' }), undefined, undefined, companies);
  assert.equal(device.tenantId, PARENT_COMPANY_ID);
  assert.equal(device.unassigned, true);
});

test('tracker assigned to a customer is not unassigned, even if still ON-STOCK', () => {
  const device = mapDevice(row({ customer_id: 'company-acme' }), undefined, undefined, companies);
  assert.equal(device.tenantId, 'company-acme');
  assert.equal(device.unassigned, false);
});

test('ACTIVE or NULL status (older ENUM fallback) is not unassigned', () => {
  assert.equal(mapDevice(row({ status: 'ACTIVE' }), undefined, undefined, companies).unassigned, false);
  const nullStatus = mapDevice(row({ status: null }), undefined, undefined, companies);
  assert.equal(nullStatus.unassigned, false);
  assert.equal(nullStatus.trackerStatus, undefined);
});

test('isUnassignedTracker ignores case and whitespace in the status', () => {
  assert.equal(isUnassignedTracker(' on-stock ', PARENT_COMPANY_ID), true);
  assert.equal(isUnassignedTracker('ON-STOCK', 'company-acme'), false);
});

test('an app device matched by IMEI keeps its own company and is only unassigned under the parent', () => {
  const live = mapDevice(row(), undefined, undefined, companies);
  const appDevice = { ...live, id: 'DEV-1', name: 'Van 1', tenantId: 'company-acme' };
  const [merged] = mergeTrackerDevices([appDevice], [live]);
  assert.equal(merged.tenantId, 'company-acme');
  assert.equal(merged.unassigned, false);
  assert.equal(merged.trackerStatus, 'ON-STOCK');
});

// ---------- POST /api/devices/:id/assign ----------

type Call = { sql: string; args: unknown[] };

/** A fake MySQL with one ingestion schema holding one ON-STOCK tracker (id 7). */
function fakeDb() {
  const calls: Call[] = [];
  const tracker = row();
  const db: D1Like = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          const answer = async (): Promise<unknown[]> => {
            calls.push({ sql, args });
            if (sql.includes('SELECT DATABASE()')) return [{ db: 'evosense' }];
            if (sql.includes('information_schema.COLUMNS')) return [{ s: 'evosense' }];
            if (sql === 'SELECT payload FROM companies') {
              return [
                { payload: JSON.stringify({ id: PARENT_COMPANY_ID, name: 'Parent' }) },
                { payload: JSON.stringify({ id: 'company-acme', name: 'Acme' }) },
              ];
            }
            if (sql.includes('.devices') && sql.trim().startsWith('SELECT id, device_uid')) return [{ ...tracker }];
            return [];
          };
          return {
            all: answer as D1Like['prepare'] extends (q: string) => { bind: (...v: unknown[]) => { all: infer A } } ? A : never,
            first: async () => null,
            run: async () => {
              calls.push({ sql, args });
              if (sql.startsWith('UPDATE')) {
                tracker.customer_id = String(args[0]);
                tracker.status = String(args[1]);
                return { affectedRows: 1 };
              }
              return {};
            },
          };
        },
      };
    },
  };
  return { db, calls, tracker };
}

function user(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: 'u1',
    name: 'Test User',
    email: 'test@example.test',
    role: 'admin',
    tenantId: PARENT_COMPANY_ID,
    status: 'active',
    createdAt: new Date().toISOString(),
    permissions: [],
    ...overrides,
  } as AuthUser;
}

function login(u: AuthUser): string {
  const token = `token-${Math.random().toString(36).slice(2)}`;
  sessions.set(token, { user: u, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return token;
}

async function assign(token: string | null, body: unknown, db: D1Like, deviceId = 'tracker-7') {
  const app = new Hono();
  app.post('/api/devices/:id/assign', assignDeviceCompanyController);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return app.request(`/api/devices/${deviceId}/assign`, { method: 'POST', headers, body: JSON.stringify(body) }, { DB: db });
}

beforeEach(() => {
  clearTrackerDeviceCache();
});

test('assign: no session is 401', async () => {
  const { db, calls } = fakeDb();
  const res = await assign(null, { companyId: 'company-acme' }, db);
  assert.equal(res.status, 401);
  assert.equal(calls.some((c) => c.sql.startsWith('UPDATE')), false);
});

test('assign: a customer-company admin is 403 and nothing is written', async () => {
  const { db, calls, tracker } = fakeDb();
  const res = await assign(login(user({ tenantId: 'company-acme' })), { companyId: 'company-acme' }, db);
  assert.equal(res.status, 403);
  assert.equal(calls.some((c) => c.sql.startsWith('UPDATE')), false);
  assert.equal(tracker.customer_id, null);
});

test('assign: a parent-company viewer (no devices.update) is 403', async () => {
  const { db, calls } = fakeDb();
  const res = await assign(login(user({ role: 'viewer' })), { companyId: 'company-acme' }, db);
  assert.equal(res.status, 403);
  assert.equal(calls.some((c) => c.sql.startsWith('UPDATE')), false);
});

test('assign: missing or too-long companyId is 400', async () => {
  const { db } = fakeDb();
  const token = login(user());
  assert.equal((await assign(token, {}, db)).status, 400);
  assert.equal((await assign(token, { companyId: 'x'.repeat(65) }, db)).status, 400);
});

test('assign: unknown company is 404', async () => {
  const { db } = fakeDb();
  assert.equal((await assign(login(user()), { companyId: 'company-nope' }, db)).status, 404);
});

test('assign: parent admin sets customer_id and ACTIVE in the tracker schema, and the cache is cleared', async () => {
  const { db, calls, tracker } = fakeDb();
  const res = await assign(login(user()), { companyId: 'company-acme' }, db);
  assert.equal(res.status, 200);

  const update = calls.find((c) => c.sql.startsWith('UPDATE'));
  assert.ok(update);
  assert.match(update.sql, /^UPDATE `evosense`\.devices SET customer_id = \?, status = \? WHERE id = \?$/);
  assert.deepEqual(update.args, ['company-acme', 'ACTIVE', 7]);
  assert.equal(tracker.customer_id, 'company-acme');

  // The response is re-read after the update (the 10 s device cache was dropped).
  const device = (await res.json()) as { tenantId: string; unassigned: boolean; trackerStatus: string };
  assert.equal(device.tenantId, 'company-acme');
  assert.equal(device.unassigned, false);
  assert.equal(device.trackerStatus, 'ACTIVE');
});

// A company created by the app is `company-<13-digit ms>` (21 characters); customer_id holds 20.
const longCompany = 'company-1765300000123';

test('a 21-character company id is stored cut to 20 and read back as that company', () => {
  const stored = toTrackerCustomerId(longCompany);
  assert.equal(stored.length, 20);
  assert.equal(resolveCompanyForCustomer(stored, [PARENT_COMPANY_ID, longCompany]), longCompany);
  const device = mapDevice(row({ customer_id: stored, status: 'ACTIVE' }), undefined, undefined, new Set([longCompany]));
  assert.equal(device.tenantId, longCompany);
});

test('a cut customer_id shared by two companies maps to neither', () => {
  const other = 'company-1765300000129';
  assert.equal(resolveCompanyForCustomer(toTrackerCustomerId(longCompany), [longCompany, other]), undefined);
});

test('assign: a 21-character company id passes the length check (then 404 for an unknown company)', async () => {
  const { db, calls } = fakeDb();
  const res = await assign(login(user()), { companyId: longCompany }, db);
  assert.equal(res.status === 404, true); // fake DB only knows company-acme; the length check no longer rejects it
  assert.equal(calls.some((c) => c.sql.startsWith('UPDATE')), false);
});
