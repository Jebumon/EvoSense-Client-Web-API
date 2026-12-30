import type { D1Like, DeviceRecord } from '../types';
import { getTrackerSchema, getTrackerTripReports, resolveTrackerId } from './trackerDeviceService';
import { computeTrips, type DeviceTrip, type TripEndReason, type TripIdlePeriod, type TripReport, type TripTrigger } from './tripService';
import { computeJourneyTrips } from './tripJourneyService';
import { getDeviceTripMode, type TripMode } from './deviceSettingsService';

/** Trips from reports, the way the device's trip mode says. */
export function computeTripsFor(mode: TripMode, deviceId: string, reports: TripReport[], now = Date.now()): DeviceTrip[] {
  return mode === 'device' ? computeJourneyTrips(deviceId, reports, now) : computeTrips(deviceId, reports, now);
}

/**
 * Stores trips in MySQL (`trips` + `trip_idle_periods`, next to the tracker's tables).
 * Trips are computed from telemetry_reports and synced incrementally:
 * completed trips are final; the in-progress trip is rewritten on each sync.
 * Everything fails soft: if the tables can't be used, callers fall back to on-the-fly trips.
 */

const BACKFILL_MS = Number(process.env.TRIP_BACKFILL_DAYS || 30) * 86_400_000;
const MIN_SYNC_INTERVAL_MS = 20_000;

const tablesReady = new Map<string, Promise<boolean>>();
const syncLocks = new Map<number, Promise<void>>();
const lastSyncAt = new Map<number, number>();

function sqlUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  const d = new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
  return d.toISOString();
}

function n(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const x = Number(value);
  return Number.isFinite(x) ? x : null;
}

export function tripTablesSql(q: string): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${q}.trips (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      device_id INT UNSIGNED NOT NULL COMMENT 'devices.id of the tracker',
      imei VARCHAR(20) NULL,
      status ENUM('in_progress','completed') NOT NULL,
      start_trigger ENUM('ignition','voltage','movement') NOT NULL COMMENT 'what was detected with the first movement',
      end_reason ENUM('ignition_off','stopped','no_data','in_progress') NOT NULL,
      start_time DATETIME(3) NOT NULL,
      end_time DATETIME(3) NOT NULL,
      start_latitude DECIMAL(10,7) NULL,
      start_longitude DECIMAL(10,7) NULL,
      end_latitude DECIMAL(10,7) NULL,
      end_longitude DECIMAL(10,7) NULL,
      duration_seconds INT UNSIGNED NOT NULL,
      driving_seconds INT UNSIGNED NOT NULL,
      idle_seconds INT UNSIGNED NOT NULL DEFAULT 0,
      idle_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
      distance_km DECIMAL(10,3) NOT NULL,
      max_speed_kph DECIMAL(6,2) NULL,
      avg_speed_kph DECIMAL(6,2) NULL COMMENT 'distance / driving time',
      start_report_id BIGINT UNSIGNED NULL,
      end_report_id BIGINT UNSIGNED NULL,
      report_count INT UNSIGNED NOT NULL DEFAULT 0,
      route_json MEDIUMTEXT NULL COMMENT 'downsampled [[lat,lng],...]',
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY uk_trip_device_start (device_id, start_time),
      INDEX idx_trip_device_end (device_id, end_time),
      INDEX idx_trip_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS ${q}.trip_idle_periods (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      trip_id BIGINT UNSIGNED NOT NULL,
      start_time DATETIME(3) NOT NULL,
      end_time DATETIME(3) NOT NULL,
      duration_seconds INT UNSIGNED NOT NULL,
      latitude DECIMAL(10,7) NULL,
      longitude DECIMAL(10,7) NULL,
      ignition_source ENUM('ignition','voltage') NOT NULL,
      PRIMARY KEY (id),
      INDEX idx_idle_trip (trip_id, start_time),
      CONSTRAINT fk_idle_trip FOREIGN KEY (trip_id) REFERENCES ${q}.trips(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  ];
}

/** Creates the tables once per process. Returns false if they can't be used. */
export async function ensureTripTables(db: D1Like): Promise<{ ok: boolean; q: string | null }> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return { ok: false, q: null };
  const q = `\`${schema}\``;
  let ready = tablesReady.get(schema);
  if (!ready) {
    ready = (async () => {
      if (!db.exec) return false;
      try {
        for (const sql of tripTablesSql(q)) await db.exec(sql);
        console.log(`[trips] tables ready in ${q}`);
        return true;
      } catch (err) {
        console.error('[trips] could not create trip tables; using on-the-fly trips:', err instanceof Error ? err.message : err);
        tablesReady.delete(schema); // retry on a later call
        return false;
      }
    })();
    tablesReady.set(schema, ready);
  }
  return { ok: await ready, q };
}

async function all<T>(db: D1Like, sql: string, ...args: unknown[]): Promise<T[]> {
  try {
    const rows = await db.prepare(sql).bind(...args).all<T>();
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.error('[trips] query failed:', err instanceof Error ? err.message : err);
    return [];
  }
}

async function run(db: D1Like, sql: string, ...args: unknown[]): Promise<{ insertId?: number; affectedRows?: number }> {
  try {
    return ((await db.prepare(sql).bind(...args).run()) ?? {}) as { insertId?: number; affectedRows?: number };
  } catch (err) {
    console.error('[trips] write failed:', err instanceof Error ? err.message : err);
    return {};
  }
}

async function upsertTrip(db: D1Like, q: string, trackerId: number, imei: string | null, trip: DeviceTrip): Promise<void> {
  const result = await run(
    db,
    `INSERT INTO ${q}.trips (
       device_id, imei, status, start_trigger, end_reason, start_time, end_time,
       start_latitude, start_longitude, end_latitude, end_longitude,
       duration_seconds, driving_seconds, idle_seconds, idle_count, distance_km,
       max_speed_kph, avg_speed_kph, start_report_id, end_report_id, report_count, route_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       id = LAST_INSERT_ID(id),
       imei = VALUES(imei), status = VALUES(status), start_trigger = VALUES(start_trigger),
       end_reason = VALUES(end_reason), end_time = VALUES(end_time),
       start_latitude = VALUES(start_latitude), start_longitude = VALUES(start_longitude),
       end_latitude = VALUES(end_latitude), end_longitude = VALUES(end_longitude),
       duration_seconds = VALUES(duration_seconds), driving_seconds = VALUES(driving_seconds),
       idle_seconds = VALUES(idle_seconds), idle_count = VALUES(idle_count), distance_km = VALUES(distance_km),
       max_speed_kph = VALUES(max_speed_kph), avg_speed_kph = VALUES(avg_speed_kph),
       start_report_id = VALUES(start_report_id), end_report_id = VALUES(end_report_id),
       report_count = VALUES(report_count), route_json = VALUES(route_json)`,
    trackerId,
    imei,
    trip.inProgress ? 'in_progress' : 'completed',
    trip.startTrigger,
    trip.endReason,
    sqlUtc(Date.parse(trip.start.t)),
    sqlUtc(Date.parse(trip.end.t)),
    trip.start.lat,
    trip.start.lng,
    trip.end.lat,
    trip.end.lng,
    trip.durationSeconds,
    trip.drivingSeconds,
    trip.idleSeconds,
    Math.min(trip.idleCount, 65535),
    trip.distanceKm,
    trip.maxSpeedKph,
    trip.averageSpeedKph,
    trip.startReportId ?? null,
    trip.endReportId ?? null,
    trip.reportCount,
    JSON.stringify(trip.path),
  );
  const tripId = result.insertId;
  if (!tripId) return;

  await run(db, `DELETE FROM ${q}.trip_idle_periods WHERE trip_id = ?`, tripId);
  for (const idle of trip.idlePeriods) {
    await run(
      db,
      `INSERT INTO ${q}.trip_idle_periods (trip_id, start_time, end_time, duration_seconds, latitude, longitude, ignition_source)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      tripId,
      sqlUtc(Date.parse(idle.start)),
      sqlUtc(Date.parse(idle.end)),
      idle.durationSeconds,
      idle.lat,
      idle.lng,
      idle.source,
    );
  }
}

/** Brings the trips table up to date for one device. Safe to call often (throttled, one at a time). */
export async function syncDeviceTrips(db: D1Like, device: DeviceRecord, force = false): Promise<boolean> {
  const { ok, q } = await ensureTripTables(db);
  if (!ok || !q) return false;
  const idText = await resolveTrackerId(db, q, device);
  if (!idText) return false;
  const trackerId = Number(idText);

  const running = syncLocks.get(trackerId);
  if (running) {
    await running;
    return true;
  }
  if (!force && Date.now() - (lastSyncAt.get(trackerId) ?? 0) < MIN_SYNC_INTERVAL_MS) return true;

  const job = (async () => {
    const now = Date.now();
    const last = await all<{ last_end: unknown }>(
      db,
      `SELECT MAX(end_time) AS last_end FROM ${q}.trips WHERE device_id = ? AND status = 'completed'`,
      trackerId,
    );
    const lastEnd = last[0]?.last_end ? Date.parse(iso(last[0].last_end)) : null;
    const from = lastEnd !== null && Number.isFinite(lastEnd) ? lastEnd + 1 : now - BACKFILL_MS;

    const [reports, mode] = await Promise.all([getTrackerTripReports(db, device, from, now), getDeviceTripMode(db, device.id)]);
    const trips = computeTripsFor(mode, device.id, reports, now);

    for (const trip of [...trips].reverse()) {
      await upsertTrip(db, q, trackerId, device.imei ?? null, trip);
    }

    // Drop in-progress rows that no longer match (e.g. the trip turned out to be GPS noise).
    const keep = trips.filter((t) => t.inProgress).map((t) => sqlUtc(Date.parse(t.start.t)));
    const stale = await all<{ id: number; start_time: unknown }>(
      db,
      `SELECT id, start_time FROM ${q}.trips WHERE device_id = ? AND status = 'in_progress'`,
      trackerId,
    );
    for (const row of stale) {
      if (!keep.includes(sqlUtc(Date.parse(iso(row.start_time))))) {
        await run(db, `DELETE FROM ${q}.trips WHERE id = ?`, row.id);
      }
    }
    lastSyncAt.set(trackerId, Date.now());
  })()
    .catch((err) => console.error('[trips] sync failed:', err instanceof Error ? err.message : err))
    .finally(() => syncLocks.delete(trackerId));

  syncLocks.set(trackerId, job);
  await job;
  return true;
}

/**
 * After the trip mode changes: drops the device's stored trips and rebuilds the last TRIP_BACKFILL_DAYS
 * the new way. Older trips are not rebuilt.
 */
export async function rebuildDeviceTrips(db: D1Like, device: DeviceRecord): Promise<boolean> {
  const { ok, q } = await ensureTripTables(db);
  if (!ok || !q) return false;
  const idText = await resolveTrackerId(db, q, device);
  if (!idText) return false;
  const trackerId = Number(idText);
  const running = syncLocks.get(trackerId);
  if (running) await running;
  await run(db, `DELETE FROM ${q}.trips WHERE device_id = ?`, trackerId); // idle periods go with them (ON DELETE CASCADE)
  lastSyncAt.delete(trackerId);
  return syncDeviceTrips(db, device, true);
}

type TripRow = {
  id: number;
  device_id: number;
  status: string;
  start_trigger: TripTrigger;
  end_reason: TripEndReason;
  start_time: unknown;
  end_time: unknown;
  start_latitude: unknown;
  start_longitude: unknown;
  end_latitude: unknown;
  end_longitude: unknown;
  duration_seconds: unknown;
  driving_seconds: unknown;
  idle_seconds: unknown;
  idle_count: unknown;
  distance_km: unknown;
  max_speed_kph: unknown;
  avg_speed_kph: unknown;
  start_report_id: unknown;
  end_report_id: unknown;
  report_count: unknown;
  route_json: string | null;
};

type IdleRow = {
  trip_id: number;
  start_time: unknown;
  end_time: unknown;
  duration_seconds: unknown;
  latitude: unknown;
  longitude: unknown;
  ignition_source: 'ignition' | 'voltage';
};

/** Stored trips overlapping [from, to], newest first. null = table not usable (caller falls back). */
export async function readStoredTrips(db: D1Like, device: DeviceRecord, fromMs: number, toMs: number): Promise<DeviceTrip[] | null> {
  const { ok, q } = await ensureTripTables(db);
  if (!ok || !q) return null;
  const idText = await resolveTrackerId(db, q, device);
  if (!idText) return [];

  const rows = await all<TripRow>(
    db,
    `SELECT * FROM ${q}.trips
     WHERE device_id = ? AND end_time >= ? AND start_time <= ?
     ORDER BY start_time DESC
     LIMIT 1000`,
    Number(idText),
    sqlUtc(fromMs),
    sqlUtc(toMs),
  );
  if (rows.length === 0) return [];

  const ids = rows.map((r) => Number(r.id)).filter(Number.isFinite);
  const idles = await all<IdleRow>(
    db,
    `SELECT trip_id, start_time, end_time, duration_seconds, latitude, longitude, ignition_source
     FROM ${q}.trip_idle_periods WHERE trip_id IN (${ids.map(() => '?').join(',')}) ORDER BY start_time`,
    ...ids,
  );
  const idleByTrip = new Map<number, TripIdlePeriod[]>();
  for (const i of idles) {
    const list = idleByTrip.get(Number(i.trip_id)) ?? [];
    list.push({
      start: iso(i.start_time),
      end: iso(i.end_time),
      durationSeconds: n(i.duration_seconds) ?? 0,
      lat: n(i.latitude),
      lng: n(i.longitude),
      source: i.ignition_source,
    });
    idleByTrip.set(Number(i.trip_id), list);
  }

  return rows.map((r) => {
    const startT = iso(r.start_time);
    let path: Array<[number, number]> = [];
    try {
      path = r.route_json ? (JSON.parse(r.route_json) as Array<[number, number]>) : [];
    } catch {
      path = [];
    }
    return {
      id: `${device.id}-${Date.parse(startT)}`,
      deviceId: device.id,
      start: { lat: n(r.start_latitude) ?? 0, lng: n(r.start_longitude) ?? 0, t: startT },
      end: { lat: n(r.end_latitude) ?? 0, lng: n(r.end_longitude) ?? 0, t: iso(r.end_time) },
      inProgress: r.status === 'in_progress',
      startTrigger: r.start_trigger,
      endReason: r.end_reason,
      durationSeconds: n(r.duration_seconds) ?? 0,
      drivingSeconds: n(r.driving_seconds) ?? 0,
      idleSeconds: n(r.idle_seconds) ?? 0,
      idleCount: n(r.idle_count) ?? 0,
      idlePeriods: idleByTrip.get(Number(r.id)) ?? [],
      distanceKm: n(r.distance_km) ?? 0,
      maxSpeedKph: n(r.max_speed_kph) ?? 0,
      averageSpeedKph: n(r.avg_speed_kph) ?? 0,
      reportCount: n(r.report_count) ?? 0,
      startReportId: r.start_report_id != null ? String(r.start_report_id) : undefined,
      endReportId: r.end_report_id != null ? String(r.end_report_id) : undefined,
      path,
    } satisfies DeviceTrip;
  });
}

/** Background sync for all tracker devices (Node server only). */
export function startTripSyncJob(db: D1Like, listDevices: () => Promise<DeviceRecord[]>): void {
  if (process.env.TRIP_SYNC_ENABLED === 'false') {
    console.log('[trips] background sync disabled (TRIP_SYNC_ENABLED=false)');
    return;
  }
  const intervalMs = Math.max(30, Number(process.env.TRIP_SYNC_INTERVAL_SECONDS || 60)) * 1000;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const devices = (await listDevices()).filter((d) => d.id.startsWith('tracker-') || d.imei);
      for (const device of devices) await syncDeviceTrips(db, device);
    } catch (err) {
      console.error('[trips] background sync error:', err instanceof Error ? err.message : err);
    } finally {
      busy = false;
    }
  };
  setTimeout(() => void tick(), 15_000); // let the server finish starting first
  setInterval(() => void tick(), intervalMs).unref?.();
  console.log(`[trips] background sync every ${intervalMs / 1000}s`);
}
