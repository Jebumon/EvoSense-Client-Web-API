import type { Asset } from '@evosensefleet/shared';
import type { DeviceRecord } from '../types';

/**
 * Assets and devices: an asset can be linked to one device of its own company (asset.deviceId).
 * The device then "is" that asset: the asset shows the device's data and the device shows the asset.
 */

export type LinkCheck = { ok: true } | { ok: false; status: 400 | 409; error: string };

/**
 * Whether `device` may be linked to `asset`, given every asset (a device serves one asset at a time).
 * Normally the device must be of the asset's company; `anyCompany` (parent-company users) lifts that.
 */
export function checkAssetDeviceLink(asset: Asset, device: DeviceRecord, allAssets: Asset[], anyCompany = false): LinkCheck {
  if (device.unassigned) {
    return { ok: false, status: 400, error: 'This tracker is not assigned to a company yet; assign it to a company first' };
  }
  if (!anyCompany && device.tenantId !== asset.tenantId) {
    return { ok: false, status: 400, error: 'The device must belong to the same company as the asset' };
  }
  const other = allAssets.find((a) => a.id !== asset.id && a.deviceId === device.id);
  if (other) {
    return { ok: false, status: 409, error: `This device is already linked to asset "${other.name}"; remove it there first` };
  }
  return { ok: true };
}

/** Assets with their linked device's data under `device` (null when none, or the device is not visible). */
export function enrichAssetsWithDevices(assets: Asset[], devices: DeviceRecord[]): Asset[] {
  const byId = new Map(devices.map((d) => [d.id, d]));
  return assets.map((asset) => ({ ...asset, device: asset.deviceId ? byId.get(asset.deviceId) ?? null : null }));
}

/** Devices with the asset they are linked to (assetId, assetName). */
export function attachAssetsToDevices(devices: DeviceRecord[], assets: Asset[]): DeviceRecord[] {
  const byDevice = new Map<string, Asset>();
  for (const asset of assets) if (asset.deviceId) byDevice.set(asset.deviceId, asset);
  return devices.map((device) => {
    const asset = byDevice.get(device.id);
    return asset ? { ...device, assetId: asset.id, assetName: asset.name } : device;
  });
}
