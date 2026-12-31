import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import type { AuthUser, Consumer, ConsumerPlan, ServiceDeskPage, ServiceTicket, UserPermission } from '@evosensefleet/shared';
import type { D1Like } from '../src/types';
import serviceDeskRoutes from '../src/routes/serviceDesk';
import { sessions } from '../src/repositories/authRepository';
import { hasPermission } from '../src/services/permissionService';
import { saveDesk, subscribe } from '../src/services/serviceDeskService';

const ALL = ['servicedesk.view', 'servicedesk.create', 'servicedesk.update', 'servicedesk.delete', 'devices.view'] as UserPermission[];
const company = (id: string, parent: string | null) => ({ id, name: id, parentCompanyId: parent, status: 'active', createdAt: '' });

/** The service desk table in SQLite, made from the server's own MySQL statements; the other tables are lists. */
function fakeDb() {
  const sqlite = new DatabaseSync(':memory:');
  const run = (sql: string, a: unknown[]) => sqlite.prepare(sql.replace('ON DUPLICATE KEY UPDATE', 'ON CONFLICT(id) DO UPDATE SET').replace(/= VALUES\((\w+)\)/g, '= excluded.$1')).all(...(a as string[]));
  const db: D1Like = {
    exec: async (sql: string) => {
      if (sql.includes('EXISTS fleet_service_desk')) sqlite.exec(sql.replace(/,\s*INDEX \w+ \([^)]*\)/g, '').replace(/ENGINE=.*$/, ''));
    },
    prepare: (sql: string) => ({
      bind: (...a: unknown[]) => {
        const all = async (): Promise<unknown[]> => {
          if (sql === 'SELECT payload FROM companies') return [company('company-parent', null), company('company-acme', 'company-parent'), company('company-other', 'company-parent')].map((x) => ({ payload: JSON.stringify(x) }));
          if (sql === 'SELECT payload FROM fleet_app_devices') return ['acme', 'acme2', 'other'].map((n) => ({ payload: JSON.stringify({ id: `DEV-${n}`, name: n, imei: n, tenantId: n === 'other' ? 'company-other' : 'company-acme' }) }));
          return sql.includes('fleet_service_desk') ? run(sql, a) : [];
        };
        return {
          all: all as never,
          first: (async () => (await all())[0] ?? null) as never,
          run: async () => {
            if (sql.includes('fleet_service_desk')) run(sql, a);
            return { affectedRows: 1 };
          },
        };
      },
    }),
  };
  return { db, count: () => Number(run('SELECT COUNT(*) AS n FROM fleet_service_desk', [])[0].n) };
}
const user = (over: Partial<AuthUser> = {}) => ({ id: 'u1', name: 'Agent', email: 'a@x.test', role: 'operator', tenantId: 'company-acme', status: 'active', createdAt: '', permissions: ALL, ...over }) as AuthUser;
function client(db: D1Like, who: AuthUser | null) {
  const app = new Hono();
  app.route('/api/service-desk', serviceDeskRoutes);
  const token = `t-${Math.random()}`;
  if (who) sessions.set(token, { user: who, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  return async <T = { error: string }>(method: string, path: string, body?: unknown) => {
    const res = await app.request(`/api/service-desk${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }, { DB: db });
    return { status: res.status, body: (await res.json()) as T };
  };
}
const person = { name: 'Pat Lee', email: 'pat@example.test', phone: '' };

test('only Super Users have the service desk until it is given', () => {
  assert.ok(hasPermission(user({ role: 'super_user', permissions: [] }), 'servicedesk.delete'));
  assert.equal(hasPermission(user({ role: 'admin', permissions: [] }), 'servicedesk.view'), false);
  assert.ok(hasPermission(user({ role: 'viewer', permissions: ['servicedesk.update'] as UserPermission[] }), 'servicedesk.view'));
});

test('each action needs its own permission', async () => {
  const { db } = fakeDb();
  assert.equal((await client(db, null)('GET', '')).status, 401);
  assert.equal((await client(db, user({ role: 'admin', permissions: ['assets.view'] as UserPermission[] }))('GET', '')).status, 403);
  const made = (await client(db, user())<Consumer>('POST', '/consumers', person)).body;
  const viewer = client(db, user({ permissions: ['servicedesk.view'] as UserPermission[] }));
  assert.equal((await viewer('GET', '')).status, 200);
  assert.equal((await viewer('POST', '/consumers', person)).status, 403);
  assert.equal((await viewer('PUT', `/consumers/${made.id}`, person)).status, 403);
  assert.equal((await viewer('POST', `/consumers/${made.id}/subscription`, { planId: 'x' })).status, 403);
  assert.equal((await viewer('DELETE', `/consumers/${made.id}`)).status, 403);
});

test('another company sees and changes nothing', async () => {
  const { db } = fakeDb();
  const acme = client(db, user());
  const other = client(db, user({ tenantId: 'company-other' }));
  const c = (await acme<Consumer>('POST', '/consumers', person)).body;
  const t = (await acme<ServiceTicket>('POST', '/tickets', { consumerId: c.id, subject: 'Help' })).body;
  const page = (await other<ServiceDeskPage>('GET', '')).body;
  assert.deepEqual([page.consumers.length, page.tickets.length], [0, 0]);
  assert.equal((await other('PUT', `/consumers/${c.id}`, { name: 'X' })).status, 404);
  assert.equal((await other('DELETE', `/tickets/${t.id}`)).status, 404);
  assert.equal((await other('POST', '/tickets', { consumerId: c.id, subject: 'X' })).status, 400);
  assert.equal((await other('POST', '/consumers', { ...person, tenantId: 'company-acme' })).status, 403);
  assert.equal((await other('GET', '?companyId=company-acme')).status, 403);
});

test('consumer: contact details are checked', async () => {
  const call = client(fakeDb().db, user());
  assert.equal((await call('POST', '/consumers', { name: '' })).status, 400);
  assert.equal((await call('POST', '/consumers', { name: 'A' })).status, 400);
  assert.equal((await call('POST', '/consumers', { name: 'A', email: 'nope' })).status, 400);
  assert.equal((await call('POST', '/consumers', { name: 'A', phone: '+44 20 7946 0000' })).status, 201);
});

test('devices: own company only, one consumer each, within the plan', async () => {
  const { db } = fakeDb();
  const call = client(db, user());
  const a = (await call<Consumer>('POST', '/consumers', { ...person, deviceIds: ['DEV-acme'] })).body;
  assert.equal((await call('POST', '/consumers', { ...person, deviceIds: ['DEV-acme'] })).status, 409);
  assert.equal((await call('POST', '/consumers', { ...person, deviceIds: ['DEV-other'] })).status, 404);
  assert.equal((await client(db, user({ role: 'super_user', tenantId: 'company-parent' }))('PUT', `/consumers/${a.id}`, { deviceIds: ['DEV-other'] })).status, 400);
  const p = (await call<ConsumerPlan>('POST', '/plans', { name: 'Solo', months: 12, price: 60, maxDevices: 1 })).body;
  assert.equal((await call('POST', `/consumers/${a.id}/subscription`, { planId: p.id })).status, 200);
  assert.equal((await call('PUT', `/consumers/${a.id}`, { deviceIds: ['DEV-acme', 'DEV-acme2'] })).status, 400);
});

test('plans: renewing adds to what is left, another plan starts today', () => {
  const now = Date.parse('2026-12-30T10:00:00Z');
  const plan = (id: string, months: number) => ({ id, name: id, months, price: 5, currency: 'USD', maxDevices: 0 }) as ConsumerPlan;
  const first = subscribe(null, plan('a', 1), undefined, now);
  assert.deepEqual([first.startedAt, first.expiresAt], ['2026-12-30', '2027-01-30']);
  assert.equal(subscribe(first, plan('a', 1), undefined, now).expiresAt, '2027-02-28');
  assert.equal(subscribe(first, plan('b', 12), undefined, now).expiresAt, '2027-12-30');
  const lapsed = subscribe({ ...first, expiresAt: '2026-01-01' }, plan('a', 1), undefined, now);
  assert.deepEqual([lapsed.startedAt, lapsed.expiresAt], ['2026-12-30', '2027-01-30']);
});

test('parent plans are offered to every company but only edited by the parent', async () => {
  const { db } = fakeDb();
  const parent = client(db, user({ tenantId: 'company-parent' }));
  const p = (await parent<ConsumerPlan>('POST', '/plans', { name: 'Family', months: 12, price: 99 })).body;
  const acme = client(db, user());
  const seen = (await acme<ServiceDeskPage>('GET', '')).body.plans;
  assert.deepEqual(seen.map((x) => [x.name, x.canEdit]), [['Family', false]]);
  assert.equal((await acme('PUT', `/plans/${p.id}`, { price: 1 })).status, 404);
  const c = (await acme<Consumer>('POST', '/consumers', person)).body;
  assert.equal((await acme('POST', `/consumers/${c.id}/subscription`, { planId: p.id })).status, 200);
  assert.equal((await acme('DELETE', `/consumers/${c.id}/subscription`)).status, 200);
});

test('tickets: status, assignment and notes; deleting the consumer deletes them', async () => {
  const { db, count } = fakeDb();
  const call = client(db, user());
  const c = (await call<Consumer>('POST', '/consumers', person)).body;
  const t = (await call<ServiceTicket>('POST', '/tickets', { consumerId: c.id, subject: 'Tracker offline', category: 'device', priority: 'high' })).body;
  const mine = (await call<ServiceTicket>('PUT', `/tickets/${t.id}`, { status: 'in_progress', assignToMe: true })).body;
  assert.deepEqual([mine.status, mine.assignee?.name, mine.subject], ['in_progress', 'Agent', 'Tracker offline']);
  assert.equal((await call('PUT', `/tickets/${t.id}`, { status: 'lost' })).status, 400);
  assert.equal((await call('POST', `/tickets/${t.id}/notes`, { text: ' ' })).status, 400);
  assert.equal((await call<ServiceTicket>('POST', `/tickets/${t.id}/notes`, { text: 'Called back' })).body.notes[0].text, 'Called back');
  const neighbour = (await call<Consumer>('POST', '/consumers', person)).body;
  await call('POST', '/tickets', { consumerId: neighbour.id, subject: 'Mine stays' });
  assert.equal((await call('DELETE', `/consumers/${c.id}`)).status, 200);
  assert.equal(count(), 2); // the neighbour and their ticket
});

test('long lists are cut, keeping unresolved tickets; a search finds the rest', async () => {
  const { db } = fakeDb();
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();
  const consumer = (n: number, name: string) => ({ id: `con-${n}`, tenantId: 'company-acme', name, email: 'x@example.test', phone: '', address: '', status: 'active', notes: '', deviceIds: [], subscription: null, createdAt: day(n), updatedAt: day(n) }) as Consumer;
  const ticket = (n: number, status: ServiceTicket['status'], subject: string) => ({ id: `tkt-${n}`, tenantId: 'company-acme', consumerId: 'con-0', subject, description: '', category: 'other', priority: 'normal', status, assignee: null, notes: [], createdBy: { id: 'u1', name: 'Agent' }, createdAt: day(n), updatedAt: day(n) }) as ServiceTicket;
  await saveDesk(db, 'consumer', consumer(0, 'Oldest 100% "Zed"'));
  for (let n = 1; n <= 500; n++) await saveDesk(db, 'consumer', consumer(n, `Person ${n}`));
  await saveDesk(db, 'ticket', ticket(0, 'open', 'Old but open'));
  for (let n = 1; n <= 301; n++) await saveDesk(db, 'ticket', ticket(n, 'resolved', `Done ${n}`));

  const call = client(db, user());
  const page = (await call<ServiceDeskPage>('GET', '')).body;
  assert.deepEqual([page.consumers.length, page.tickets.length, page.more], [500, 300, { consumers: true, tickets: true }]);
  assert.ok(!page.consumers.some((c) => c.id === 'con-0'));
  assert.equal(page.tickets.find((t) => t.id === 'tkt-0')?.consumerName, 'Oldest 100% "Zed"');
  assert.ok(!page.tickets.some((t) => t.id === 'tkt-1' || t.id === 'tkt-2'));

  const search = async (q: string, who = call) => (await who<ServiceDeskPage>('GET', `?q=${encodeURIComponent(q)}`)).body;
  assert.deepEqual((await search('100% "zed"')).consumers.map((c) => c.id), ['con-0']);
  assert.equal((await search('100_')).consumers.length, 0); // no wildcard
  assert.deepEqual((await search('Done 1')).tickets.some((t) => t.id === 'tkt-1'), true);
  const other = await search('Oldest', client(db, user({ tenantId: 'company-other' })));
  assert.deepEqual([other.consumers.length, other.tickets.length], [0, 0]);
  // Changing a ticket's status moves it in the list, too.
  await call('PUT', '/tickets/tkt-1', { status: 'open' });
  assert.ok((await call<ServiceDeskPage>('GET', '')).body.tickets.some((t) => t.id === 'tkt-1'));
});
