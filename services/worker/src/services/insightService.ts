import type { Asset, AssetInsightRow, Company, DeviceInsightRow, DevicePlan, Driver, FleetAlert, InsightReport, InsightTotals, MaintenanceRecord } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord } from '../types';
import { getDescendantCompanyIdsFromList } from './companyService';
import { planStatus } from './planService';
import { withStatus } from './maintenanceService';
import { ensureTripTables } from './tripStoreService';
import { featureAll } from './featureStore';
import { isVehicleType } from '../utils/units';

/**
 * Insights: totals per device, per asset and for the company over a period, for the download page.
 * `buildInsights` is plain data in, data out; `loadTripTotals` reads the trips table the trip sync keeps.
 */

export type TripTotals = { trips: number; distanceM: number; drivingSeconds: number; idleSeconds: number; maxSpeedKph: number };
const NO_TRIPS: TripTotals = { trips: 0, distanceM: 0, drivingSeconds: 0, idleSeconds: 0, maxSpeedKph: 0 };

const sqlUtc = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** The ingestion backend's numeric device id (as text) to the app's device id, for tracker-N devices and app devices matched by IMEI. */
export async function mapTrackerIds(db: D1Like, q: string, devices: DeviceRecord[]): Promise<Map<string, string>> {
  const byNumeric = new Map<string, string>();
  const needImei = new Map<string, string>();
  for (const d of devices) {
    if (d.id.startsWith('tracker-')) byNumeric.set(d.id.slice('tracker-'.length), d.id);
    else if (d.imei) needImei.set(d.imei, d.id);
  }
  if (needImei.size > 0) {
    for (const row of await featureAll<{ id: number; imei: string }>(db, `SELECT id, imei FROM ${q}.devices WHERE imei IN (${Array.from(needImei.keys()).map(() => '?').join(',')})`, ...needImei.keys())) {
      const deviceId = needImei.get(row.imei);
      if (deviceId) byNumeric.set(String(row.id), deviceId);
    }
  }
  return byNumeric;
}

/** Trip totals by device id (the app's device id: tracker-N, or an app device matched to its tracker by IMEI). */
export async function loadTripTotals(db: D1Like, devices: DeviceRecord[], fromMs: number, toMs: number): Promise<{ totals: Map<string, TripTotals>; dataFrom?: string }> {
  const totals = new Map<string, TripTotals>();
  const { ok, q } = await ensureTripTables(db);
  if (!ok || !q) return { totals };

  const byNumeric = await mapTrackerIds(db, q, devices);

  const rows = await featureAll<Record<string, unknown>>(
    db,
    `SELECT device_id, COUNT(*) AS trips, SUM(distance_km) AS km, SUM(driving_seconds) AS driving, SUM(idle_seconds) AS idle, MAX(max_speed_kph) AS top
     FROM ${q}.trips WHERE start_time >= ? AND start_time <= ? GROUP BY device_id`,
    sqlUtc(fromMs),
    sqlUtc(toMs),
  );
  for (const r of rows) {
    const deviceId = byNumeric.get(String(r.device_id));
    if (deviceId) totals.set(deviceId, { trips: n(r.trips), distanceM: n(r.km) * 1000, drivingSeconds: n(r.driving), idleSeconds: n(r.idle), maxSpeedKph: n(r.top) });
  }
  const first = await featureAll<{ t: unknown }>(db, `SELECT MIN(start_time) AS t FROM ${q}.trips`);
  const t = first[0]?.t;
  const dataFrom = t ? new Date(t instanceof Date ? t.getTime() : Date.parse(String(t).replace(' ', 'T') + 'Z')).toISOString() : undefined;
  return { totals, dataFrom };
}

export type InsightInput = {
  now: number;
  from: number;
  to: number;
  companyId: string;
  companies: Company[];
  devices: DeviceRecord[];
  assets: Asset[];
  drivers: Driver[];
  alerts: FleetAlert[];
  maintenance: MaintenanceRecord[];
  odometers: Map<string, number>;
  plans: Map<string, DevicePlan>;
  trips: Map<string, TripTotals>;
  tripDataFrom?: string;
};

export function buildInsights(input: InsightInput): InsightReport {
  const { now, companies, odometers, plans, trips } = input;
  const scope = getDescendantCompanyIdsFromList(input.companyId, companies);
  const companyName = (id: string) => companies.find((c) => c.id === id)?.name ?? id;
  const devices = input.devices.filter((d) => scope.has(d.tenantId));
  const assets = input.assets.filter((a) => scope.has(a.tenantId));
  const inPeriod = (a: FleetAlert) => {
    const t = Date.parse(a.createdAt);
    return t >= input.from && t <= input.to;
  };
  const alerts = input.alerts.filter(inPeriod);
  const alertsFor = (deviceId: string | undefined) => (deviceId ? alerts.filter((a) => a.deviceId === deviceId).length : 0);

  const deviceRows: DeviceInsightRow[] = devices.map((d) => {
    const t = trips.get(d.id) ?? NO_TRIPS;
    const plan = plans.get(d.id) ?? null;
    const ps = planStatus(plan, now);
    const hours = t.drivingSeconds / 3600;
    return {
      deviceId: d.id, name: d.name, imei: d.imei, companyId: d.tenantId, companyName: companyName(d.tenantId), assetName: d.assetName,
      status: d.status, lastSeen: d.lastCommunication || undefined, batteryPercent: d.batteryLevel,
      ...t, alerts: alertsFor(d.id), avgSpeedKph: hours > 0 ? Math.round((t.distanceM / 1000 / hours) * 10) / 10 : 0,
      planName: plan?.planName, planExpiresAt: plan?.expiresAt, planStatus: ps.status, planDaysLeft: ps.daysLeft,
    };
  });

  const assetRows: AssetInsightRow[] = assets.map((a) => {
    const t = (a.deviceId ? trips.get(a.deviceId) : undefined) ?? NO_TRIPS;
    const records = input.maintenance.filter((m) => m.assetId === a.id).map((m) => withStatus(m, odometers.get(a.id), now));
    const upcoming = records.filter((m) => m.status === 'overdue' || m.status === 'due_soon').sort((x, y) => (x.nextDueDate ?? '9999').localeCompare(y.nextDueDate ?? '9999'))[0];
    return {
      assetId: a.id, name: a.name, type: a.type, status: a.status, companyId: a.tenantId, companyName: companyName(a.tenantId),
      deviceName: input.devices.find((d) => d.id === a.deviceId)?.name, driverName: input.drivers.find((d) => d.id === a.driverId)?.name,
      ...(isVehicleType(a.type) ? { odometerM: odometers.get(a.id) ?? 0 } : {}),
      ...t, alerts: alertsFor(a.deviceId),
      maintenanceOverdue: records.filter((m) => m.status === 'overdue').length,
      maintenanceDueSoon: records.filter((m) => m.status === 'due_soon').length,
      ...(upcoming ? { nextMaintenance: `${upcoming.name}${upcoming.nextDueDate ? ` · ${upcoming.nextDueDate}` : ''}` } : {}),
      unitSystem: a.unitSystem ?? 'metric',
    };
  });

  const sum = (rows: InsightTotals[], key: keyof InsightTotals) => rows.reduce((s, r) => s + r[key], 0);
  const alertsByType: Record<string, number> = {};
  const scopedDeviceIds = new Set(devices.map((d) => d.id));
  for (const a of alerts) if (scopedDeviceIds.has(a.deviceId)) alertsByType[a.type ?? 'other'] = (alertsByType[a.type ?? 'other'] ?? 0) + 1;

  const byCompany = companies
    .filter((c) => scope.has(c.id))
    .map((c) => {
      const ds = deviceRows.filter((d) => d.companyId === c.id);
      return {
        companyId: c.id, companyName: c.name, devices: ds.length, online: ds.filter((d) => d.status === 'online').length,
        assets: assetRows.filter((a) => a.companyId === c.id).length, trips: sum(ds, 'trips'), distanceM: sum(ds, 'distanceM'), alerts: sum(ds, 'alerts'),
      };
    })
    .filter((row) => row.devices > 0 || row.assets > 0 || row.companyId === input.companyId);

  return {
    generatedAt: new Date(now).toISOString(), from: new Date(input.from).toISOString(), to: new Date(input.to).toISOString(),
    companyId: input.companyId, companyName: companyName(input.companyId), tripDataFrom: input.tripDataFrom,
    company: {
      devices: deviceRows.length, online: deviceRows.filter((d) => d.status === 'online').length, offline: deviceRows.filter((d) => d.status !== 'online').length,
      assets: assetRows.length, vehicles: assetRows.filter((a) => isVehicleType(a.type)).length,
      trips: sum(deviceRows, 'trips'), distanceM: sum(deviceRows, 'distanceM'), drivingSeconds: sum(deviceRows, 'drivingSeconds'), idleSeconds: sum(deviceRows, 'idleSeconds'),
      alerts: alerts.filter((a) => scopedDeviceIds.has(a.deviceId)).length, alertsByType,
      maintenanceOverdue: assetRows.reduce((s, a) => s + a.maintenanceOverdue, 0), maintenanceDueSoon: assetRows.reduce((s, a) => s + a.maintenanceDueSoon, 0),
      plansExpiring: deviceRows.filter((d) => d.planStatus === 'expiring').length, plansExpired: deviceRows.filter((d) => d.planStatus === 'expired').length,
      devicesWithoutPlan: deviceRows.filter((d) => d.planStatus === 'no_plan').length, byCompany,
    },
    devices: deviceRows.sort((a, b) => b.distanceM - a.distanceM || a.name.localeCompare(b.name)),
    assets: assetRows.sort((a, b) => b.distanceM - a.distanceM || a.name.localeCompare(b.name)),
  };
}
