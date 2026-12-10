import type { D1Like } from '../types';
import type {
  Asset,
  Company,
  DeviceJourneyEvent,
  Driver,
  FleetAlert,
  FleetEvent,
} from '@evosensefleet/shared';
import type { DeviceRecord } from '../types';
import { getTrackerDeviceEvents, getTrackerDevices, getTrackerSchema, mergeTrackerDevices } from './trackerDeviceService';
import { applyDeviceUnitSystems } from './deviceSettingsService';
import { listAppDevices } from './deviceStoreService';
import { listFleetAlerts } from './notificationService';

async function queryPayloadRows<T>(db: D1Like, table: string): Promise<T[]> {
  const rows = await db.prepare(`SELECT payload FROM ${table}`).bind().all<{ payload: string }>();
  return rows
    .map((row) => {
      try {
        return JSON.parse(row.payload) as T;
      } catch {
        return null;
      }
    })
    .filter((value): value is T => value !== null);
}

export async function getCompaniesFromDb(db: D1Like): Promise<Company[]> {
  return queryPayloadRows<Company>(db, 'companies');
}

/**
 * Devices created in this app (payload rows) merged with devices from the telematics ingestion backend,
 * each with its unit choice (km or miles).
 */
export async function getDevicesFromDb(db: D1Like): Promise<DeviceRecord[]> {
  const tracker = await getTrackerSchema(db);
  // When the ingestion backend's normalized `devices` table lives in this same database,
  // it has no `payload` column, so there are no app-created payload rows to read.
  const legacy = tracker.isCurrentDatabase ? [] : await queryPayloadRows<DeviceRecord>(db, 'devices');
  const created = await listAppDevices(db);
  const appDevices = [...created, ...legacy.filter((d) => !created.some((c) => c.id === d.id))];
  if (!tracker.schema) return applyDeviceUnitSystems(db, appDevices);

  const companies = await queryPayloadRows<Company>(db, 'companies');
  const trackerDevices = await getTrackerDevices(db, new Set(companies.map((company) => company.id)));
  return applyDeviceUnitSystems(db, mergeTrackerDevices(appDevices, trackerDevices));
}

/** Who can be notified: id, name, role, company and status (never the password hash). */
export async function getUsersFromDb(db: D1Like): Promise<Array<{ id: string; name: string; role: string; tenantId: string; status: string }>> {
  const users = await queryPayloadRows<{ id: string; name: string; role: string; tenantId: string; status: string }>(db, 'users');
  return users.map((u) => ({ id: u.id, name: u.name, role: u.role, tenantId: u.tenantId, status: u.status }));
}

export async function getDriversFromDb(db: D1Like): Promise<Driver[]> {
  return queryPayloadRows<Driver>(db, 'drivers');
}

export async function getAssetsFromDb(db: D1Like): Promise<Asset[]> {
  return queryPayloadRows<Asset>(db, 'assets');
}

/** Alerts raised by trackers (newest first), then any older stored ones. */
export async function getAlertsFromDb(db: D1Like): Promise<FleetAlert[]> {
  const raised = await listFleetAlerts(db);
  return [...raised, ...(await queryPayloadRows<FleetAlert>(db, 'alerts'))];
}

export async function getEventsFromDb(db: D1Like): Promise<FleetEvent[]> {
  return queryPayloadRows<FleetEvent>(db, 'events');
}

/** Journey events: live GPS history from the ingestion backend when available, else stored app events. */
export async function getDeviceJourneyFromDb(
  db: D1Like,
  device: DeviceRecord,
  limit: number,
  range?: { fromMs: number; toMs: number },
): Promise<DeviceJourneyEvent[]> {
  const live = await getTrackerDeviceEvents(db, device, limit, range);
  if (live.length > 0 || range) return live;
  const stored = await getDeviceEventsFromDb(db, device.id);
  return stored.slice(0, limit);
}

export async function getDeviceEventsFromDb(db: D1Like, deviceId: string): Promise<DeviceJourneyEvent[]> {
  const rows = await db.prepare('SELECT payload FROM device_events WHERE device_id = ?').bind(deviceId).all<{ payload: string }>();
  return rows
    .map((row) => {
      try {
        const payload = JSON.parse(row.payload) as DeviceJourneyEvent[];
        return Array.isArray(payload) ? payload : null;
      } catch {
        return null;
      }
    })
    .filter((value): value is DeviceJourneyEvent[] => value !== null)
    .flat();
}

export async function getDeviceFromDb(db: D1Like, deviceId: string): Promise<DeviceRecord | null> {
  const devices = await getDevicesFromDb(db);
  return devices.find((device) => device.id === deviceId) ?? null;
}
