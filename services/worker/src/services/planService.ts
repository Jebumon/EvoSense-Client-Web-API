import type { DevicePlan, DevicePlanSummary, PlanCatalogItem, PlanOrder, PlanStatus } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { ensureFeatureTables, featureAll, featureFirst, featureRun, parseJson } from './featureStore';

/**
 * Platform validity per device (`fleet_device_plans`), the plans HQ sells (`fleet_plan_catalog`) and requests to
 * add validity (`fleet_plan_orders`). There is no payment gateway: an order is approved by HQ, who records how it was paid.
 */

export const EXPIRING_DAYS = 30;
const DAY_MS = 86_400_000;

export const validDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`));
export const todayStr = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/** `day` plus whole calendar months (31 Jan + 1 month = 28/29 Feb, not 3 Mar). */
export function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const total = m - 1 + months;
  const year = y + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`;
}

/** Days from today to the expiry date (0 = expires today, negative = expired). */
export function daysUntil(expiresAt: string, now = Date.now()): number {
  return Math.round((Date.parse(`${expiresAt}T00:00:00Z`) - Date.parse(`${todayStr(now)}T00:00:00Z`)) / DAY_MS);
}

export function planStatus(plan: Pick<DevicePlan, 'expiresAt'> | null | undefined, now = Date.now()): { status: PlanStatus; daysLeft?: number } {
  if (!plan) return { status: 'no_plan' };
  const daysLeft = daysUntil(plan.expiresAt, now);
  return { status: daysLeft < 0 ? 'expired' : daysLeft <= EXPIRING_DAYS ? 'expiring' : 'active', daysLeft };
}

/** The expiry after adding `months`: from the current expiry when it is still in the future, else from today. */
export function extendedExpiry(currentExpiresAt: string | undefined, months: number, now = Date.now()): string {
  const today = todayStr(now);
  const base = currentExpiresAt && currentExpiresAt >= today ? currentExpiresAt : today;
  return addMonths(base, months);
}

export function summarise(device: { id: string; name: string; imei?: string; tenantId: string; assetName?: string }, plan: DevicePlan | null, now = Date.now()): DevicePlanSummary {
  return { deviceId: device.id, deviceName: device.name, imei: device.imei, tenantId: device.tenantId, assetName: device.assetName, plan, ...planStatus(plan, now) };
}

// ---- storage ----
export async function listDevicePlans(db: D1Like): Promise<Map<string, DevicePlan>> {
  const out = new Map<string, DevicePlan>();
  if (!(await ensureFeatureTables(db))) return out;
  for (const row of await featureAll<{ payload: string }>(db, 'SELECT payload FROM fleet_device_plans')) {
    const plan = parseJson<DevicePlan | null>(row.payload, null);
    if (plan?.deviceId) out.set(plan.deviceId, plan);
  }
  return out;
}

export async function saveDevicePlan(db: D1Like, plan: DevicePlan): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const result = await featureRun(
    db,
    'INSERT INTO fleet_device_plans (device_id, tenant_id, expires_at, payload, updated_at) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE tenant_id = VALUES(tenant_id), expires_at = VALUES(expires_at), payload = VALUES(payload), updated_at = VALUES(updated_at)',
    plan.deviceId,
    plan.tenantId,
    plan.expiresAt,
    JSON.stringify(plan),
    plan.updatedAt,
  );
  return typeof result.affectedRows === 'number';
}

export async function listCatalog(db: D1Like): Promise<PlanCatalogItem[]> {
  if (!(await ensureFeatureTables(db))) return [];
  return (await featureAll<{ payload: string }>(db, 'SELECT payload FROM fleet_plan_catalog'))
    .map((r) => parseJson<PlanCatalogItem | null>(r.payload, null))
    .filter((p): p is PlanCatalogItem => !!p?.id)
    .sort((a, b) => a.months - b.months || a.name.localeCompare(b.name));
}

export async function saveCatalogItem(db: D1Like, item: PlanCatalogItem): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const result = await featureRun(db, 'INSERT INTO fleet_plan_catalog (id, payload, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload), updated_at = VALUES(updated_at)', item.id, JSON.stringify(item), new Date().toISOString());
  return typeof result.affectedRows === 'number';
}

export async function deleteCatalogItem(db: D1Like, id: string): Promise<boolean> {
  await featureRun(db, 'DELETE FROM fleet_plan_catalog WHERE id = ?', id);
  return !(await listCatalog(db)).some((p) => p.id === id);
}

export async function listOrders(db: D1Like, limit = 500): Promise<PlanOrder[]> {
  if (!(await ensureFeatureTables(db))) return [];
  return (await featureAll<{ payload: string }>(db, `SELECT payload FROM fleet_plan_orders ORDER BY created_at DESC LIMIT ${Math.max(1, Math.min(limit, 2000))}`))
    .map((r) => parseJson<PlanOrder | null>(r.payload, null))
    .filter((o): o is PlanOrder => !!o?.id);
}

export async function getOrder(db: D1Like, id: string): Promise<PlanOrder | null> {
  if (!(await ensureFeatureTables(db))) return null;
  const row = await featureFirst<{ payload: string }>(db, 'SELECT payload FROM fleet_plan_orders WHERE id = ?', id);
  return row ? parseJson<PlanOrder | null>(row.payload, null) : null;
}

export async function saveOrder(db: D1Like, order: PlanOrder): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const result = await featureRun(
    db,
    'INSERT INTO fleet_plan_orders (id, device_id, tenant_id, status, payload, created_at) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status), payload = VALUES(payload)',
    order.id,
    order.deviceId,
    order.tenantId,
    order.status,
    JSON.stringify(order),
    order.requestedAt,
  );
  return typeof result.affectedRows === 'number';
}

export const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
