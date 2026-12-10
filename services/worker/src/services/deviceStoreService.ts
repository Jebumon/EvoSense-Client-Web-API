import type { D1Like, DeviceRecord } from '../types';
import { ensureFeatureTables, featureAll, featureFirst, featureRun, parseJson } from './featureStore';
import { getTrackerSchema } from './trackerDeviceService';

/**
 * Devices created in the web app (`fleet_app_devices`). The IMEI is unique across these and the trackers the
 * ingestion backend has already registered, so one tracker can't be added twice.
 */

export async function listAppDevices(db: D1Like): Promise<DeviceRecord[]> {
  if (!(await ensureFeatureTables(db))) return [];
  const rows = await featureAll<{ payload: string }>(db, 'SELECT payload FROM fleet_app_devices');
  return rows.map((row) => parseJson<DeviceRecord | null>(row.payload, null)).filter((d): d is DeviceRecord => !!d && !!d.id);
}

export async function getAppDevice(db: D1Like, id: string): Promise<DeviceRecord | null> {
  if (!(await ensureFeatureTables(db))) return null;
  const row = await featureFirst<{ payload: string }>(db, 'SELECT payload FROM fleet_app_devices WHERE id = ?', id);
  return row ? parseJson<DeviceRecord | null>(row.payload, null) : null;
}

/** Where this IMEI is already registered, if anywhere: a device added in the app, or a tracker from the ingestion backend. */
export async function findDeviceWithImei(db: D1Like, imei: string, exceptId?: string): Promise<'app' | 'tracker' | null> {
  if (await ensureFeatureTables(db)) {
    const app = await featureFirst<{ id: string }>(db, 'SELECT id FROM fleet_app_devices WHERE imei = ? LIMIT 1', imei);
    if (app && app.id !== exceptId) return 'app';
  }
  const { schema } = await getTrackerSchema(db);
  if (schema) {
    const tracker = await featureFirst<{ id: number }>(db, `SELECT id FROM \`${schema}\`.devices WHERE imei = ? LIMIT 1`, imei);
    if (tracker) return 'tracker';
  }
  return null;
}

export async function insertAppDevice(db: D1Like, device: DeviceRecord): Promise<boolean> {
  if (!(await ensureFeatureTables(db)) || !device.imei) return false;
  const result = await featureRun(
    db,
    'INSERT INTO fleet_app_devices (id, imei, tenant_id, payload, updated_at) VALUES (?, ?, ?, ?, ?)',
    device.id,
    device.imei,
    device.tenantId,
    JSON.stringify(device),
    new Date().toISOString(),
  );
  return typeof result.affectedRows === 'number' && result.affectedRows > 0;
}

export async function updateAppDevice(db: D1Like, device: DeviceRecord): Promise<boolean> {
  const result = await featureRun(db, 'UPDATE fleet_app_devices SET tenant_id = ?, payload = ?, updated_at = ? WHERE id = ?', device.tenantId, JSON.stringify(device), new Date().toISOString(), device.id);
  return typeof result.affectedRows === 'number';
}

export async function deleteAppDevice(db: D1Like, id: string): Promise<boolean> {
  await featureRun(db, 'DELETE FROM fleet_app_devices WHERE id = ?', id);
  return (await getAppDevice(db, id)) === null;
}
