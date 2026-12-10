import type { Asset } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { ensureFeatureTables, featureAll, featureRun } from './featureStore';
import { isVehicleType } from '../utils/units';

/** Vehicle odometers, in metres, in `fleet_asset_odometers`. A user sets the value; driving adds to it. */

export async function getOdometers(db: D1Like): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!(await ensureFeatureTables(db))) return out;
  for (const row of await featureAll<{ asset_id: string; odometer_m: number | string }>(db, 'SELECT asset_id, odometer_m FROM fleet_asset_odometers')) {
    const value = Number(row.odometer_m);
    if (Number.isFinite(value)) out.set(row.asset_id, value);
  }
  return out;
}

export async function setOdometer(db: D1Like, assetId: string, meters: number): Promise<boolean> {
  if (!(await ensureFeatureTables(db))) return false;
  const now = new Date().toISOString();
  const result = await featureRun(
    db,
    'INSERT INTO fleet_asset_odometers (asset_id, odometer_m, set_at, updated_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE odometer_m = VALUES(odometer_m), set_at = VALUES(set_at), updated_at = VALUES(updated_at)',
    assetId,
    meters,
    now,
    now,
  );
  return typeof result.affectedRows === 'number';
}

/**
 * Adds driven distance (creating the odometer at 0 if nobody has set it yet). An atomic increment, so it
 * can't overwrite a value a user sets at the same moment.
 */
export async function addToOdometer(db: D1Like, assetId: string, meters: number): Promise<void> {
  if (!(meters > 0)) return;
  const now = new Date().toISOString();
  await featureRun(
    db,
    'INSERT INTO fleet_asset_odometers (asset_id, odometer_m, set_at, updated_at) VALUES (?, ?, NULL, ?) ON DUPLICATE KEY UPDATE odometer_m = odometer_m + VALUES(odometer_m), updated_at = VALUES(updated_at)',
    assetId,
    meters,
    now,
  );
}

/** Assets with their odometer (vehicles only), for listing. */
export function withOdometers(assets: Asset[], odometers: Map<string, number>): Asset[] {
  return assets.map((asset) => (isVehicleType(asset.type) && odometers.has(asset.id) ? { ...asset, odometerM: odometers.get(asset.id) } : asset));
}
