import type { D1Like } from '../types';

/**
 * Tables for geofences, notifications, odometers and unit settings. They are created on first use in the
 * app's own database, next to the payload tables, with names that cannot clash with the ingestion backend's.
 * Everything here fails soft: if the tables can't be created (no `exec`, no CREATE permission), callers get
 * `false` and carry on without these features rather than breaking the rest of the API.
 */

const TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS fleet_device_plans (
    device_id VARCHAR(128) NOT NULL PRIMARY KEY,
    tenant_id VARCHAR(128) NOT NULL,
    expires_at VARCHAR(10) NOT NULL,
    payload LONGTEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    INDEX idx_fleet_device_plans_expiry (expires_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_plan_catalog (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    payload LONGTEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_plan_orders (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    device_id VARCHAR(128) NOT NULL,
    tenant_id VARCHAR(128) NOT NULL,
    status VARCHAR(12) NOT NULL,
    payload LONGTEXT NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_fleet_plan_orders_device (device_id),
    INDEX idx_fleet_plan_orders_status (status, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_maintenance (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    asset_id VARCHAR(128) NOT NULL,
    tenant_id VARCHAR(128) NOT NULL,
    payload LONGTEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    INDEX idx_fleet_maintenance_asset (asset_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Devices created in the web app. Its own table (not `devices`, which is the ingestion backend's table when
  // both live in one database), with a unique IMEI so the same tracker can't be registered twice.
  `CREATE TABLE IF NOT EXISTS fleet_app_devices (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    imei VARCHAR(20) NOT NULL,
    tenant_id VARCHAR(128) NOT NULL,
    payload LONGTEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    UNIQUE KEY uk_fleet_app_devices_imei (imei),
    INDEX idx_fleet_app_devices_tenant (tenant_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_device_settings (
    device_id VARCHAR(128) NOT NULL PRIMARY KEY,
    unit_system VARCHAR(10) NOT NULL,
    trip_mode VARCHAR(10) NULL,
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
    last_voltage DOUBLE NULL,
    last_battery DOUBLE NULL,
    last_jam TINYINT(1) NOT NULL DEFAULT 0,
    alert_times TEXT NULL,
    updated_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Expo push tokens of the phones a user has signed in on. One row per phone; removed when Expo says it is gone.
  `CREATE TABLE IF NOT EXISTS fleet_push_tokens (
    token VARCHAR(190) NOT NULL PRIMARY KEY,
    user_id VARCHAR(128) NOT NULL,
    platform VARCHAR(16) NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    INDEX idx_fleet_push_tokens_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Who did what in the app (the Events page).
  `CREATE TABLE IF NOT EXISTS fleet_app_events (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    tenant_id VARCHAR(128) NOT NULL,
    payload LONGTEXT NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_fleet_app_events_tenant (tenant_id, created_at),
    INDEX idx_fleet_app_events_time (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Sign-ins and failed attempts (the System page). session_id is a fingerprint of the token, not the token.
  `CREATE TABLE IF NOT EXISTS fleet_sign_ins (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(190) NOT NULL,
    user_id VARCHAR(128) NULL,
    tenant_id VARCHAR(128) NULL,
    ok TINYINT(1) NOT NULL,
    reason VARCHAR(60) NULL,
    ip_address VARCHAR(45) NULL,
    user_agent VARCHAR(255) NULL,
    session_id VARCHAR(64) NULL,
    created_at VARCHAR(40) NOT NULL,
    ended_at VARCHAR(40) NULL,
    end_reason VARCHAR(20) NULL,
    INDEX idx_fleet_sign_ins_session (session_id),
    INDEX idx_fleet_sign_ins_time (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS fleet_device_models (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    tenant_id VARCHAR(128) NOT NULL,
    payload LONGTEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // B2C service desk: consumers, the plans sold to them and their tickets, told apart by `kind`.
  `CREATE TABLE IF NOT EXISTS fleet_service_desk (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    kind VARCHAR(12) NOT NULL,
    tenant_id VARCHAR(128) NOT NULL,
    consumer_id VARCHAR(64) NULL,
    resolved TINYINT NOT NULL DEFAULT 0,
    payload LONGTEXT NOT NULL,
    updated_at VARCHAR(40) NOT NULL,
    INDEX idx_fleet_service_desk_list (kind, tenant_id, resolved, updated_at),
    INDEX idx_fleet_service_desk_consumer (consumer_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Pictures, as base64. Only imageStore.ts reads and writes this, so they can move to file storage later.
  `CREATE TABLE IF NOT EXISTS fleet_images (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    mime VARCHAR(32) NOT NULL,
    data MEDIUMTEXT NOT NULL,
    created_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Server-wide switches and one-time markers.
  `CREATE TABLE IF NOT EXISTS fleet_settings (
    name VARCHAR(64) NOT NULL PRIMARY KEY,
    value VARCHAR(255) NOT NULL,
    updated_at VARCHAR(40) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // Alerts raised from tracker reports (shown on the Alerts page).
  `CREATE TABLE IF NOT EXISTS fleet_alerts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    dedupe_key VARCHAR(190) NOT NULL,
    device_id VARCHAR(128) NOT NULL,
    payload LONGTEXT NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    UNIQUE KEY uk_fleet_alerts_dedupe (dedupe_key),
    INDEX idx_fleet_alerts_device (device_id, id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

/** Columns added after a table first shipped; tried once and ignored when already there. */
const COLUMN_UPGRADES = [
  'ALTER TABLE fleet_processing_state ADD COLUMN last_voltage DOUBLE NULL',
  'ALTER TABLE fleet_processing_state ADD COLUMN last_battery DOUBLE NULL',
  'ALTER TABLE fleet_processing_state ADD COLUMN last_jam TINYINT(1) NOT NULL DEFAULT 0',
  'ALTER TABLE fleet_processing_state ADD COLUMN alert_times TEXT NULL',
  // How trips are found for the device: 'system' (from movement, the default) or 'device' (journey start/stop).
  'ALTER TABLE fleet_device_settings ADD COLUMN trip_mode VARCHAR(10) NULL',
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
        for (const sql of COLUMN_UPGRADES) {
          try {
            await db.exec(sql);
          } catch {
            // the column is already there
          }
        }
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
