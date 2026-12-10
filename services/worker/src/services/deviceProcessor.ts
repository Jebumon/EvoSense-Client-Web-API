import type { Asset, Company, Geofence } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord } from '../types';
import { ensureFeatureTables, featureAll, featureFirst, featureRun } from './featureStore';
import { getAssetsFromDb, getCompaniesFromDb, getDevicesFromDb, getUsersFromDb } from './dbReadService';
import { getTrackerSchema, resolveTrackerId } from './trackerDeviceService';
import { getDescendantCompanyIdsFromList } from './companyService';
import { listAllGeofences } from './geofenceService';
import { addToOdometer } from './odometerService';
import { describeEvent, getAllNotificationSettings, insertAlert, insertNotification, pruneNotifications, recipientsFor, type NotificationPayload } from './notificationService';
import { ALERT_TYPES, DEFAULT_ALERTS_ENABLED, DEFAULT_LOW_BATTERY_PERCENT, emptyState, isAlertType, processReports, type AlertType, type DeviceProcState, type GeofenceRule, type Report } from './processing';
import { isVehicleType } from '../utils/units';
import { runScheduledChecks } from './scheduledChecks';

/**
 * Background job: reads each tracker's new reports (after a saved position in `fleet_processing_state`) and
 * turns them into geofence enter/exit, ignition and overspeed notifications and odometer distance.
 *
 * It only reads the ingestion backend's tables and writes to its own, so the live ingestion server is not
 * touched. A device seen for the first time starts from its latest report (no history is replayed), and
 * events more than an hour old (a long outage, a tracker sending stored data) update state but don't notify.
 */

const BATCH = 1000;
const MAX_BATCHES_PER_TICK = 5;
const STALE_EVENT_MS = 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

type StateRow = {
  device_id: string;
  last_report_id: number | string;
  last_t: number | string | null;
  last_gps_t: number | string | null;
  last_lat: number | string | null;
  last_lng: number | string | null;
  last_ignition: number | null;
  last_overspeed: number | null;
  last_voltage: number | string | null;
  last_battery: number | string | null;
  last_jam: number | null;
  alert_times: string | null;
};

type ReportRow = {
  id: number | string;
  report_timestamp: string | Date | null;
  latitude: number | string | null;
  longitude: number | string | null;
  gps_valid: number | boolean | null;
  ignition_state: number | boolean | null;
  speed_kph: number | string | null;
  raw_reason_flags: number | string | null;
  external_voltage_v: number | string | null;
  device_battery_level_percent: number | string | null;
  gps_jammer_detected: number | boolean | null;
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const ms = (value: string | Date | null): number | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(value)) ? '' : 'Z'));
  return Number.isNaN(date.getTime()) ? null : date.getTime();
};

function toReport(row: ReportRow): Report | null {
  const t = ms(row.report_timestamp);
  if (t === null) return null;
  return {
    id: Number(row.id),
    t,
    lat: num(row.latitude),
    lng: num(row.longitude),
    gpsValid: row.gps_valid === true || row.gps_valid === 1,
    ignition: row.ignition_state === true || row.ignition_state === 1,
    speedKph: num(row.speed_kph),
    flags: num(row.raw_reason_flags) ?? 0,
    voltage: num(row.external_voltage_v),
    battery: num(row.device_battery_level_percent),
    gpsJammed: row.gps_jammer_detected === true || row.gps_jammer_detected === 1,
  };
}

function toState(row: StateRow): DeviceProcState {
  return {
    lastReportId: Number(row.last_report_id),
    lastT: num(row.last_t),
    lastGpsT: num(row.last_gps_t),
    lastLat: num(row.last_lat),
    lastLng: num(row.last_lng),
    lastIgnition: row.last_ignition === null || row.last_ignition === undefined ? null : row.last_ignition === 1,
    lastOverspeed: row.last_overspeed === 1,
    lastVoltage: num(row.last_voltage),
    lastBattery: num(row.last_battery),
    lastJam: row.last_jam === 1,
    alertTimes: (() => {
      try {
        return row.alert_times ? (JSON.parse(row.alert_times) as DeviceProcState['alertTimes']) : {};
      } catch {
        return {};
      }
    })(),
  };
}

async function saveState(db: D1Like, deviceId: string, s: DeviceProcState): Promise<void> {
  await featureRun(
    db,
    `INSERT INTO fleet_processing_state (device_id, last_report_id, last_t, last_gps_t, last_lat, last_lng, last_ignition, last_overspeed, last_voltage, last_battery, last_jam, alert_times, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE last_report_id = VALUES(last_report_id), last_t = VALUES(last_t), last_gps_t = VALUES(last_gps_t),
       last_lat = VALUES(last_lat), last_lng = VALUES(last_lng), last_ignition = VALUES(last_ignition),
       last_overspeed = VALUES(last_overspeed), last_voltage = VALUES(last_voltage), last_battery = VALUES(last_battery),
       last_jam = VALUES(last_jam), alert_times = VALUES(alert_times), updated_at = VALUES(updated_at)`,
    deviceId,
    s.lastReportId,
    s.lastT,
    s.lastGpsT,
    s.lastLat,
    s.lastLng,
    s.lastIgnition === null ? null : s.lastIgnition ? 1 : 0,
    s.lastOverspeed ? 1 : 0,
    s.lastVoltage ?? null,
    s.lastBattery ?? null,
    s.lastJam ? 1 : 0,
    JSON.stringify(s.alertTimes ?? {}),
    new Date().toISOString(),
  );
}

const REPORT_COLUMNS = 'id, report_timestamp, latitude, longitude, gps_valid, ignition_state, speed_kph, raw_reason_flags, external_voltage_v, device_battery_level_percent, gps_jammer_detected';

/** First sight of a device: start from its latest report so history is never replayed. */
async function baseline(db: D1Like, q: string, deviceId: string, trackerId: number): Promise<DeviceProcState> {
  const latest = await featureFirst<ReportRow>(db, `SELECT ${REPORT_COLUMNS} FROM ${q}.telemetry_reports WHERE device_id = ? ORDER BY id DESC LIMIT 1`, trackerId);
  const latestFix = await featureFirst<ReportRow>(db, `SELECT ${REPORT_COLUMNS} FROM ${q}.telemetry_reports WHERE device_id = ? AND gps_valid = 1 ORDER BY id DESC LIMIT 1`, trackerId);
  const state = emptyState(latest ? Number(latest.id) : 0);
  const last = latest ? toReport(latest) : null;
  const fix = latestFix ? toReport(latestFix) : null;
  if (last) {
    state.lastT = last.t;
    state.lastIgnition = last.ignition;
    state.lastVoltage = last.voltage ?? null;
    state.lastBattery = last.battery ?? null;
    state.lastJam = last.gpsJammed ?? false;
  }
  if (fix && fix.lat !== null && fix.lng !== null) {
    state.lastGpsT = fix.t;
    state.lastLat = fix.lat;
    state.lastLng = fix.lng;
  }
  await saveState(db, deviceId, state);
  return state;
}

/** Geofences that watch this device. */
function rulesFor(device: DeviceRecord, geofences: Geofence[], companies: Company[], ownerCanSee: (g: Geofence) => boolean): GeofenceRule[] {
  return geofences
    .filter((g) => g.active)
    .filter((g) => g.deviceIds.length === 0 || g.deviceIds.includes(device.id))
    .filter((g) => (g.scope === 'app' ? getDescendantCompanyIdsFromList(g.tenantId, companies).has(device.tenantId) : ownerCanSee(g)))
    .map((g) => ({ id: g.id, name: g.name, shape: g.shape, notifyEnter: g.notifyOnEnter, notifyExit: g.notifyOnExit }));
}

const ALERT_SEVERITY: Record<AlertType, 'low' | 'medium' | 'high'> = {
  low_battery: 'medium', power_disconnected: 'medium', tampering: 'high', towing: 'high',
  panic: 'high', collision: 'high', harsh_driving: 'low', parked_motion: 'medium',
};

/** The alerts an asset raises: its own rules, else the defaults (also for a device with no asset). */
function alertsEnabledFor(asset: Asset | undefined): Set<AlertType> {
  return new Set(ALERT_TYPES.filter((type) => asset?.alertRules?.enabled?.[type] ?? DEFAULT_ALERTS_ENABLED[type]));
}

export async function processAllDevices(db: D1Like): Promise<void> {
  if (!(await ensureFeatureTables(db))) return;
  const { schema } = await getTrackerSchema(db);
  if (!schema) return;
  const q = `\`${schema}\``;

  const [companies, devices, assets, users, geofences, settings] = await Promise.all([
    getCompaniesFromDb(db),
    getDevicesFromDb(db),
    getAssetsFromDb(db),
    getUsersFromDb(db),
    listAllGeofences(db),
    getAllNotificationSettings(db),
  ]);

  const states = new Map(
    (await featureAll<StateRow>(db, 'SELECT device_id, last_report_id, last_t, last_gps_t, last_lat, last_lng, last_ignition, last_overspeed, last_voltage, last_battery, last_jam, alert_times FROM fleet_processing_state')).map((r) => [r.device_id, toState(r)]),
  );
  const insideByDevice = new Map<string, Map<string, boolean>>();
  for (const row of await featureAll<{ geofence_id: string; device_id: string; inside: number }>(db, 'SELECT geofence_id, device_id, inside FROM fleet_geofence_state')) {
    const map = insideByDevice.get(row.device_id) ?? new Map<string, boolean>();
    map.set(row.geofence_id, row.inside === 1);
    insideByDevice.set(row.device_id, map);
  }

  const assetByDevice = new Map<string, Asset>();
  for (const asset of assets) if (asset.deviceId) assetByDevice.set(asset.deviceId, asset);
  const usersById = new Map(users.map((u) => [u.id, u]));

  for (const device of devices) {
    try {
      const trackerIdText = await resolveTrackerId(db, q, device);
      if (!trackerIdText) continue;
      const trackerId = Number(trackerIdText);

      let state = states.get(device.id) ?? (await baseline(db, q, device.id, trackerId));
      if (!states.has(device.id)) continue; // just baselined; real processing starts next tick

      const asset = assetByDevice.get(device.id);
      const ownerCanSee = (g: Geofence) => {
        const owner = usersById.get(g.ownerUserId);
        if (!owner || owner.status !== 'active') return false;
        return owner.tenantId === 'company-parent' || getDescendantCompanyIdsFromList(owner.tenantId, companies).has(device.tenantId);
      };
      const rules = rulesFor(device, geofences, companies, ownerCanSee);
      const insideMap = insideByDevice.get(device.id) ?? new Map<string, boolean>();
      // Only keep state for geofences that still watch this device.
      for (const id of Array.from(insideMap.keys())) if (!rules.some((r) => r.id === id)) insideMap.delete(id);

      for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch++) {
        const rows = await featureAll<ReportRow>(
          db,
          `SELECT ${REPORT_COLUMNS} FROM ${q}.telemetry_reports WHERE device_id = ? AND id > ? ORDER BY id ASC LIMIT ${BATCH}`,
          trackerId,
          state.lastReportId,
        );
        if (rows.length === 0) break;
        const reports = rows.map(toReport).filter((r): r is Report => r !== null);
        const lastRowId = Number(rows[rows.length - 1].id);

        const result = processReports(reports, { ...state, lastReportId: Math.max(state.lastReportId, lastRowId) }, insideMap, rules, asset?.speedLimitMps ?? null, {
          alerts: alertsEnabledFor(asset),
          lowBatteryPercent: asset?.alertRules?.lowBatteryPercent ?? DEFAULT_LOW_BATTERY_PERCENT,
        });

        const now = new Date().toISOString();
        for (const [geofenceId, inside] of result.inside) {
          if (insideMap.get(geofenceId) === inside) continue;
          await featureRun(
            db,
            'INSERT INTO fleet_geofence_state (geofence_id, device_id, inside, changed_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE inside = VALUES(inside), changed_at = VALUES(changed_at)',
            geofenceId,
            device.id,
            inside ? 1 : 0,
            now,
          );
        }

        for (const event of result.events) {
          if (Date.now() - event.t > STALE_EVENT_MS) continue;
          const geofence = event.geofenceId ? geofences.find((g) => g.id === event.geofenceId) : undefined;
          const label = asset?.name ?? device.name;
          const { title, message } = describeEvent(event, label);
          const payload: NotificationPayload = {
            type: event.type,
            title,
            message,
            deviceId: device.id,
            deviceName: device.name,
            assetId: asset?.id,
            assetName: asset?.name,
            geofenceId: event.geofenceId,
            geofenceName: event.geofenceName,
            lat: event.lat ?? undefined,
            lng: event.lng ?? undefined,
            createdAt: new Date(event.t).toISOString(),
          };
          if (isAlertType(event.type)) {
            await insertAlert(db, `${event.type}:${device.id}:${event.reportId}`, device.id, {
              deviceId: device.id,
              type: event.type,
              assetId: asset?.id,
              assetName: asset?.name,
              severity: ALERT_SEVERITY[event.type],
              title: title,
              message,
              lat: event.lat ?? undefined,
              lng: event.lng ?? undefined,
              createdAt: new Date(event.t).toISOString(),
            });
          }
          for (const user of recipientsFor(event, device, asset, geofence, users, companies, settings)) {
            await insertNotification(db, user.id, `${event.type}:${device.id}:${event.geofenceId ?? ''}:${event.reportId}`, payload);
          }
        }

        // Save the position first, so a crash can lose a little distance but never count it twice.
        state = result.state;
        for (const [id, inside] of result.inside) insideMap.set(id, inside);
        await saveState(db, device.id, state);
        if (asset && isVehicleType(asset.type) && result.distanceM > 0) await addToOdometer(db, asset.id, result.distanceM);

        if (rows.length < BATCH) break;
      }
      insideByDevice.set(device.id, insideMap);
    } catch (err) {
      console.error(`[processor] ${device.id} failed:`, err instanceof Error ? err.message : err);
    }
  }
}

/** Runs processAllDevices on a timer (Node server only). */
export function startDeviceProcessorJob(db: D1Like): void {
  if (process.env.DEVICE_PROCESSING_ENABLED === 'false') {
    console.log('[processor] disabled (DEVICE_PROCESSING_ENABLED=false)');
    return;
  }
  const intervalMs = Math.max(10, Number(process.env.DEVICE_PROCESSING_INTERVAL_SECONDS || 20)) * 1000;
  let busy = false;
  let lastPrune = 0;
  let lastScheduled = 0;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await processAllDevices(db);
      if (Date.now() - lastScheduled > 30 * 60_000) {
        lastScheduled = Date.now();
        await runScheduledChecks(db);
      }
      if (Date.now() - lastPrune > PRUNE_EVERY_MS) {
        lastPrune = Date.now();
        await pruneNotifications(db);
      }
    } catch (err) {
      console.error('[processor] error:', err instanceof Error ? err.message : err);
    } finally {
      busy = false;
    }
  };
  setTimeout(() => void tick(), 20_000); // let the server finish starting first
  setInterval(() => void tick(), intervalMs).unref?.();
  console.log(`[processor] geofences, notifications and odometers every ${intervalMs / 1000}s`);
}
