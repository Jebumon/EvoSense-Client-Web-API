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
  const [stored, tripModes] = await Promise.all([getDeviceUnitSystems(db), getDeviceTripModes(db)]);
  return devices.map((device) => {
    const out = withUnitSystem(device, stored);
    return { ...out, settings: { ...out.settings!, tripMode: tripModes.get(device.id) ?? 'system' } };
  });
}

/**
 * How trips are found for a device, also kept in `fleet_device_settings`:
 *  - 'system' (default): from movement, ignition and stops (tripService.computeTrips)
 *  - 'device': from the tracker's own journey start/stop reports (tripJourneyService.computeJourneyTrips)
 */
export type TripMode = 'system' | 'device';

export function isTripMode(value: unknown): value is TripMode {
  return value === 'system' || value === 'device';
}

/** trip_mode by device id, for devices that have one set. Empty when the table can't be used. */
export async function getDeviceTripModes(db: D1Like): Promise<Map<string, TripMode>> {
  const out = new Map<string, TripMode>();
  if (!(await ensureFeatureTables(db))) return out;
  for (const row of await featureAll<{ device_id: string; trip_mode: string | null }>(
    db,
    'SELECT device_id, trip_mode FROM fleet_device_settings WHERE trip_mode IS NOT NULL',
  )) {
    if (isTripMode(row.trip_mode)) out.set(row.device_id, row.trip_mode);
  }
  return out;
}

export async function getDeviceTripMode(db: D1Like, deviceId: string): Promise<TripMode> {
  if (!(await ensureFeatureTables(db))) return 'system';
  const rows = await featureAll<{ trip_mode: string | null }>(db, 'SELECT trip_mode FROM fleet_device_settings WHERE device_id = ? LIMIT 1', deviceId);
  return isTripMode(rows[0]?.trip_mode) ? rows[0].trip_mode : 'system';
}

/** Saves the trip mode. A new row takes the device's current unit system so that choice doesn't change. */
export async function setDeviceTripMode(db: D1Like, device: DeviceRecord, tripMode: TripMode): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const unitSystem = device.unitSystem ?? unitSystemFromSpeedUnit(device.settings?.speedUnit) ?? 'metric';
  const result = await featureRun(
    db,
    'INSERT INTO fleet_device_settings (device_id, unit_system, trip_mode, updated_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE trip_mode = VALUES(trip_mode), updated_at = VALUES(updated_at)',
    device.id,
    unitSystem,
    tripMode,
    new Date().toISOString(),
  );
  return typeof result.affectedRows === 'number';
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
