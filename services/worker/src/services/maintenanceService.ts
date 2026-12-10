import type { MaintenanceInput, MaintenanceKind, MaintenanceRecord, MaintenanceStatus } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { ensureFeatureTables, featureAll, featureRun, parseJson } from './featureStore';

/** Maintenance records per asset (`fleet_maintenance`, the record as JSON in `payload`). */

export const MAINTENANCE_KINDS: MaintenanceKind[] = ['service', 'oil_change', 'tyres', 'brakes', 'battery', 'inspection', 'insurance', 'registration', 'other'];
export const DUE_SOON_DAYS = 14;
export const DUE_SOON_METERS = 1_000_000; // 1,000 km
const DAY_MS = 86_400_000;

const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const parseDate = (value: string) => Date.parse(`${value}T00:00:00Z`);
export const validDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(parseDate(value));

/** Status of a record given the asset's odometer (metres) and the time now. */
export function maintenanceStatus(record: Pick<MaintenanceRecord, 'nextDueDate' | 'nextDueOdometerM'>, odometerM: number | undefined, now = Date.now()): { status: MaintenanceStatus; daysLeft?: number; metersLeft?: number } {
  const daysLeft = record.nextDueDate ? Math.ceil((parseDate(record.nextDueDate) + DAY_MS - now) / DAY_MS) - 1 : undefined;
  const metersLeft = record.nextDueOdometerM !== undefined && odometerM !== undefined ? record.nextDueOdometerM - odometerM : undefined;
  if (daysLeft === undefined && metersLeft === undefined) return { status: 'unscheduled' };
  const overdue = (daysLeft !== undefined && daysLeft < 0) || (metersLeft !== undefined && metersLeft < 0);
  const soon = (daysLeft !== undefined && daysLeft <= DUE_SOON_DAYS) || (metersLeft !== undefined && metersLeft <= DUE_SOON_METERS);
  return { status: overdue ? 'overdue' : soon ? 'due_soon' : 'ok', daysLeft, metersLeft };
}

export function withStatus(record: MaintenanceRecord, odometerM: number | undefined, now = Date.now()): MaintenanceRecord {
  return { ...record, ...maintenanceStatus(record, odometerM, now) };
}

const num = (value: unknown, max: number): number | null | undefined | 'bad' => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : 'bad';
};

/** Applies a create/update body on top of `base`; returns the record or an error message. */
export function applyMaintenanceInput(base: MaintenanceRecord, body: MaintenanceInput | null): MaintenanceRecord | string {
  if (!body || typeof body !== 'object') return 'Invalid request body';
  const next: MaintenanceRecord = { ...base };
  if (body.kind !== undefined) {
    if (!MAINTENANCE_KINDS.includes(body.kind)) return `Kind must be one of: ${MAINTENANCE_KINDS.join(', ')}`;
    next.kind = body.kind;
  }
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) return 'Name is required';
    if (name.length > 80) return 'Name can be at most 80 characters';
    next.name = name;
  }
  for (const key of ['lastDate', 'nextDueDate'] as const) {
    const v = body[key];
    if (v === undefined) continue;
    if (v === null || v === '') delete next[key];
    else if (validDate(v)) next[key] = v;
    else return `${key} must be a date like 2026-12-31`;
  }
  const limits = { lastOdometerM: 1e10, nextDueOdometerM: 1e10, intervalM: 1e9, intervalDays: 36_500 } as const;
  for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
    const n = num(body[key], limits[key]);
    if (n === 'bad') return `${key} must be a number of 0 or more`;
    if (n === null) delete next[key];
    else if (n !== undefined) next[key] = key === 'intervalDays' ? Math.round(n) : n;
  }
  if (body.notes !== undefined) next.notes = String(body.notes).slice(0, 1000);
  if (!next.name) return 'Name is required';
  return next;
}

/** "Mark as done": records it in the history and works out the next due from the intervals. */
export function markDone(record: MaintenanceRecord, done: { date: string; odometerM?: number; cost?: number; notes?: string }): MaintenanceRecord {
  const next: MaintenanceRecord = { ...record, lastDate: done.date, history: [{ ...done }, ...record.history].slice(0, 100) };
  if (done.odometerM !== undefined) next.lastOdometerM = done.odometerM;
  if (record.intervalDays) next.nextDueDate = isoDate(parseDate(done.date) + record.intervalDays * DAY_MS);
  if (record.intervalM && done.odometerM !== undefined) next.nextDueOdometerM = done.odometerM + record.intervalM;
  return next;
}

export async function listMaintenance(db: D1Like, assetId?: string): Promise<MaintenanceRecord[]> {
  if (!(await ensureFeatureTables(db))) return [];
  const rows = assetId
    ? await featureAll<{ payload: string }>(db, 'SELECT payload FROM fleet_maintenance WHERE asset_id = ?', assetId)
    : await featureAll<{ payload: string }>(db, 'SELECT payload FROM fleet_maintenance');
  return rows.map((r) => parseJson<MaintenanceRecord | null>(r.payload, null)).filter((r): r is MaintenanceRecord => !!r && !!r.id);
}

export async function saveMaintenance(db: D1Like, record: MaintenanceRecord): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const result = await featureRun(
    db,
    'INSERT INTO fleet_maintenance (id, asset_id, tenant_id, payload, updated_at) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload), updated_at = VALUES(updated_at)',
    record.id,
    record.assetId,
    record.tenantId,
    JSON.stringify(record),
    record.updatedAt,
  );
  return typeof result.affectedRows === 'number';
}

export async function deleteMaintenance(db: D1Like, id: string, assetId: string): Promise<boolean> {
  await featureRun(db, 'DELETE FROM fleet_maintenance WHERE id = ? AND asset_id = ?', id, assetId);
  return !(await listMaintenance(db, assetId)).some((r) => r.id === id);
}

export const newMaintenanceId = () => `mnt-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
