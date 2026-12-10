/**
 * Units. The database only ever holds SI values (metres, metres per second); the user's choice between
 * kilometres and miles is a display preference kept per device (or per asset with no device), and every
 * value is converted when it is shown or typed in.
 */

export type UnitSystem = 'metric' | 'imperial';

export const METERS_PER_KM = 1000;
export const METERS_PER_MILE = 1609.344;
export const METERS_PER_FOOT = 0.3048;

export function isUnitSystem(value: unknown): value is UnitSystem {
  return value === 'metric' || value === 'imperial';
}

/** Legacy device setting ('km/h' | 'mi/h') to a unit system. */
export function unitSystemFromSpeedUnit(speedUnit: unknown): UnitSystem | undefined {
  if (speedUnit === 'mi/h') return 'imperial';
  if (speedUnit === 'km/h') return 'metric';
  return undefined;
}

export function speedUnitFor(system: UnitSystem): 'km/h' | 'mi/h' {
  return system === 'imperial' ? 'mi/h' : 'km/h';
}

export const kphToMps = (kph: number) => kph / 3.6;
export const mpsToKph = (mps: number) => mps * 3.6;

/** Metres to the unit system's distance unit (km or mi). */
export function metersToDistance(meters: number, system: UnitSystem): number {
  return system === 'imperial' ? meters / METERS_PER_MILE : meters / METERS_PER_KM;
}

/** A distance typed in the unit system's distance unit (km or mi) to metres. */
export function distanceToMeters(value: number, system: UnitSystem): number {
  return system === 'imperial' ? value * METERS_PER_MILE : value * METERS_PER_KM;
}

/** Metres per second to the unit system's speed unit (km/h or mi/h). */
export function mpsToSpeed(mps: number, system: UnitSystem): number {
  return system === 'imperial' ? (mps * 3600) / METERS_PER_MILE : mps * 3.6;
}

/** A speed typed in the unit system's speed unit to metres per second. */
export function speedToMps(value: number, system: UnitSystem): number {
  return system === 'imperial' ? (value * METERS_PER_MILE) / 3600 : value / 3.6;
}

/** Whether an asset type means a road vehicle (only those have an odometer). */
const VEHICLE_WORDS = /\b(vehicles?|cars?|trucks?|vans?|buses|bus|minibus|coach|lorry|lorries|pickup|suv|jeep|sedan|hatchback|taxi|cab|ambulance|motorcycles?|motorbikes?|bikes?|scooter|tractor|trailer|cargo|truck-?trailer|forklift)\b/i;

export function isVehicleType(type: string | undefined | null): boolean {
  return !!type && VEHICLE_WORDS.test(type);
}
