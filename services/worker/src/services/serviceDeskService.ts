import type { Consumer, ConsumerInput, ConsumerPlan, ConsumerPlanInput, ConsumerSubscription, ServiceTicket, TicketCategory, TicketPriority, TicketStatus } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { ensureFeatureTables, featureAll, featureRun, parseJson } from './featureStore';
import { addMonths, extendedExpiry, todayStr } from './planService';

/**
 * B2C service desk storage (`fleet_service_desk`) and rules. A consumer's plan is what the company sells them;
 * it does not touch a device's platform validity (`planService`). There is no payment gateway: staff record
 * how a plan was paid.
 */

type Kinds = { consumer: Consumer; plan: ConsumerPlan; ticket: ServiceTicket };
export type DeskKind = keyof Kinds;

export const TICKET_STATUSES: TicketStatus[] = ['open', 'in_progress', 'waiting', 'resolved'];
export const TICKET_PRIORITIES: TicketPriority[] = ['low', 'normal', 'high', 'urgent'];
export const TICKET_CATEGORIES: TicketCategory[] = ['device', 'billing', 'app', 'installation', 'other'];
const CONSUMER_STATUSES: Consumer['status'][] = ['active', 'suspended', 'closed'];

/** The most items of a kind one request loads. The rest is found with a search. */
const LIST_LIMIT: Record<DeskKind, number> = { consumer: 500, plan: 200, ticket: 300 };

const marks = (list: unknown[]) => list.map(() => '?').join(', ');
/** A LIKE pattern for text as it is written inside a JSON payload; used with ESCAPE '!'. */
const likePattern = (json: string) => `%${json.replace(/[!%_]/g, '!$&')}%`;

async function readRows<K extends DeskKind>(db: D1Like, sql: string, ...args: unknown[]): Promise<Array<Kinds[K]>> {
  if (!(await ensureFeatureTables(db))) return [];
  return (await featureAll<{ payload: string }>(db, sql, ...args)).map((r) => parseJson<Kinds[K] | null>(r.payload, null)).filter((x): x is Kinds[K] => !!x?.id);
}

/**
 * Items of these companies: unresolved tickets first, then the last changed. `more`: some were left out.
 * The inner query picks and sorts ids from the index alone, so payloads are read only for the items returned.
 */
export async function listDesk<K extends DeskKind>(db: D1Like, kind: K, tenantIds: Iterable<string>, search = ''): Promise<{ items: Array<Kinds[K]>; more: boolean }> {
  const tenants = Array.from(tenantIds);
  if (tenants.length === 0) return { items: [], more: false };
  const limit = LIST_LIMIT[kind];
  const items = await readRows<K>(
    db,
    `SELECT d.payload FROM fleet_service_desk d JOIN (
       SELECT id FROM fleet_service_desk WHERE kind = ? AND tenant_id IN (${marks(tenants)})${search ? " AND payload LIKE ? ESCAPE '!'" : ''}
       ORDER BY resolved, updated_at DESC LIMIT ${limit + 1}
     ) newest ON newest.id = d.id`,
    kind,
    ...tenants,
    ...(search ? [likePattern(JSON.stringify(search).slice(1, -1))] : []),
  );
  if (items.length <= limit) return { items, more: false };
  // The join gives no order: leave out the item that sorts last.
  const done = (x: Kinds[K]) => Number((x as ServiceTicket).status === 'resolved');
  items.sort((a, b) => done(a) - done(b) || b.updatedAt.localeCompare(a.updatedAt));
  return { items: items.slice(0, limit), more: true };
}

export async function getDesk<K extends DeskKind>(db: D1Like, kind: K, ids: string[]): Promise<Array<Kinds[K]>> {
  return ids.length === 0 ? [] : readRows<K>(db, `SELECT payload FROM fleet_service_desk WHERE id IN (${marks(ids)}) AND kind = ?`, ...ids, kind);
}

/** The consumers who have any of these devices. Reads every consumer's row, so only for when devices are added. */
export async function consumersWithDevices(db: D1Like, deviceIds: string[]): Promise<Consumer[]> {
  if (deviceIds.length === 0) return [];
  const found = await readRows<'consumer'>(
    db,
    `SELECT payload FROM fleet_service_desk WHERE kind = 'consumer' AND (${deviceIds.map(() => "payload LIKE ? ESCAPE '!'").join(' OR ')})`,
    ...deviceIds.map((id) => likePattern(JSON.stringify(id))),
  );
  return found.filter((c) => c.deviceIds.some((id) => deviceIds.includes(id)));
}

export async function saveDesk<K extends DeskKind>(db: D1Like, kind: K, item: Kinds[K]): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const ticket = kind === 'ticket' ? (item as ServiceTicket) : null;
  const result = await featureRun(
    db,
    'INSERT INTO fleet_service_desk (id, kind, tenant_id, consumer_id, resolved, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE resolved = VALUES(resolved), payload = VALUES(payload), updated_at = VALUES(updated_at)',
    item.id,
    kind,
    item.tenantId,
    ticket?.consumerId ?? null,
    ticket?.status === 'resolved' ? 1 : 0,
    JSON.stringify(item),
    item.updatedAt,
  );
  return typeof result.affectedRows === 'number';
}

export async function deleteDesk(db: D1Like, kind: DeskKind, id: string): Promise<boolean> {
  const result = await featureRun(db, 'DELETE FROM fleet_service_desk WHERE id = ? AND kind = ?', id, kind);
  return typeof result.affectedRows === 'number';
}

export async function deleteTicketsOf(db: D1Like, consumerId: string): Promise<boolean> {
  const result = await featureRun(db, "DELETE FROM fleet_service_desk WHERE consumer_id = ? AND kind = 'ticket'", consumerId);
  return typeof result.affectedRows === 'number';
}

// ---- input checks: each returns the clean values, or what is wrong ----
type Body = Record<string, unknown>;
const text = (value: unknown, fallback = '') => (typeof value === 'string' ? value.trim() : fallback);
const oneOf = <T extends string>(list: T[], value: unknown): value is T => list.includes(value as T);

export function readConsumer(body: Body, base?: Consumer): Omit<ConsumerInput, 'tenantId'> | string {
  const name = text(body.name, base?.name);
  if (!name || name.length > 100) return 'Name is required (at most 100 characters)';
  const email = text(body.email, base?.email).toLowerCase();
  if (email && (email.length > 190 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return 'The email address is not valid';
  const phone = text(body.phone, base?.phone);
  if (phone && !/^\+?[\d\s().-]{5,30}$/.test(phone)) return 'The phone number is not valid';
  if (!email && !phone) return 'Enter an email address or a phone number';
  const address = text(body.address, base?.address);
  if (address.length > 300) return 'The address may have at most 300 characters';
  const notes = text(body.notes, base?.notes);
  if (notes.length > 2000) return 'Notes may have at most 2000 characters';
  const status = body.status ?? base?.status ?? 'active';
  if (!oneOf(CONSUMER_STATUSES, status)) return 'Status must be active, suspended or closed';
  const ids = body.deviceIds ?? base?.deviceIds ?? [];
  if (!Array.isArray(ids) || ids.length > 200 || ids.some((d) => typeof d !== 'string' || !d)) return 'deviceIds must be a list of device ids';
  return { name, email, phone, address, notes, status, deviceIds: Array.from(new Set(ids as string[])) };
}

export function readConsumerPlan(body: Body, base?: ConsumerPlan): Omit<ConsumerPlanInput, 'tenantId'> | string {
  const name = text(body.name, base?.name);
  if (!name || name.length > 60) return 'Name is required (at most 60 characters)';
  const description = text(body.description, base?.description);
  if (description.length > 300) return 'The description may have at most 300 characters';
  const months = Number(body.months ?? base?.months);
  if (!Number.isInteger(months) || months < 1 || months > 120) return 'Months must be a whole number from 1 to 120';
  const price = Number(body.price ?? base?.price ?? 0);
  if (!Number.isFinite(price) || price < 0 || price > 1e9) return 'Price must be a number of 0 or more';
  const currency = text(body.currency, base?.currency ?? 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return 'Currency must be a 3-letter code such as USD';
  const maxDevices = Number(body.maxDevices ?? base?.maxDevices ?? 0);
  if (!Number.isInteger(maxDevices) || maxDevices < 0 || maxDevices > 200) return 'The device limit must be a whole number from 0 (no limit) to 200';
  const active = body.active === undefined ? base?.active ?? true : body.active === true;
  return { name, description, months, price: Math.round(price * 100) / 100, currency, maxDevices, active };
}

export function readTicket(body: Body, base?: ServiceTicket): Pick<ServiceTicket, 'subject' | 'description' | 'category' | 'priority' | 'status'> | string {
  const subject = text(body.subject, base?.subject);
  if (!subject || subject.length > 150) return 'Subject is required (at most 150 characters)';
  const description = text(body.description, base?.description);
  if (description.length > 4000) return 'The description may have at most 4000 characters';
  const category = body.category ?? base?.category ?? 'other';
  if (!oneOf(TICKET_CATEGORIES, category)) return `Category must be one of ${TICKET_CATEGORIES.join(', ')}`;
  const priority = body.priority ?? base?.priority ?? 'normal';
  if (!oneOf(TICKET_PRIORITIES, priority)) return `Priority must be one of ${TICKET_PRIORITIES.join(', ')}`;
  const status = body.status ?? base?.status ?? 'open';
  if (!oneOf(TICKET_STATUSES, status)) return `Status must be one of ${TICKET_STATUSES.join(', ')}`;
  return { subject, description, category, priority, status };
}

/** Renewing the same plan adds to what is left; a different plan starts today and replaces the old one. */
export function subscribe(current: ConsumerSubscription | null, plan: ConsumerPlan, paymentRef?: string, now = Date.now()): ConsumerSubscription {
  const today = todayStr(now);
  const renewing = current?.planId === plan.id;
  const running = renewing && current.expiresAt >= today;
  return {
    planId: plan.id, planName: plan.name, price: plan.price, currency: plan.currency, months: plan.months, maxDevices: plan.maxDevices,
    startedAt: running ? current.startedAt : today,
    expiresAt: renewing ? extendedExpiry(current.expiresAt, plan.months, now) : addMonths(today, plan.months),
    ...(paymentRef ? { paymentRef } : {}),
  };
}
