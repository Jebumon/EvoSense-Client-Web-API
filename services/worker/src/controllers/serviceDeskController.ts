import type { Context } from 'hono';
import type { AuthUser, Company, Consumer, ConsumerPlan, ServiceDeskPage, ServiceTicket, UserPermission } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { recordAuditEvent } from '../services/auditService';
import { canAccessCompanyFromList, filterDevicesForList, getCompanyScopeForRequestFromList } from '../services/companyService';
import { getCompaniesFromDb, getDevicesFromDb } from '../services/dbReadService';
import { hasPermission } from '../services/permissionService';
import { newId, planStatus } from '../services/planService';
import { consumersWithDevices, deleteDesk, deleteTicketsOf, getDesk, listDesk, readConsumer, readConsumerPlan, readTicket, saveDesk, subscribe, type DeskKind } from '../services/serviceDeskService';
import { getUser } from '../services/sessionService';

const PARENT_COMPANY_ID = 'company-parent';
const NOT_SAVED = { error: 'Could not save; is the database reachable?' };
const MAX_NOTES = 100;

type Desk = { user: AuthUser; db: D1Like; companies: Company[] };

/** The signed-in user with this service desk permission, or the reply that refuses them. */
async function desk(c: Context, permission: UserPermission): Promise<Desk | Response> {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, permission)) return jsonResponse({ error: `Forbidden: missing ${permission} permission` }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'The service desk needs the database' }, 503);
  return { user, db, companies: await getCompaniesFromDb(db) };
}

const readBody = async (c: Context) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
};
const badBody = () => jsonResponse({ error: 'Invalid request body' }, 400);

/** One item of a company the user may see; anything else is "not found", so ids of other companies don't leak. */
async function find<K extends DeskKind>(d: Desk, kind: K, id: string | undefined) {
  const [item] = id ? await getDesk(d.db, kind, [id]) : [];
  return item && canAccessCompanyFromList(d.user, item.tenantId, d.companies) ? item : null;
}

/** The company a new item goes to: the one asked for, or the user's own. */
function targetCompany(d: Desk, body: Record<string, unknown>): string | Response {
  const id = typeof body.tenantId === 'string' && body.tenantId ? body.tenantId : d.user.tenantId;
  return canAccessCompanyFromList(d.user, id, d.companies) ? id : jsonResponse({ error: 'Forbidden for target company' }, 403);
}

const withPlanStatus = (consumer: Consumer): ServiceDeskPage['consumers'][number] => {
  const { status, daysLeft } = planStatus(consumer.subscription);
  return { ...consumer, planStatus: status, ...(daysLeft === undefined ? {} : { daysLeft }) };
};

/**
 * GET /api/service-desk?companyId=&q= — consumers, plans and tickets of the company and those below it, up to a
 * limit per list. `q` searches all consumers and tickets, for those over the limit; it leaves out the plans.
 */
export const getServiceDeskController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.view');
  if (d instanceof Response) return d;
  const companyId = c.req.query('companyId') || undefined;
  if (companyId && !canAccessCompanyFromList(d.user, companyId, d.companies)) return jsonResponse({ error: 'Forbidden for selected company' }, 403);
  const scope = getCompanyScopeForRequestFromList(d.user, companyId, d.companies);
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  const [consumers, plans, tickets] = await Promise.all([
    listDesk(d.db, 'consumer', scope, q),
    q ? [] : listDesk(d.db, 'plan', new Set([...scope, PARENT_COMPANY_ID])).then((x) => x.items),
    listDesk(d.db, 'ticket', scope, q),
  ]);
  const names = new Map(consumers.items.map((x) => [x.id, x.name]));
  const unnamed = new Set(tickets.items.map((t) => t.consumerId).filter((id) => !names.has(id)));
  for (const x of await getDesk(d.db, 'consumer', [...unnamed])) names.set(x.id, x.name);
  const page: ServiceDeskPage = {
    consumers: consumers.items.sort((a, b) => a.name.localeCompare(b.name)).map(withPlanStatus),
    plans: plans
      .filter((p) => scope.has(p.tenantId) || (p.tenantId === PARENT_COMPANY_ID && p.active))
      .sort((a, b) => a.months - b.months || a.name.localeCompare(b.name))
      .map((p) => ({ ...p, canEdit: canAccessCompanyFromList(d.user, p.tenantId, d.companies) })),
    tickets: tickets.items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((t) => ({ ...t, consumerName: names.get(t.consumerId) ?? '' })),
    more: { consumers: consumers.more, tickets: tickets.more },
  };
  return jsonResponse(page);
};

// ---- consumers ----

/** Checks devices being added to a consumer: visible to the user, of the consumer's company, and nobody else's. */
async function checkDevices(d: Desk, consumer: Consumer, before: string[]): Promise<Response | null> {
  const limit = consumer.subscription?.maxDevices ?? 0;
  const added = consumer.deviceIds.filter((id) => !before.includes(id));
  if (added.length === 0) return null;
  if (!hasPermission(d.user, 'devices.view')) return jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403);
  if (limit > 0 && consumer.deviceIds.length > limit) return jsonResponse({ error: `The plan ${consumer.subscription!.planName} covers ${limit} ${limit === 1 ? 'device' : 'devices'}` }, 400);
  const visible = new Map(filterDevicesForList(d.user, undefined, d.companies, await getDevicesFromDb(d.db)).map((x) => [x.id, x]));
  for (const id of added) {
    const device = visible.get(id);
    if (!device) return jsonResponse({ error: 'Device not found' }, 404);
    if (device.tenantId !== consumer.tenantId) return jsonResponse({ error: `${device.name} belongs to another company than this consumer` }, 400);
  }
  const others = (await consumersWithDevices(d.db, added)).filter((x) => x.id !== consumer.id);
  const taken = added.find((id) => others.some((x) => x.deviceIds.includes(id)));
  if (taken) return jsonResponse({ error: `${visible.get(taken)!.name} already belongs to another consumer` }, 409);
  return null;
}

export const createConsumerController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.create');
  if (d instanceof Response) return d;
  const body = await readBody(c);
  if (!body) return badBody();
  const tenantId = targetCompany(d, body);
  if (tenantId instanceof Response) return tenantId;
  const input = readConsumer(body);
  if (typeof input === 'string') return jsonResponse({ error: input }, 400);
  const now = new Date().toISOString();
  const consumer: Consumer = { id: newId('con'), tenantId, ...input, subscription: null, createdAt: now, updatedAt: now };
  const problem = await checkDevices(d, consumer, []);
  if (problem) return problem;
  if (!(await saveDesk(d.db, 'consumer', consumer))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'create', 'consumer', consumer.id, tenantId, `${d.user.name} added consumer ${consumer.name}`);
  return jsonResponse(withPlanStatus(consumer), 201);
};

export const updateConsumerController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.update');
  if (d instanceof Response) return d;
  const existing = await find(d, 'consumer', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Consumer not found' }, 404);
  const body = await readBody(c);
  if (!body) return badBody();
  const input = readConsumer(body, existing);
  if (typeof input === 'string') return jsonResponse({ error: input }, 400);
  const consumer: Consumer = { ...existing, ...input, updatedAt: new Date().toISOString() };
  const problem = await checkDevices(d, consumer, existing.deviceIds);
  if (problem) return problem;
  if (!(await saveDesk(d.db, 'consumer', consumer))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'update', 'consumer', consumer.id, consumer.tenantId, `${d.user.name} updated consumer ${consumer.name}`);
  return jsonResponse(withPlanStatus(consumer));
};

/** DELETE /api/service-desk/consumers/:id — also deletes the consumer's tickets, which hold their data. */
export const deleteConsumerController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.delete');
  if (d instanceof Response) return d;
  const existing = await find(d, 'consumer', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Consumer not found' }, 404);
  // Tickets first: if one fails, the consumer is still there and deleting can be tried again.
  if (!(await deleteTicketsOf(d.db, existing.id))) return jsonResponse({ error: 'The database did not delete this consumer’s tickets' }, 500);
  if (!(await deleteDesk(d.db, 'consumer', existing.id))) return jsonResponse({ error: 'The database did not delete this consumer' }, 500);
  await recordAuditEvent(c, d.user, 'delete', 'consumer', existing.id, existing.tenantId, `${d.user.name} deleted a consumer and their tickets`);
  return jsonResponse({ ok: true });
};

/** POST /api/service-desk/consumers/:id/subscription { planId, paymentRef? } — gives, renews or changes the plan. */
export const setSubscriptionController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.update');
  if (d instanceof Response) return d;
  const existing = await find(d, 'consumer', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Consumer not found' }, 404);
  const body = await readBody(c);
  if (!body) return badBody();
  const [plan] = typeof body.planId === 'string' ? await getDesk(d.db, 'plan', [body.planId]) : [];
  if (!plan?.active || (plan.tenantId !== PARENT_COMPANY_ID && plan.tenantId !== existing.tenantId)) return jsonResponse({ error: 'Choose one of the plans on offer for this consumer’s company' }, 400);
  if (plan.maxDevices > 0 && existing.deviceIds.length > plan.maxDevices) {
    return jsonResponse({ error: `${plan.name} covers ${plan.maxDevices} ${plan.maxDevices === 1 ? 'device' : 'devices'}, and this consumer has ${existing.deviceIds.length}` }, 400);
  }
  const paymentRef = typeof body.paymentRef === 'string' ? body.paymentRef.trim().slice(0, 100) : undefined;
  const consumer: Consumer = { ...existing, subscription: subscribe(existing.subscription, plan, paymentRef), updatedAt: new Date().toISOString() };
  if (!(await saveDesk(d.db, 'consumer', consumer))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'update', 'consumer', consumer.id, consumer.tenantId, `${d.user.name} set the plan of ${consumer.name} to ${plan.name} until ${consumer.subscription!.expiresAt}`);
  return jsonResponse(withPlanStatus(consumer));
};

export const cancelSubscriptionController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.update');
  if (d instanceof Response) return d;
  const existing = await find(d, 'consumer', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Consumer not found' }, 404);
  if (!existing.subscription) return jsonResponse({ error: 'This consumer has no plan' }, 409);
  const consumer: Consumer = { ...existing, subscription: null, updatedAt: new Date().toISOString() };
  if (!(await saveDesk(d.db, 'consumer', consumer))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'update', 'consumer', consumer.id, consumer.tenantId, `${d.user.name} ended the plan ${existing.subscription.planName} of ${consumer.name}`);
  return jsonResponse(withPlanStatus(consumer));
};

// ---- plans ----

export const createConsumerPlanController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.create');
  if (d instanceof Response) return d;
  const body = await readBody(c);
  if (!body) return badBody();
  const tenantId = targetCompany(d, body);
  if (tenantId instanceof Response) return tenantId;
  const input = readConsumerPlan(body);
  if (typeof input === 'string') return jsonResponse({ error: input }, 400);
  const now = new Date().toISOString();
  const plan: ConsumerPlan = { id: newId('cpl'), tenantId, ...input, createdAt: now, updatedAt: now };
  if (!(await saveDesk(d.db, 'plan', plan))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'create', 'consumer_plan', plan.id, tenantId, `${d.user.name} created consumer plan ${plan.name}`);
  return jsonResponse(plan, 201);
};

/** Consumers who already have the plan keep it as it was sold to them. */
export const updateConsumerPlanController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.update');
  if (d instanceof Response) return d;
  const existing = await find(d, 'plan', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Plan not found' }, 404);
  const body = await readBody(c);
  if (!body) return badBody();
  const input = readConsumerPlan(body, existing);
  if (typeof input === 'string') return jsonResponse({ error: input }, 400);
  const plan: ConsumerPlan = { ...existing, ...input, updatedAt: new Date().toISOString() };
  if (!(await saveDesk(d.db, 'plan', plan))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'update', 'consumer_plan', plan.id, plan.tenantId, `${d.user.name} updated consumer plan ${plan.name}`);
  return jsonResponse(plan);
};

export const deleteConsumerPlanController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.delete');
  if (d instanceof Response) return d;
  const existing = await find(d, 'plan', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Plan not found' }, 404);
  if (!(await deleteDesk(d.db, 'plan', existing.id))) return jsonResponse({ error: 'The database did not delete this plan' }, 500);
  await recordAuditEvent(c, d.user, 'delete', 'consumer_plan', existing.id, existing.tenantId, `${d.user.name} deleted consumer plan ${existing.name}`);
  return jsonResponse({ ok: true });
};

// ---- tickets ----

export const createTicketController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.create');
  if (d instanceof Response) return d;
  const body = await readBody(c);
  if (!body) return badBody();
  const consumer = await find(d, 'consumer', typeof body.consumerId === 'string' ? body.consumerId : undefined);
  if (!consumer) return jsonResponse({ error: 'Choose the consumer this ticket is for' }, 400);
  const input = readTicket(body);
  if (typeof input === 'string') return jsonResponse({ error: input }, 400);
  const now = new Date().toISOString();
  const ticket: ServiceTicket = { id: newId('tkt'), tenantId: consumer.tenantId, consumerId: consumer.id, ...input, assignee: null, notes: [], createdBy: { id: d.user.id, name: d.user.name }, createdAt: now, updatedAt: now };
  if (!(await saveDesk(d.db, 'ticket', ticket))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'create', 'ticket', ticket.id, ticket.tenantId, `${d.user.name} opened a ticket for ${consumer.name}: ${ticket.subject}`);
  return jsonResponse(ticket, 201);
};

/** PUT /api/service-desk/tickets/:id { subject?, description?, category?, priority?, status?, assignToMe? } */
export const updateTicketController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.update');
  if (d instanceof Response) return d;
  const existing = await find(d, 'ticket', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Ticket not found' }, 404);
  const body = await readBody(c);
  if (!body) return badBody();
  const input = readTicket(body, existing);
  if (typeof input === 'string') return jsonResponse({ error: input }, 400);
  const assignee = body.assignToMe === true ? { id: d.user.id, name: d.user.name } : body.assignToMe === false ? null : existing.assignee;
  const ticket: ServiceTicket = { ...existing, ...input, assignee, updatedAt: new Date().toISOString() };
  if (!(await saveDesk(d.db, 'ticket', ticket))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'update', 'ticket', ticket.id, ticket.tenantId, `${d.user.name} updated the ticket "${ticket.subject}" (${ticket.status.replace('_', ' ')})`);
  return jsonResponse(ticket);
};

export const addTicketNoteController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.update');
  if (d instanceof Response) return d;
  const existing = await find(d, 'ticket', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Ticket not found' }, 404);
  const text = (await readBody(c))?.text;
  if (typeof text !== 'string' || !text.trim() || text.length > 2000) return jsonResponse({ error: 'Write a note of at most 2000 characters' }, 400);
  if (existing.notes.length >= MAX_NOTES) return jsonResponse({ error: 'This ticket is full. Open a new one.' }, 409);
  const now = new Date().toISOString();
  const ticket: ServiceTicket = { ...existing, notes: [...existing.notes, { at: now, by: d.user.name, text: text.trim() }], updatedAt: now };
  if (!(await saveDesk(d.db, 'ticket', ticket))) return jsonResponse(NOT_SAVED, 503);
  await recordAuditEvent(c, d.user, 'update', 'ticket', ticket.id, ticket.tenantId, `${d.user.name} added a note to the ticket "${ticket.subject}"`);
  return jsonResponse(ticket, 201);
};

export const deleteTicketController = async (c: Context) => {
  const d = await desk(c, 'servicedesk.delete');
  if (d instanceof Response) return d;
  const existing = await find(d, 'ticket', c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Ticket not found' }, 404);
  if (!(await deleteDesk(d.db, 'ticket', existing.id))) return jsonResponse({ error: 'The database did not delete this ticket' }, 500);
  await recordAuditEvent(c, d.user, 'delete', 'ticket', existing.id, existing.tenantId, `${d.user.name} deleted the ticket "${existing.subject}"`);
  return jsonResponse({ ok: true });
};
