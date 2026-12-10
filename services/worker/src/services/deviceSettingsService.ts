import type { D1Like, DeviceRecord } from '../types';
import { ensureFeatureTables, featureAll, featureRun } from './featureStore';
import { isUnitSystem, speedUnitFor, unitSystemFromSpeedUnit, type UnitSystem } from '../utils/units';

/**
 * One unit choice (kilometres or miles) per device, kept in `fleet_device_settings`. The asset page shows
 * and changes the same value for the device linked to it, so the two pages can never disagree.
 */

/** unit_system by device id. Empty when the table can't be used. */
export async function getDeviceUnitSystems(db: D1Like): Promise<Map<string, UnitSystem>> {
  const out = new Map<string, UnitSystem>();
  if (!(await ensureFeatureTables(db))) return out;
  for (const row of await featureAll<{ device_id: string; unit_system: string }>(db, 'SELECT device_id, unit_system FROM fleet_device_settings')) {
    if (isUnitSystem(row.unit_system)) out.set(row.device_id, row.unit_system);
  }
  return out;
}

/** The device with its unit system filled in (and the matching speed label), from the table or the old speedUnit setting. */
export function withUnitSystem(device: DeviceRecord, stored: Map<string, UnitSystem>): DeviceRecord {
  const unitSystem = stored.get(device.id) ?? unitSystemFromSpeedUnit(device.settings?.speedUnit) ?? 'metric';
  return { ...device, unitSystem, speedUnit: speedUnitFor(unitSystem), settings: { ...(device.settings ?? { speedUnit: speedUnitFor(unitSystem) }), speedUnit: speedUnitFor(unitSystem), unitSystem } };
}

export async function applyDeviceUnitSystems(db: D1Like, devices: DeviceRecord[]): Promise<DeviceRecord[]> {
  const stored = await getDeviceUnitSystems(db);
  return devices.map((device) => withUnitSystem(device, stored));
}

export async function setDeviceUnitSystem(db: D1Like, deviceId: string, unitSystem: UnitSystem): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const result = await featureRun(
    db,
    'INSERT INTO fleet_device_settings (device_id, unit_system, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE unit_system = VALUES(unit_system), updated_at = VALUES(updated_at)',
    deviceId,
    unitSystem,
    new Date().toISOString(),
  );
  return typeof result.affectedRows === 'number';
}
