import type { AuthUser, Company, Geofence, GeofenceInput } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { ensureFeatureTables, featureAll, featureFirst, featureRun, parseJson } from './featureStore';
import { getAccessibleCompanyIdsFromList, getDescendantCompanyIdsFromList, isParentUser } from './companyService';
import { validateShape, type GeofenceShape } from '../utils/geo';

/**
 * Geofences, in `fleet_geofences` (the whole geofence as JSON in `payload`, plus columns to look them up).
 *
 * - 'user' geofences belong to one person: only they see them and only they are notified.
 * - 'app' geofences are set by a manager (or admin) for a company: everyone in that company and below, and
 *   the people above it, can see them, and they notify everyone who can see the device.
 */

export const MAX_GEOFENCES_PER_USER = 100;

export function canManageAppGeofences(user: AuthUser): boolean {
  return user.role === 'super_user' || user.role === 'admin' || user.role === 'manager';
}

export async function listAllGeofences(db: D1Like): Promise<Geofence[]> {
  if (!(await ensureFeatureTables(db))) return [];
  const rows = await featureAll<{ payload: string }>(db, 'SELECT payload FROM fleet_geofences');
  return rows.map((row) => parseJson<Geofence | null>(row.payload, null)).filter((g): g is Geofence => !!g && !!g.id);
}

export async function getGeofence(db: D1Like, id: string): Promise<Geofence | null> {
  if (!(await ensureFeatureTables(db))) return null;
  const row = await featureFirst<{ payload: string }>(db, 'SELECT payload FROM fleet_geofences WHERE id = ?', id);
  return row ? parseJson<Geofence | null>(row.payload, null) : null;
}

/** Whether the user may see (and be notified by) this geofence. */
export function geofenceVisibleTo(geofence: Geofence, user: Pick<AuthUser, 'id' | 'tenantId'>, companies: Company[]): boolean {
  if (geofence.scope === 'user') return geofence.ownerUserId === user.id;
  if (isParentUser(user as AuthUser)) return true;
  // The users of the geofence's company or of a company above it (who can access that company), and the
  // users of the companies below it (whose devices it covers).
  return getAccessibleCompanyIdsFromList(user as AuthUser, companies).has(geofence.tenantId) || isInside(geofence.tenantId, user.tenantId, companies);
}

/** True when `companyId` is `ancestorId` itself or sits below it. */
function isInside(ancestorId: string, companyId: string, companies: Company[]): boolean {
  return getDescendantCompanyIdsFromList(ancestorId, companies).has(companyId);
}

/** Whether the user may change this geofence: their own, or an app-wide one of a company they manage. */
export function canEditGeofence(geofence: Geofence, user: AuthUser, companies: Company[]): boolean {
  if (geofence.scope === 'user') return geofence.ownerUserId === user.id;
  return canManageAppGeofences(user) && getAccessibleCompanyIdsFromList(user, companies).has(geofence.tenantId);
}

export function listGeofencesFor(all: Geofence[], user: AuthUser, companies: Company[]): Geofence[] {
  return all.filter((g) => geofenceVisibleTo(g, user, companies)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

export type GeofenceCheck = { ok: true; value: Omit<Geofence, 'id' | 'ownerUserId' | 'createdAt' | 'updatedAt'> } | { ok: false; status: 400 | 403; error: string };

function parseShape(input: unknown): GeofenceShape | null {
  const s = input as { type?: unknown; center?: { lat?: unknown; lng?: unknown }; radiusM?: unknown; points?: Array<{ lat?: unknown; lng?: unknown }> } | null;
  if (!s || typeof s !== 'object') return null;
  if (s.type === 'circle') {
    return { type: 'circle', center: { lat: Number(s.center?.lat), lng: Number(s.center?.lng) }, radiusM: Number(s.radiusM) };
  }
  if (s.type === 'polygon' && Array.isArray(s.points)) {
    return { type: 'polygon', points: s.points.map((p) => ({ lat: Number(p?.lat), lng: Number(p?.lng) })) };
  }
  return null;
}

/** Checks a create/update body against the rules and the user's rights; fills defaults from `existing`. */
export function checkGeofenceInput(body: Partial<GeofenceInput> | null, user: AuthUser, companies: Company[], existing?: Geofence): GeofenceCheck {
  if (!body || typeof body !== 'object') return { ok: false, status: 400, error: 'Invalid request body' };
  const name = (body.name ?? existing?.name ?? '').toString().trim();
  if (!name) return { ok: false, status: 400, error: 'Name is required' };
  if (name.length > 80) return { ok: false, status: 400, error: 'Name can be at most 80 characters' };

  const scope = existing?.scope ?? (body.scope === 'app' ? 'app' : 'user');
  if (scope === 'app' && !canManageAppGeofences(user)) {
    return { ok: false, status: 403, error: 'Only managers and admins can add app-wide geofences' };
  }

  const shape = body.shape !== undefined ? parseShape(body.shape) : existing?.shape ?? null;
  if (!shape) return { ok: false, status: 400, error: 'A circle (centre and radius) or a polygon (points) is required' };
  const shapeError = validateShape(shape);
  if (shapeError) return { ok: false, status: 400, error: shapeError };

  let tenantId = existing?.tenantId ?? (typeof body.tenantId === 'string' && body.tenantId ? body.tenantId : user.tenantId);
  if (scope === 'user') tenantId = existing?.tenantId ?? user.tenantId;
  if (!companies.some((c) => c.id === tenantId)) return { ok: false, status: 400, error: 'Company not found' };
  if (!getAccessibleCompanyIdsFromList(user, companies).has(tenantId)) return { ok: false, status: 403, error: 'Forbidden for target company' };

  const deviceIds = body.deviceIds !== undefined ? body.deviceIds : existing?.deviceIds ?? [];
  if (!Array.isArray(deviceIds) || !deviceIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 128) || deviceIds.length > 500) {
    return { ok: false, status: 400, error: 'deviceIds must be a list of device ids' };
  }

  const notifyOnEnter = body.notifyOnEnter ?? existing?.notifyOnEnter ?? true;
  const notifyOnExit = body.notifyOnExit ?? existing?.notifyOnExit ?? true;
  const active = body.active ?? existing?.active ?? true;
  if (typeof notifyOnEnter !== 'boolean' || typeof notifyOnExit !== 'boolean' || typeof active !== 'boolean') {
    return { ok: false, status: 400, error: 'notifyOnEnter, notifyOnExit and active must be true or false' };
  }

  return { ok: true, value: { name, scope, tenantId, shape, deviceIds: Array.from(new Set(deviceIds)), notifyOnEnter, notifyOnExit, active, ownerName: existing?.ownerName ?? user.name } };
}

export async function saveGeofence(db: D1Like, geofence: Geofence): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const result = await featureRun(
    db,
    'INSERT INTO fleet_geofences (id, tenant_id, scope, owner_user_id, payload, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE tenant_id = VALUES(tenant_id), scope = VALUES(scope), owner_user_id = VALUES(owner_user_id), payload = VALUES(payload), updated_at = VALUES(updated_at)',
    geofence.id,
    geofence.tenantId,
    geofence.scope,
    geofence.ownerUserId,
    JSON.stringify(geofence),
    geofence.updatedAt,
  );
  return typeof result.affectedRows === 'number';
}

/** Forget which side of a geofence each device was on, so its next position starts fresh (no false enter/exit). */
export async function resetGeofenceState(db: D1Like, geofenceId: string): Promise<void> {
  await featureRun(db, 'DELETE FROM fleet_geofence_state WHERE geofence_id = ?', geofenceId);
}

export async function deleteGeofence(db: D1Like, id: string): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  await featureRun(db, 'DELETE FROM fleet_geofences WHERE id = ?', id);
  await resetGeofenceState(db, id);
  return (await getGeofence(db, id)) === null;
}

export async function countUserGeofences(db: D1Like, userId: string): Promise<number> {
  const row = await featureFirst<{ n: number | string }>(db, "SELECT COUNT(*) AS n FROM fleet_geofences WHERE scope = 'user' AND owner_user_id = ?", userId);
  return Number(row?.n ?? 0);
}

export function newGeofenceId(): string {
  return `geo-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}
