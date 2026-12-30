import type { Context } from 'hono';
import type { Geofence, GeofenceInput } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { recordAuditEvent } from '../services/auditService';
import { getUser } from '../services/sessionService';
import { hasPermission } from '../services/permissionService';
import { getCompaniesFromDb } from '../services/dbReadService';
import {
  MAX_GEOFENCES_PER_USER,
  canEditGeofence,
  checkGeofenceInput,
  countUserGeofences,
  deleteGeofence,
  getGeofence,
  listAllGeofences,
  listGeofencesFor,
  newGeofenceId,
  resetGeofenceState,
  saveGeofence,
} from '../services/geofenceService';

async function scope(c: Context) {
  const user = getUser(c);
  if (!user) return { error: jsonResponse({ error: 'Unauthorized' }, 401) };
  if (!hasPermission(user, 'devices.view')) return { error: jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403) };
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return { error: jsonResponse({ error: 'Geofences need the database' }, 503) };
  return { user, db, companies: await getCompaniesFromDb(db) };
}

/** GET /api/geofences — the signed-in user's own geofences plus the app-wide ones they can see. */
export const getGeofencesController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  return jsonResponse(listGeofencesFor(await listAllGeofences(s.db), s.user, s.companies));
};

/**
 * POST /api/geofences { name, scope: 'user' | 'app', shape, deviceIds?, notifyOnEnter?, notifyOnExit?, tenantId? }
 * 'user' geofences are the caller's own; 'app' ones are for a whole company and need the manager or admin role.
 */
export const createGeofenceController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  const body = await c.req.json<Partial<GeofenceInput>>().catch(() => null);
  const check = checkGeofenceInput(body, s.user, s.companies);
  if (!check.ok) return jsonResponse({ error: check.error }, check.status);
  if (check.value.scope === 'user' && (await countUserGeofences(s.db, s.user.id)) >= MAX_GEOFENCES_PER_USER) {
    return jsonResponse({ error: `You can have at most ${MAX_GEOFENCES_PER_USER} personal geofences` }, 400);
  }

  const now = new Date().toISOString();
  const geofence: Geofence = { ...check.value, id: newGeofenceId(), ownerUserId: s.user.id, ownerName: s.user.name, createdAt: now, updatedAt: now };
  if (!(await saveGeofence(s.db, geofence))) return jsonResponse({ error: 'Could not save the geofence; is the database reachable?' }, 503);
  await recordAuditEvent(c, s.user, 'create', 'geofence', geofence.id, geofence.tenantId, `${s.user.name} created geofence ${geofence.name}`);
  return jsonResponse(geofence, 201);
};

/** PUT /api/geofences/:id — change one the caller may edit (their own, or an app-wide one of their company as manager/admin). */
export const updateGeofenceController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  const existing = await getGeofence(s.db, c.req.param('id') ?? '');
  if (!existing || !listGeofencesFor([existing], s.user, s.companies).length) return jsonResponse({ error: 'Geofence not found' }, 404);
  if (!canEditGeofence(existing, s.user, s.companies)) return jsonResponse({ error: 'You can not change this geofence' }, 403);

  const body = await c.req.json<Partial<GeofenceInput>>().catch(() => null);
  const check = checkGeofenceInput(body, s.user, s.companies, existing);
  if (!check.ok) return jsonResponse({ error: check.error }, check.status);

  const updated: Geofence = { ...existing, ...check.value, updatedAt: new Date().toISOString() };
  if (!(await saveGeofence(s.db, updated))) return jsonResponse({ error: 'Could not save the geofence; is the database reachable?' }, 503);
  // The area, watched devices or on/off may have changed: devices start fresh instead of getting a false enter/exit.
  await resetGeofenceState(s.db, updated.id);
  await recordAuditEvent(c, s.user, 'update', 'geofence', updated.id, updated.tenantId, `${s.user.name} updated geofence ${updated.name}`);
  return jsonResponse(updated);
};

/** DELETE /api/geofences/:id */
export const deleteGeofenceController = async (c: Context) => {
  const s = await scope(c);
  if ('error' in s) return s.error;
  const existing = await getGeofence(s.db, c.req.param('id') ?? '');
  if (!existing || !listGeofencesFor([existing], s.user, s.companies).length) return jsonResponse({ error: 'Geofence not found' }, 404);
  if (!canEditGeofence(existing, s.user, s.companies)) return jsonResponse({ error: 'You can not delete this geofence' }, 403);
  if (!(await deleteGeofence(s.db, existing.id))) return jsonResponse({ error: 'The database did not delete this geofence' }, 500);
  await recordAuditEvent(c, s.user, 'delete', 'geofence', existing.id, existing.tenantId, `${s.user.name} deleted geofence ${existing.name}`);
  return jsonResponse({ ok: true });
};
