import type { Asset, Company, FleetNotification, Geofence } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord } from '../types';
import { ensureFeatureTables, featureAll, featureFirst, featureRun, parseJson } from './featureStore';
import { getDescendantCompanyIdsFromList } from './companyService';
import { geofenceVisibleTo } from './geofenceService';
import { NOTIFICATION_EVENT_TYPES, type NotificationEventType, type ProcEvent } from './processing';

/**
 * In-app notifications (`fleet_notifications`) and each user's per-asset choice of which events to be told
 * about (`fleet_notification_settings`). Geofence enter/exit are on until a user switches them off; the other
 * events are off until a user switches them on.
 */

export type EventToggles = Record<NotificationEventType, boolean>;

export const DEFAULT_EVENT_TOGGLES: EventToggles = {
  geofence_enter: true,
  geofence_exit: true,
  ignition_on: false,
  ignition_off: false,
  overspeed: false,
};

/** Notifications are kept this long. */
const KEEP_DAYS = 60;

export function normalizeToggles(input: unknown): EventToggles {
  const source = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_EVENT_TOGGLES };
  for (const type of NOTIFICATION_EVENT_TYPES) if (typeof source[type] === 'boolean') out[type] = source[type] as boolean;
  return out;
}

const settingsKey = (userId: string, assetId: string) => `${userId}|${assetId}`;

export async function getAllNotificationSettings(db: D1Like): Promise<Map<string, EventToggles>> {
  const out = new Map<string, EventToggles>();
  if (!(await ensureFeatureTables(db))) return out;
  for (const row of await featureAll<{ user_id: string; asset_id: string; events_json: string }>(db, 'SELECT user_id, asset_id, events_json FROM fleet_notification_settings')) {
    out.set(settingsKey(row.user_id, row.asset_id), normalizeToggles(parseJson(row.events_json, {})));
  }
  return out;
}

export async function getAssetNotificationToggles(db: D1Like, userId: string, assetId: string): Promise<EventToggles> {
  if (!(await ensureFeatureTables(db))) return { ...DEFAULT_EVENT_TOGGLES };
  const row = await featureFirst<{ events_json: string }>(db, 'SELECT events_json FROM fleet_notification_settings WHERE user_id = ? AND asset_id = ?', userId, assetId);
  return normalizeToggles(row ? parseJson(row.events_json, {}) : {});
}

export async function saveAssetNotificationToggles(db: D1Like, userId: string, assetId: string, toggles: EventToggles): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const result = await featureRun(
    db,
    'INSERT INTO fleet_notification_settings (user_id, asset_id, events_json, updated_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE events_json = VALUES(events_json), updated_at = VALUES(updated_at)',
    userId,
    assetId,
    JSON.stringify(toggles),
    new Date().toISOString(),
  );
  return typeof result.affectedRows === 'number';
}

export type RecipientUser = { id: string; name?: string; role: string; tenantId: string; status: string };

function canSeeDevice(user: RecipientUser, deviceTenantId: string, companies: Company[]): boolean {
  if (user.tenantId === 'company-parent') return true;
  return getDescendantCompanyIdsFromList(user.tenantId, companies).has(deviceTenantId);
}

/** Who is told about this event: users who can see the device, the geofence, and have this event on for the asset. */
export function recipientsFor(
  event: Pick<ProcEvent, 'type'>,
  device: Pick<DeviceRecord, 'id' | 'tenantId'>,
  asset: Pick<Asset, 'id'> | undefined,
  geofence: Geofence | undefined,
  users: RecipientUser[],
  companies: Company[],
  settings: Map<string, EventToggles>,
): RecipientUser[] {
  const isGeofenceEvent = event.type === 'geofence_enter' || event.type === 'geofence_exit';
  if (isGeofenceEvent) {
    if (!geofence || !geofence.active) return [];
    if (geofence.deviceIds.length > 0 && !geofence.deviceIds.includes(device.id)) return [];
  }
  return users.filter((user) => {
    if (user.status !== 'active') return false;
    if (!canSeeDevice(user, device.tenantId, companies)) return false;
    if (isGeofenceEvent && !geofenceVisibleTo(geofence as Geofence, user, companies)) return false;
    const toggles = (asset && settings.get(settingsKey(user.id, asset.id))) || DEFAULT_EVENT_TOGGLES;
    return toggles[event.type];
  });
}

const EVENT_PHRASE: Record<NotificationEventType, string> = {
  geofence_enter: 'entered',
  geofence_exit: 'left',
  ignition_on: 'ignition turned on',
  ignition_off: 'ignition turned off',
  overspeed: 'is over the speed limit',
};

export function describeEvent(event: ProcEvent, label: string): { title: string; message: string } {
  switch (event.type) {
    case 'geofence_enter':
      return { title: `${label} entered ${event.geofenceName}`, message: `${label} entered the geofence "${event.geofenceName}".` };
    case 'geofence_exit':
      return { title: `${label} left ${event.geofenceName}`, message: `${label} left the geofence "${event.geofenceName}".` };
    case 'ignition_on':
      return { title: `${label}: ignition on`, message: `${label} ${EVENT_PHRASE.ignition_on}.` };
    case 'ignition_off':
      return { title: `${label}: ignition off`, message: `${label} ${EVENT_PHRASE.ignition_off}.` };
    case 'overspeed':
      return { title: `${label} is speeding`, message: `${label} ${EVENT_PHRASE.overspeed}.` };
  }
}

export type NotificationPayload = Omit<FleetNotification, 'id' | 'readAt'>;

/** Stores one notification; the same event is never stored twice for a user (dedupe key). */
export async function insertNotification(db: D1Like, userId: string, dedupeKey: string, payload: NotificationPayload): Promise<void> {
  await featureRun(
    db,
    'INSERT IGNORE INTO fleet_notifications (user_id, dedupe_key, type, payload, created_at) VALUES (?, ?, ?, ?, ?)',
    userId,
    dedupeKey.slice(0, 190),
    payload.type,
    JSON.stringify(payload),
    payload.createdAt,
  );
}

type NotificationRow = { id: number | string; payload: string; read_at: string | null };

function toNotification(row: NotificationRow): FleetNotification | null {
  const payload = parseJson<NotificationPayload | null>(row.payload, null);
  return payload ? { ...payload, id: String(row.id), readAt: row.read_at ?? null } : null;
}

export async function listNotifications(db: D1Like, userId: string, limit: number, unreadOnly: boolean): Promise<FleetNotification[]> {
  if (!(await ensureFeatureTables(db))) return [];
  const capped = Math.max(1, Math.min(Math.floor(limit) || 50, 200));
  const rows = await featureAll<NotificationRow>(
    db,
    `SELECT id, payload, read_at FROM fleet_notifications WHERE user_id = ?${unreadOnly ? ' AND read_at IS NULL' : ''} ORDER BY id DESC LIMIT ${capped}`,
    userId,
  );
  return rows.map(toNotification).filter((n): n is FleetNotification => n !== null);
}

export async function countUnread(db: D1Like, userId: string): Promise<number> {
  if (!(await ensureFeatureTables(db))) return 0;
  const row = await featureFirst<{ n: number | string }>(db, 'SELECT COUNT(*) AS n FROM fleet_notifications WHERE user_id = ? AND read_at IS NULL', userId);
  return Number(row?.n ?? 0);
}

/** Marks the given notifications (or all of the user's) as read. Only ever touches the user's own rows. */
export async function markRead(db: D1Like, userId: string, ids: string[] | 'all'): Promise<void> {
  if (!(await ensureFeatureTables(db))) return;
  const now = new Date().toISOString();
  if (ids === 'all') {
    await featureRun(db, 'UPDATE fleet_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now, userId);
    return;
  }
  const numeric = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
  if (numeric.length === 0) return;
  await featureRun(db, `UPDATE fleet_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (${numeric.map(() => '?').join(',')})`, now, userId, ...numeric);
}

export async function pruneNotifications(db: D1Like): Promise<void> {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString();
  await featureRun(db, 'DELETE FROM fleet_notifications WHERE created_at < ?', cutoff);
}
