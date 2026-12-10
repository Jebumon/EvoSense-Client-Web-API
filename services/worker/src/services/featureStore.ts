import type { D1Like } from '../types';

/**
 * Tables for geofences, notifications, odometers and unit settings. They are created on first use in the
 * app's own database, next to the payload tables, with names that cannot clash with the ingestion backend's.
 * Everything here fails soft: if the tables can't be created (no `exec`, no CREATE permission), callers get
 * `false` and carry on without these features rather than breaking the rest of the API.
 */

const TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS fleet_device_settings (
    device_id VARCHAR(128) NOT NULL PRIMARY KEY,
    unit_system VARCHAR(10) NOT NULL,
    updated_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_geofences (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    tenant_id VARCHAR(128) NOT NULL,
    scope VARCHAR(8) NOT NULL,
    owner_user_id VARCHAR(128) NOT NULL,
    payload LONGTEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    INDEX idx_fleet_geofences_tenant (tenant_id),
    INDEX idx_fleet_geofences_owner (owner_user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_geofence_state (
    geofence_id VARCHAR(64) NOT NULL,
    device_id VARCHAR(128) NOT NULL,
    inside TINYINT(1) NOT NULL,
    changed_at VARCHAR(40) NOT NULL,
    PRIMARY KEY (geofence_id, device_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_notifications (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id VARCHAR(128) NOT NULL,
    dedupe_key VARCHAR(190) NOT NULL,
    type VARCHAR(32) NOT NULL,
    payload LONGTEXT NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    read_at VARCHAR(40) NULL,
    UNIQUE KEY uk_fleet_notifications_dedupe (user_id, dedupe_key),
    INDEX idx_fleet_notifications_user (user_id, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_notification_settings (
    user_id VARCHAR(128) NOT NULL,
    asset_id VARCHAR(128) NOT NULL,
    events_json TEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    PRIMARY KEY (user_id, asset_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_asset_odometers (
    asset_id VARCHAR(128) NOT NULL PRIMARY KEY,
    odometer_m DOUBLE NOT NULL DEFAULT 0,
    set_at VARCHAR(40) NULL,
    updated_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_processing_state (
    device_id VARCHAR(128) NOT NULL PRIMARY KEY,
    last_report_id BIGINT UNSIGNED NOT NULL,
    last_t BIGINT NULL,
    last_gps_t BIGINT NULL,
    last_lat DOUBLE NULL,
    last_lng DOUBLE NULL,
    last_ignition TINYINT(1) NULL,
    last_overspeed TINYINT(1) NOT NULL DEFAULT 0,
    updated_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

const ready = new WeakMap<object, Promise<boolean>>();

/** Creates the tables once per database connection object. Resolves false when they can't be used. */
export function ensureFeatureTables(db: D1Like): Promise<boolean> {
  let promise = ready.get(db);
  if (!promise) {
    promise = (async () => {
      if (!db.exec) return false;
      try {
        for (const sql of TABLE_SQL) await db.exec(sql);
        return true;
      } catch (err) {
        console.error('[features] could not create geofence/notification tables:', err instanceof Error ? err.message : err);
        ready.delete(db); // try again on a later call
        return false;
      }
    })();
    ready.set(db, promise);
  }
  return promise;
}

export async function featureAll<T>(db: D1Like, sql: string, ...args: unknown[]): Promise<T[]> {
  try {
    const rows = await db.prepare(sql).bind(...args).all<T>();
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.error('[features] query failed:', err instanceof Error ? err.message : err);
    return [];
  }
}

export async function featureFirst<T>(db: D1Like, sql: string, ...args: unknown[]): Promise<T | null> {
  return (await featureAll<T>(db, sql, ...args))[0] ?? null;
}

export async function featureRun(db: D1Like, sql: string, ...args: unknown[]): Promise<{ insertId?: number; affectedRows?: number }> {
  try {
    return ((await db.prepare(sql).bind(...args).run()) ?? {}) as { insertId?: number; affectedRows?: number };
  } catch (err) {
    console.error('[features] write failed:', err instanceof Error ? err.message : err);
    return {};
  }
}

export function parseJson<T>(text: unknown, fallback: T): T {
  try {
    return JSON.parse(String(text)) as T;
  } catch {
    return fallback;
  }
}
