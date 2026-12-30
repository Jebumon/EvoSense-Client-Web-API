import type { Context } from 'hono';
import type { AuthUser, UserPermission } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { readPage } from '../utils/paging';
import { sessions } from '../repositories/authRepository';
import { recordAuditEvent } from '../services/auditService';
import { filterDevicesForList, inScope } from '../services/companyService';
import { getCompaniesFromDb, getDevicesFromDb } from '../services/dbReadService';
import { hasPermission } from '../services/permissionService';
import { endSession, findSessionToken, listSessions, listSignIns } from '../services/presenceService';
import { getUser, tokenFrom } from '../services/sessionService';
import { canManageUser } from '../services/superUserService';
import { getSystemConnections, getSystemDatabase, getSystemHealth } from '../services/systemHealthService';

function scope(c: Context, permission: UserPermission): { user: AuthUser; db: D1Like } | Response {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, permission)) return jsonResponse({ error: `Forbidden: missing ${permission} permission` }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'This needs the database' }, 503);
  return { user, db };
}

/** GET /api/system/sessions — signed-in users, online ones first, with IP address and link time. */
export const getSessionsController = async (c: Context) => {
  const s = scope(c, 'system.view');
  return s instanceof Response ? s : jsonResponse(listSessions(s.user, tokenFrom(c)));
};

/** POST /api/system/sessions/:id/sign-out — ends that session at once. */
export const signOutSessionController = async (c: Context) => {
  const s = scope(c, 'system.manage');
  if (s instanceof Response) return s;
  const token = findSessionToken(c.req.param('id') ?? '');
  const target = token ? sessions.get(token)?.user : undefined;
  if (!token || !target || !inScope(s.user, target.tenantId)) return jsonResponse({ error: 'That session has already ended' }, 404);
  if (!canManageUser(s.user, target)) return jsonResponse({ error: 'You cannot sign out this Super User' }, 403);
  await endSession(s.db, token, 'forced');
  await recordAuditEvent(c, s.user, 'update', 'user', target.id, target.tenantId, `${s.user.name} signed out ${target.email}`);
  return jsonResponse({ ok: true });
};

/** GET /api/system/sign-ins?limit&offset — sign-ins and failed attempts, newest first. */
export const getSignInsController = async (c: Context) => {
  const s = scope(c, 'system.view');
  return s instanceof Response ? s : jsonResponse(await listSignIns(s.db, s.user, readPage(c) ?? { limit: 50, offset: 0 }));
};

/** GET /api/system/health — load and health of the API, database and ingestion server. */
export const getHealthController = async (c: Context) => {
  const s = scope(c, 'system.view');
  return s instanceof Response ? s : jsonResponse(await getSystemHealth(s.db));
};

/** GET /api/system/database — total size, size of each table, and MySQL connection use. */
export const getDatabaseController = async (c: Context) => {
  const s = scope(c, 'system.view');
  return s instanceof Response ? s : jsonResponse(await getSystemDatabase(s.db));
};

/** GET /api/system/connections — tracker links and what ended them in the last 24 hours. */
export const getConnectionsController = async (c: Context) => {
  const s = scope(c, 'system.view');
  if (s instanceof Response) return s;
  const devices = filterDevicesForList(s.user, undefined, await getCompaniesFromDb(s.db), await getDevicesFromDb(s.db));
  return jsonResponse(await getSystemConnections(s.db, devices));
};
