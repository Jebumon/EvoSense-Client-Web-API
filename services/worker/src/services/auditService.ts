import type { Context } from 'hono';
import type { AuthUser, AuditAction, AuditEntity, Company, FleetEvent } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { fleetEvents } from '../repositories/eventRepository';
import type { Page } from '../utils/paging';
import { getCompanyScopeForRequestFromList, isParentUser } from './companyService';
import { ensureFeatureTables, featureAll, featureRun, parseJson } from './featureStore';

/** Company that events without a better home belong to. */
const PARENT_COMPANY_ID = 'company-parent';

/**
 * Records who did what, for the Events page. Every controller that changes something calls this after the
 * change is saved. The event is written straight to its own row: state in memory is reloaded from the
 * database on every request, so an event kept only there is lost. Never throws; a failure is logged and
 * the user's change still stands.
 */
export async function recordAuditEvent(
  c: Context,
  actor: AuthUser,
  action: AuditAction,
  entity: AuditEntity,
  entityId: string,
  tenantId: string | null | undefined,
  summary: string,
): Promise<void> {
  const event: FleetEvent = {
    id: `event-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    action,
    entity,
    entityId,
    tenantId: tenantId || PARENT_COMPANY_ID,
    createdAt: new Date().toISOString(),
    actor: { id: actor.id, name: actor.name, email: actor.email, role: actor.role },
    summary: summary.slice(0, 500),
  };

  const db = c.env?.DB as D1Like | undefined;
  if (!db) {
    fleetEvents.unshift(event);
    fleetEvents.length = Math.min(fleetEvents.length, 500);
    return;
  }
  try {
    await ensureFeatureTables(db);
    const result = await featureRun(
      db,
      'INSERT INTO fleet_app_events (id, tenant_id, payload, created_at) VALUES (?, ?, ?, ?)',
      event.id,
      event.tenantId,
      JSON.stringify(event),
      event.createdAt,
    );
    if (!result.affectedRows) console.error(`[events] not stored: ${event.summary}`);
  } catch (err) {
    console.error(`[events] not stored: ${event.summary}`, err instanceof Error ? err.message : err);
  }
}

/** Events the user may see, newest first; one page of them, or the newest 1000 when no page is asked for. */
export async function listAuditEvents(db: D1Like, user: AuthUser, companyId: string | undefined, companies: Company[], page: Page | null): Promise<FleetEvent[]> {
  if (!(await ensureFeatureTables(db))) return [];
  // The parent company looking at everything also sees events of companies that no longer exist.
  const everything = isParentUser(user) && (!companyId || companyId === PARENT_COMPANY_ID);
  const scope = everything ? [] : Array.from(getCompanyScopeForRequestFromList(user, companyId, companies));
  if (!everything && scope.length === 0) return [];
  const where = everything ? '' : `WHERE tenant_id IN (${scope.map(() => '?').join(', ')})`;
  const limit = Math.floor(page?.limit ?? 1000);
  const offset = Math.floor(page?.offset ?? 0);
  const rows = await featureAll<{ payload: string }>(
    db,
    `SELECT payload FROM fleet_app_events ${where} ORDER BY created_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`,
    ...scope,
  );
  return rows.map((row) => parseJson<FleetEvent | null>(row.payload, null)).filter((e): e is FleetEvent => e !== null);
}

/** Copies events from the old `events` table, which is no longer used. Safe to repeat. */
export async function importOldEvents(db: D1Like): Promise<void> {
  if (!(await ensureFeatureTables(db))) return;
  await featureRun(
    db,
    `INSERT IGNORE INTO fleet_app_events (id, tenant_id, payload, created_at)
     SELECT id, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tenantId')), payload, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdAt'))
     FROM events
     WHERE JSON_VALID(payload) AND JSON_EXTRACT(payload, '$.tenantId') IS NOT NULL AND JSON_EXTRACT(payload, '$.createdAt') IS NOT NULL`,
  );
}
