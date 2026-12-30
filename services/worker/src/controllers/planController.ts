import type { Context } from 'hono';
import type { AuthUser, DevicePlan, PlanCatalogItem, PlanOrder } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord } from '../types';
import { jsonResponse } from '../utils/response';
import { recordAuditEvent } from '../services/auditService';
import { getUser } from '../services/sessionService';
import { hasPermission } from '../services/permissionService';
import { filterDevicesForList, isParentUser } from '../services/companyService';
import { getAssetsFromDb, getCompaniesFromDb, getDevicesFromDb } from '../services/dbReadService';
import { attachAssetsToDevices } from '../services/assetDeviceService';
import {
  deleteCatalogItem, extendedExpiry, getOrder, listCatalog, listDevicePlans, listOrders, newId, saveCatalogItem, saveDevicePlan, saveOrder, summarise, todayStr, validDay,
} from '../services/planService';

/** HQ: admins and managers of the parent company run the catalogue and approve orders. */
export const isHq = (user: AuthUser) => isParentUser(user) && (user.role === 'super_user' || user.role === 'admin' || user.role === 'manager');

async function scope(c: Context) {
  const user = getUser(c);
  if (!user) return { error: jsonResponse({ error: 'Unauthorized' }, 401) };
  if (!hasPermission(user, 'devices.view')) return { error: jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403) };
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return { error: jsonResponse({ error: 'Plans need the database' }, 503) };
  return { user, db };
}

async function visibleDevices(db: D1Like, user: AuthUser): Promise<DeviceRecord[]> {
  const companies = await getCompaniesFromDb(db);
  const devices = filterDevicesForList(user, undefined, companies, await getDevicesFromDb(db));
  return attachAssetsToDevices(devices, await getAssetsFromDb(db));
}

const canBuy = (user: AuthUser) => user.role === 'admin' || user.role === 'manager' || hasPermission(user, 'devices.update');

/** GET /api/plans/devices — every device the caller can see with its validity (no_plan, active, expiring, expired). */
export const getDevicePlansController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  const [devices, plans] = await Promise.all([visibleDevices(s.db, s.user), listDevicePlans(s.db)]);
  return jsonResponse(devices.map((d) => summarise(d, plans.get(d.id) ?? null)));
};

/** GET /api/plans/catalog — plans on offer (HQ also sees the switched-off ones). */
export const getCatalogController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  const all = await listCatalog(s.db);
  return jsonResponse(isHq(s.user) ? all : all.filter((p) => p.active));
};

function parseCatalog(body: Record<string, unknown> | null, base?: PlanCatalogItem): PlanCatalogItem | string {
  if (!body || typeof body !== 'object') return 'Invalid request body';
  const name = String(body.name ?? base?.name ?? '').trim();
  if (!name || name.length > 60) return 'Name is required (at most 60 characters)';
  const months = Number(body.months ?? base?.months);
  if (!Number.isInteger(months) || months < 1 || months > 120) return 'Months must be a whole number from 1 to 120';
  const price = Number(body.price ?? base?.price ?? 0);
  if (!Number.isFinite(price) || price < 0 || price > 1e9) return 'Price must be a number of 0 or more';
  const currency = String(body.currency ?? base?.currency ?? 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return 'Currency must be a 3-letter code such as USD';
  const active = body.active === undefined ? base?.active ?? true : body.active === true;
  const description = body.description === undefined ? base?.description : String(body.description).slice(0, 300);
  return { id: base?.id ?? newId('plan'), name, months, price: Math.round(price * 100) / 100, currency, active, ...(description ? { description } : {}) };
}

/** POST /api/plans/catalog { name, months, price, currency?, description? } — HQ only. */
export const createCatalogController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  if (!isHq(s.user)) return jsonResponse({ error: 'Only the parent company’s managers and admins can manage plans' }, 403);
  const item = parseCatalog(await c.req.json<Record<string, unknown>>().catch(() => null));
  if (typeof item === 'string') return jsonResponse({ error: item }, 400);
  if (!(await saveCatalogItem(s.db, item))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, s.user, 'create', 'plan', item.id, s.user.tenantId, `${s.user.name} created plan ${item.name}`);
  return jsonResponse(item, 201);
};

export const updateCatalogController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  if (!isHq(s.user)) return jsonResponse({ error: 'Only the parent company’s managers and admins can manage plans' }, 403);
  const existing = (await listCatalog(s.db)).find((p) => p.id === c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Plan not found' }, 404);
  const item = parseCatalog(await c.req.json<Record<string, unknown>>().catch(() => null), existing);
  if (typeof item === 'string') return jsonResponse({ error: item }, 400);
  if (!(await saveCatalogItem(s.db, item))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, s.user, 'update', 'plan', item.id, s.user.tenantId, `${s.user.name} updated plan ${item.name}`);
  return jsonResponse(item);
};

export const deleteCatalogController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  if (!isHq(s.user)) return jsonResponse({ error: 'Only the parent company’s managers and admins can manage plans' }, 403);
  const existing = (await listCatalog(s.db)).find((p) => p.id === c.req.param('id'));
  if (!existing) return jsonResponse({ error: 'Plan not found' }, 404);
  if (!(await deleteCatalogItem(s.db, existing.id))) return jsonResponse({ error: 'The database did not delete this plan' }, 500);
  await recordAuditEvent(c, s.user, 'delete', 'plan', existing.id, s.user.tenantId, `${s.user.name} deleted plan ${existing.name}`);
  return jsonResponse({ ok: true });
};

async function deviceFor(c: Context, s: { user: AuthUser; db: D1Like }) {
  const device = (await visibleDevices(s.db, s.user)).find((d) => d.id === c.req.param('id'));
  return device ?? null;
}

/** PUT /api/devices/:id/plan { planName, startedAt?, expiresAt } — HQ sets or corrects a device's validity directly. */
export const setDevicePlanController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  if (!isHq(s.user)) return jsonResponse({ error: 'Only the parent company’s managers and admins can set a device’s validity' }, 403);
  const device = await deviceFor(c, s);
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);
  const body = await c.req.json<{ planName?: unknown; startedAt?: unknown; expiresAt?: unknown }>().catch(() => null);
  const planName = typeof body?.planName === 'string' ? body.planName.trim() : '';
  if (!planName || planName.length > 60) return jsonResponse({ error: 'Plan name is required (at most 60 characters)' }, 400);
  if (!validDay(body?.expiresAt)) return jsonResponse({ error: 'expiresAt must be a date like 2027-12-31' }, 400);
  if (body?.startedAt !== undefined && !validDay(body.startedAt)) return jsonResponse({ error: 'startedAt must be a date like 2026-12-31' }, 400);
  const existing = (await listDevicePlans(s.db)).get(device.id);
  const plan: DevicePlan = { deviceId: device.id, tenantId: device.tenantId, planName, startedAt: (body?.startedAt as string | undefined) ?? existing?.startedAt ?? todayStr(), expiresAt: body!.expiresAt as string, updatedAt: new Date().toISOString() };
  if (!(await saveDevicePlan(s.db, plan))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, s.user, 'update', 'plan', device.id, device.tenantId, `${s.user.name} set the validity of ${device.name} to ${plan.expiresAt} (${plan.planName})`);
  return jsonResponse(summarise(device, plan));
};

/** GET /api/plans/orders — requests to add validity: all of them for HQ, else those for the caller's devices. */
export const getOrdersController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  const orders = await listOrders(s.db);
  if (isHq(s.user)) return jsonResponse(orders);
  const visible = new Set((await visibleDevices(s.db, s.user)).map((d) => d.id));
  return jsonResponse(orders.filter((o) => visible.has(o.deviceId)));
};

/**
 * POST /api/devices/:id/plan/orders { planId, approve?, paymentRef?, note? } — asks for more validity ("buy").
 * It waits for HQ to approve; HQ can pass approve: true to add it straight away.
 */
export const createOrderController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  if (!canBuy(s.user)) return jsonResponse({ error: 'You need the devices.update permission to buy validity' }, 403);
  const device = await deviceFor(c, s);
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);
  const body = await c.req.json<{ planId?: unknown; approve?: unknown; paymentRef?: unknown; note?: unknown }>().catch(() => null);
  const plan = (await listCatalog(s.db)).find((p) => p.id === body?.planId && p.active);
  if (!plan) return jsonResponse({ error: 'Choose one of the available plans' }, 400);

  const orders = await listOrders(s.db);
  if (orders.some((o) => o.deviceId === device.id && o.status === 'pending')) {
    return jsonResponse({ error: 'This device already has a request waiting for approval' }, 409);
  }
  const now = new Date().toISOString();
  const order: PlanOrder = {
    id: newId('ord'), deviceId: device.id, deviceName: device.name, tenantId: device.tenantId,
    planId: plan.id, planName: plan.name, months: plan.months, price: plan.price, currency: plan.currency,
    status: 'pending', requestedBy: { id: s.user.id, name: s.user.name }, requestedAt: now,
    ...(typeof body?.note === 'string' && body.note ? { note: body.note.slice(0, 300) } : {}),
  };
  if (body?.approve === true && isHq(s.user)) {
    const done = await approve(s.db, order, s.user, typeof body.paymentRef === 'string' ? body.paymentRef : undefined, device);
    if (typeof done === 'string') return jsonResponse({ error: done }, 503);
    await recordAuditEvent(c, s.user, 'create', 'plan', order.id, order.tenantId, `${s.user.name} added ${plan.name} to ${device.name}`);
    return jsonResponse(done, 201);
  }
  if (!(await saveOrder(s.db, order))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, s.user, 'create', 'plan', order.id, order.tenantId, `${s.user.name} requested ${plan.name} for ${device.name}`);
  return jsonResponse(order, 201);
};

/** Marks the order approved and moves the device's expiry. Returns the order, or an error message. */
async function approve(db: D1Like, order: PlanOrder, user: AuthUser, paymentRef: string | undefined, device: Pick<DeviceRecord, 'id' | 'tenantId'>): Promise<PlanOrder | string> {
  const existing = (await listDevicePlans(db)).get(order.deviceId);
  const expiresAt = extendedExpiry(existing?.expiresAt, order.months);
  const plan: DevicePlan = { deviceId: order.deviceId, tenantId: device.tenantId, planName: order.planName, startedAt: existing?.startedAt ?? todayStr(), expiresAt, updatedAt: new Date().toISOString() };
  if (!(await saveDevicePlan(db, plan))) return 'Could not save the new expiry; is the database reachable?';
  const approved: PlanOrder = {
    ...order, status: 'approved', decidedBy: { id: user.id, name: user.name }, decidedAt: new Date().toISOString(), newExpiresAt: expiresAt,
    ...(paymentRef ? { paymentRef: paymentRef.slice(0, 100) } : {}),
  };
  return (await saveOrder(db, approved)) ? approved : 'Could not save the order; is the database reachable?';
}

async function pendingOrder(c: Context, s: { user: AuthUser; db: D1Like }) {
  const order = await getOrder(s.db, c.req.param('id') ?? '');
  if (!order) return jsonResponse({ error: 'Order not found' }, 404);
  const visible = isHq(s.user) || (await visibleDevices(s.db, s.user)).some((d) => d.id === order.deviceId);
  if (!visible) return jsonResponse({ error: 'Order not found' }, 404);
  if (order.status !== 'pending') return jsonResponse({ error: `This order is already ${order.status}` }, 409);
  return order;
}

/** POST /api/plans/orders/:id/approve { paymentRef? } — HQ: the order is paid; add the validity. */
export const approveOrderController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  if (!isHq(s.user)) return jsonResponse({ error: 'Only the parent company’s managers and admins can approve orders' }, 403);
  const order = await pendingOrder(c, s);
  if (order instanceof Response) return order;
  const body = await c.req.json<{ paymentRef?: unknown }>().catch(() => ({}) as { paymentRef?: unknown });
  const done = await approve(s.db, order, s.user, typeof body.paymentRef === 'string' ? body.paymentRef : undefined, { id: order.deviceId, tenantId: order.tenantId });
  if (typeof done === 'string') return jsonResponse({ error: done }, 503);
  await recordAuditEvent(c, s.user, 'update', 'plan', order.id, order.tenantId, `${s.user.name} approved ${order.planName} for ${order.deviceName}`);
  return jsonResponse(done);
};

/** POST /api/plans/orders/:id/reject { note? } — HQ. */
export const rejectOrderController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  if (!isHq(s.user)) return jsonResponse({ error: 'Only the parent company’s managers and admins can reject orders' }, 403);
  const order = await pendingOrder(c, s);
  if (order instanceof Response) return order;
  const body = await c.req.json<{ note?: unknown }>().catch(() => ({}) as { note?: unknown });
  const rejected: PlanOrder = { ...order, status: 'rejected', decidedBy: { id: s.user.id, name: s.user.name }, decidedAt: new Date().toISOString(), ...(typeof body.note === 'string' && body.note ? { note: body.note.slice(0, 300) } : {}) };
  if (!(await saveOrder(s.db, rejected))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, s.user, 'update', 'plan', order.id, order.tenantId, `${s.user.name} rejected ${order.planName} for ${order.deviceName}`);
  return jsonResponse(rejected);
};

/** POST /api/plans/orders/:id/cancel — the person who asked (or HQ) withdraws a waiting request. */
export const cancelOrderController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  const order = await pendingOrder(c, s);
  if (order instanceof Response) return order;
  if (order.requestedBy.id !== s.user.id && !isHq(s.user)) return jsonResponse({ error: 'Only the person who asked can cancel this request' }, 403);
  const cancelled: PlanOrder = { ...order, status: 'cancelled', decidedBy: { id: s.user.id, name: s.user.name }, decidedAt: new Date().toISOString() };
  if (!(await saveOrder(s.db, cancelled))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, s.user, 'update', 'plan', order.id, order.tenantId, `${s.user.name} cancelled the request for ${order.planName} for ${order.deviceName}`);
  return jsonResponse(cancelled);
};
