import type { Asset } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord } from '../types';
import { getDeviceUnitSystems } from './deviceSettingsService';
import { getOdometers } from './odometerService';
import { isVehicleType, type UnitSystem } from '../utils/units';

/**
 * Adds what is kept outside the asset row: the unit choice (the linked device's, else the asset's own,
 * else metric) and, for vehicles, the odometer in metres.
 */
export async function decorateAssets(db: D1Like, assets: Asset[], devices: DeviceRecord[]): Promise<Asset[]> {
  const [odometers, deviceUnits] = await Promise.all([getOdometers(db), getDeviceUnitSystems(db)]);
  const deviceById = new Map(devices.map((d) => [d.id, d]));
  return assets.map((asset) => {
    const linked = asset.deviceId ? deviceById.get(asset.deviceId) : undefined;
    const unitSystem: UnitSystem = linked?.unitSystem ?? (asset.deviceId ? deviceUnits.get(asset.deviceId) : undefined) ?? asset.unitSystem ?? 'metric';
    const decorated: Asset = { ...asset, unitSystem };
    if (isVehicleType(asset.type)) decorated.odometerM = odometers.get(asset.id) ?? 0;
    return decorated;
  });
}
