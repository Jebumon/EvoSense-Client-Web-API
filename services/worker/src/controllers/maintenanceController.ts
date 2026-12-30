import type { Context } from 'hono';
import type { MaintenanceInput, MaintenanceRecord } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { recordAuditEvent } from '../services/auditService';
import { visibleAsset } from './readController';
import { getOdometers } from '../services/odometerService';
import { applyMaintenanceInput, deleteMaintenance, listMaintenance, markDone, newMaintenanceId, saveMaintenance, validDate, withStatus } from '../services/maintenanceService';

const bySoonest = (a: MaintenanceRecord, b: MaintenanceRecord) => {
  const rank = { overdue: 0, due_soon: 1, ok: 2, unscheduled: 3 } as const;
  return rank[a.status ?? 'unscheduled'] - rank[b.status ?? 'unscheduled'] || a.name.localeCompare(b.name);
};

async function listed(db: D1Like, assetId: string) {
  const odometerM = (await getOdometers(db)).get(assetId);
  return { odometerM: odometerM ?? 0, records: (await listMaintenance(db, assetId)).map((r) => withStatus(r, odometerM)).sort(bySoonest) };
}

/** GET /api/assets/:id/maintenance — the asset's maintenance records with their status, and its odometer (metres). */
export const getMaintenanceController = async (c: Context) => {
  const scope = await visibleAsset(c, false);
  if (scope instanceof Response) return scope;
  return jsonResponse(await listed(scope.db, scope.asset.id));
};

/** POST /api/assets/:id/maintenance { kind, name, lastDate?, lastOdometerM?, intervalDays?, intervalM?, nextDueDate?, nextDueOdometerM?, notes? } */
export const createMaintenanceController = async (c: Context) => {
  const scope = await visibleAsset(c, true);
  if (scope instanceof Response) return scope;
  const body = await c.req.json<MaintenanceInput>().catch(() => null);
  const now = new Date().toISOString();
  const base: MaintenanceRecord = { id: newMaintenanceId(), assetId: scope.asset.id, tenantId: scope.asset.tenantId, kind: 'service', name: '', history: [], createdAt: now, updatedAt: now };
  const record = applyMaintenanceInput(base, body);
  if (typeof record === 'string') return jsonResponse({ error: record }, 400);
  if (!(await saveMaintenance(scope.db, record))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, scope.user, 'create', 'maintenance', record.id, scope.asset.tenantId, `${scope.user.name} added maintenance "${record.name}" to ${scope.asset.name}`);
  return jsonResponse(withStatus(record, (await getOdometers(scope.db)).get(scope.asset.id)), 201);
};

async function findRecord(c: Context, db: D1Like, assetId: string) {
  return (await listMaintenance(db, assetId)).find((r) => r.id === c.req.param('rid'));
}

/** PUT /api/assets/:id/maintenance/:rid — change any of the fields. */
export const updateMaintenanceController = async (c: Context) => {
  const scope = await visibleAsset(c, true);
  if (scope instanceof Response) return scope;
  const existing = await findRecord(c, scope.db, scope.asset.id);
  if (!existing) return jsonResponse({ error: 'Maintenance record not found' }, 404);
  const record = applyMaintenanceInput(existing, await c.req.json<MaintenanceInput>().catch(() => null));
  if (typeof record === 'string') return jsonResponse({ error: record }, 400);
  record.updatedAt = new Date().toISOString();
  if (!(await saveMaintenance(scope.db, record))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, scope.user, 'update', 'maintenance', record.id, scope.asset.tenantId, `${scope.user.name} updated maintenance "${record.name}" of ${scope.asset.name}`);
  return jsonResponse(withStatus(record, (await getOdometers(scope.db)).get(scope.asset.id)));
};

/**
 * POST /api/assets/:id/maintenance/:rid/done { date?, odometerM?, cost?, notes? } — done today (or on `date`) at the
 * given odometer (else the asset's current one); the next due date/distance follow from the intervals.
 */
export const completeMaintenanceController = async (c: Context) => {
  const scope = await visibleAsset(c, true);
  if (scope instanceof Response) return scope;
  const existing = await findRecord(c, scope.db, scope.asset.id);
  if (!existing) return jsonResponse({ error: 'Maintenance record not found' }, 404);
  const body = await c.req.json<{ date?: unknown; odometerM?: unknown; cost?: unknown; notes?: unknown }>().catch(() => ({}) as Record<string, unknown>);
  const date = body.date === undefined ? new Date().toISOString().slice(0, 10) : body.date;
  if (!validDate(date)) return jsonResponse({ error: 'date must be like 2026-12-31' }, 400);
  const odometers = await getOdometers(scope.db);
  const odometerM = body.odometerM === undefined || body.odometerM === null ? odometers.get(scope.asset.id) : Number(body.odometerM);
  if (odometerM !== undefined && (!Number.isFinite(odometerM) || odometerM < 0)) return jsonResponse({ error: 'odometerM must be a number of 0 or more' }, 400);
  const cost = body.cost === undefined || body.cost === null || body.cost === '' ? undefined : Number(body.cost);
  if (cost !== undefined && (!Number.isFinite(cost) || cost < 0)) return jsonResponse({ error: 'cost must be a number of 0 or more' }, 400);

  const done = markDone(existing, {
    date,
    ...(odometerM !== undefined ? { odometerM } : {}),
    ...(cost !== undefined ? { cost } : {}),
    ...(typeof body.notes === 'string' && body.notes ? { notes: body.notes.slice(0, 500) } : {}),
  });
  done.updatedAt = new Date().toISOString();
  if (!(await saveMaintenance(scope.db, done))) return jsonResponse({ error: 'Could not save; is the database reachable?' }, 503);
  await recordAuditEvent(c, scope.user, 'update', 'maintenance', done.id, scope.asset.tenantId, `${scope.user.name} marked maintenance "${done.name}" of ${scope.asset.name} as done`);
  return jsonResponse(withStatus(done, odometers.get(scope.asset.id)));
};

/** DELETE /api/assets/:id/maintenance/:rid */
export const deleteMaintenanceController = async (c: Context) => {
  const scope = await visibleAsset(c, true);
  if (scope instanceof Response) return scope;
  const existing = await findRecord(c, scope.db, scope.asset.id);
  if (!existing) return jsonResponse({ error: 'Maintenance record not found' }, 404);
  if (!(await deleteMaintenance(scope.db, existing.id, scope.asset.id))) return jsonResponse({ error: 'The database did not delete this record' }, 500);
  await recordAuditEvent(c, scope.user, 'delete', 'maintenance', existing.id, scope.asset.tenantId, `${scope.user.name} deleted maintenance "${existing.name}" of ${scope.asset.name}`);
  return jsonResponse({ ok: true });
};
