import type { DeviceConnection } from '@evosensefleet/shared';
import type { D1Like, DeviceJourneyEvent, DeviceRecord } from '../types';
import type { TripReport } from './tripService';

/**
 * Reads devices written by the telematics ingestion backend (EvoSense-OracleBackend).
 *
 * That backend stores devices in a normalized `devices` table (id, imei, device_uid,
 * customer_id, status, last_seen_at, ...) and positions in `telemetry_reports`.
 * This service finds that schema (same database or a sibling one on the same server),
 * maps rows to the DeviceRecord shape the web client expects, and never throws:
 * any problem results in an empty list so the API keeps working.
 */

export const PARENT_COMPANY_ID = 'company-parent';
export const TRACKER_DEVICE_ID_PREFIX = 'tracker-';

const SCHEMA_CACHE_MS = 5 * 60 * 1000;
const ONLINE_WINDOW_MS = Number(process.env.TRACKER_ONLINE_WINDOW_MINUTES || 15) * 60 * 1000;

const DEVICE_CACHE_MS = 10 * 1000;
let deviceCache: { key: string; value: DeviceRecord[]; at: number } | null = null;

type SchemaInfo = { schema: string | null; isCurrentDatabase: boolean };
let schemaCache: { value: SchemaInfo; at: number } | null = null;

export type TrackerDeviceRow = {
  id: number | string;
  device_uid: string | null;
  imei: string | null;
  serial_number: string | null;
  customer_id: string | null;
  device_model: string | null;
  manufacturer: string | null;
  firmware_version: string | null;
  iccid: string | null;
  imsi: string | null;
  phone_number: string | null;
  status: string | null;
  last_seen_at: string | Date | null;
  last_ip_address?: string | null;
  registered_at: string | Date | null;
};

/** One row per tracker, written by the ingestion backend (device-links.js). */
export type TrackerConnectionRow = {
  imei: string;
  ip_address: string | null;
  connected_at: string | Date | null;
  last_heard_at: string | Date | null;
  disconnected_at: string | Date | null;
};

type TelemetryRow = {
  device_id: number | string;
  report_timestamp: string | Date | null;
  received_at: string | Date | null;
  gps_valid: number | boolean | null;
  ignition_state: number | boolean | null;
  latitude: string | number | null;
  longitude: string | number | null;
  speed_kph: string | number | null;
  heading_deg: string | number | null;
  external_voltage_v: string | number | null;
  device_battery_level_percent: string | number | null;
  gsm_signal_strength: string | number | null;
  gnss_satellites_in_use: string | number | null;
};

const TELEMETRY_COLUMNS = `r.device_id, r.report_timestamp, r.received_at, r.gps_valid, r.ignition_state,
  r.latitude, r.longitude, r.speed_kph, r.heading_deg, r.external_voltage_v,
  r.device_battery_level_percent, r.gsm_signal_strength, r.gnss_satellites_in_use`;

// Schema names are always used inside backticks, so hyphens (e.g. `EvoSense-DB0`) are fine;
// only backticks or other unexpected characters could break out of the quoting.
function safeIdentifier(value: string): string | null {
  return /^[A-Za-z0-9_$-]{1,64}$/.test(value) ? value : null;
}

function toIso(value: string | Date | null | undefined): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(String(value).replace(' ', 'T') + (String(value).includes('Z') || String(value).includes('+') ? '' : 'Z'));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function toNumber(value: string | number | null | undefined): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function toBool(value: number | boolean | null | undefined): boolean {
  return value === true || value === 1 || (value as unknown) === '1';
}

function hasCoords(row: TelemetryRow | undefined): row is TelemetryRow {
  if (!row) return false;
  const lat = toNumber(row.latitude);
  const lng = toNumber(row.longitude);
  return lat !== undefined && lng !== undefined && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
}

async function safeAll<T>(db: D1Like, sql: string, ...args: unknown[]): Promise<T[]> {
  try {
    const rows = await db.prepare(sql).bind(...args).all<T>();
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.error('[tracker-devices] query failed:', err instanceof Error ? err.message : err);
    return [];
  }
}

/** Finds the database that holds the ingestion backend's `devices` table (the one with an `imei` column). */
export async function getTrackerSchema(db: D1Like): Promise<SchemaInfo> {
  if (schemaCache && Date.now() - schemaCache.at < SCHEMA_CACHE_MS) return schemaCache.value;

  const current = (await safeAll<{ db: string | null }>(db, 'SELECT DATABASE() AS db'))[0]?.db ?? null;
  const candidates = (
    await safeAll<{ s: string }>(
      db,
      "SELECT DISTINCT TABLE_SCHEMA AS s FROM information_schema.COLUMNS WHERE TABLE_NAME = 'devices' AND COLUMN_NAME = 'imei'",
    )
  ).map((row) => row.s);

  const preferred = [process.env.TRACKER_MYSQL_DATABASE, current, 'evosense'].filter(Boolean) as string[];
  const chosen = preferred.find((name) => candidates.includes(name)) ?? candidates[0] ?? null;
  const schema = chosen ? safeIdentifier(chosen) : null;

  const value: SchemaInfo = { schema, isCurrentDatabase: !!schema && schema === current };
  schemaCache = { value, at: Date.now() };
  if (schema) {
    console.log(`[tracker-devices] reading devices from \`${schema}\`.devices`);
  } else {
    console.warn('[tracker-devices] no ingestion `devices` table (with an imei column) is visible to this MySQL user; set TRACKER_MYSQL_DATABASE or grant SELECT on that database');
  }
  return value;
}

function mapStatus(row: TrackerDeviceRow, lastContact: string | undefined): DeviceRecord['status'] {
  const raw = (row.status || '').toUpperCase();
  if (raw === 'MAINTENANCE') return 'maintenance';
  if (!lastContact) return 'offline';
  return Date.now() - new Date(lastContact).getTime() <= ONLINE_WINDOW_MS ? 'online' : 'offline';
}

/** Ingestion status for a tracker it has just auto-onboarded and nobody has assigned yet. */
export const UNASSIGNED_TRACKER_STATUS = 'ON-STOCK';
/** Status a tracker gets once it is assigned to a customer company. */
export const ASSIGNED_TRACKER_STATUS = 'ACTIVE';

/** The ingestion `devices.customer_id` column is VARCHAR(20); longer company ids are stored cut to this. */
export const TRACKER_CUSTOMER_ID_MAX = 20;

/** What is written to `devices.customer_id` for a company id. */
export function toTrackerCustomerId(companyId: string): string {
  return companyId.slice(0, TRACKER_CUSTOMER_ID_MAX);
}

/** The company a stored `customer_id` names: an exact id, or the one company whose id it is the cut form of. */
export function resolveCompanyForCustomer(customer: string, companyIds: Iterable<string>): string | undefined {
  if (!customer) return undefined;
  const ids = Array.from(companyIds);
  if (ids.includes(customer)) return customer;
  if (customer.length < TRACKER_CUSTOMER_ID_MAX) return undefined;
  const matches = ids.filter((id) => id.length > TRACKER_CUSTOMER_ID_MAX && toTrackerCustomerId(id) === customer);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * A tracker is unassigned while it is still in stock with the parent company: status ON-STOCK and
 * owned by the parent company (customer_id empty, the parent company, or no company this app knows).
 * On an older ingestion ENUM the backend cannot write ON-STOCK and falls back to ACTIVE, so those
 * trackers show as the parent company's, not as unassigned.
 */
export function isUnassignedTracker(status: string | null | undefined, tenantId: string): boolean {
  return (status || '').trim().toUpperCase() === UNASSIGNED_TRACKER_STATUS && tenantId === PARENT_COMPANY_ID;
}

/** "::ffff:1.2.3.4" (an IPv4 client on a dual-stack socket) is shown as "1.2.3.4". */
function cleanIp(value: string | null | undefined): string | undefined {
  return value?.trim().replace(/^::ffff:(?=\d+\.)/i, '') || undefined;
}

/**
 * Connected: the link has not closed and was heard within the online window. The window catches links
 * that died without a close (no coverage, ingestion server killed).
 * `row` is null when the tracker has no recorded link, undefined when links are not recorded at all.
 */
export function mapConnection(row: TrackerConnectionRow | null | undefined, now = Date.now()): DeviceConnection {
  if (!row) return { connected: row === null ? false : null, connectedAt: null, endedAt: null };
  const heard = toIso(row.last_heard_at);
  const closed = toIso(row.disconnected_at);
  const connected = !closed && !!heard && now - Date.parse(heard) <= ONLINE_WINDOW_MS;
  return { connected, connectedAt: toIso(row.connected_at) ?? null, endedAt: connected ? null : closed ?? heard ?? null };
}

/** Exported for tests. */
export function mapDevice(
  row: TrackerDeviceRow,
  latest: TelemetryRow | undefined,
  latestGps: TelemetryRow | undefined,
  companyIds: Set<string>,
  link?: TrackerConnectionRow | null,
): DeviceRecord {
  const lastReport = toIso(latest?.report_timestamp);
  const lastCommunication = toIso(row.last_seen_at) ?? toIso(latest?.received_at) ?? lastReport;
  const gps = hasCoords(latestGps) ? latestGps : hasCoords(latest) ? latest : undefined;
  const speed = toNumber(latest?.speed_kph) ?? 0;
  const ignitionOn = latest ? toBool(latest.ignition_state) : false;
  const battery = toNumber(latest?.device_battery_level_percent);
  const customer = (row.customer_id || '').trim();
  const label = [row.manufacturer, row.device_model].filter(Boolean).join(' ').trim();
  const identifier = row.imei || row.device_uid || row.serial_number || String(row.id);
  // Devices belong to the parent company unless customer_id names a known company.
  const tenantId = resolveCompanyForCustomer(customer, companyIds) ?? PARENT_COMPANY_ID;

  return {
    id: `${TRACKER_DEVICE_ID_PREFIX}${row.id}`,
    name: label ? `${label} · ${identifier}` : identifier,
    imei: row.imei ?? undefined,
    imsi: row.imsi ?? undefined,
    msisdn: row.phone_number ?? undefined,
    iccid: row.iccid ?? undefined,
    serialNumber: row.serial_number ?? undefined,
    firmwareVersion: row.firmware_version ?? undefined,
    model: row.device_model ?? undefined,
    manufacturer: row.manufacturer ?? undefined,
    ipAddress: cleanIp(link?.ip_address) ?? cleanIp(row.last_ip_address),
    connection: mapConnection(link),
    tenantId,
    status: mapStatus(row, lastCommunication),
    trackerStatus: row.status ?? undefined,
    unassigned: isUnassignedTracker(row.status, tenantId),
    location: gps ? `${toNumber(gps.latitude)}, ${toNumber(gps.longitude)}` : '',
    lastSeen: lastCommunication ?? toIso(row.registered_at) ?? '',
    lastCommunication,
    lastGps: gps ? toIso(gps.report_timestamp) : undefined,
    lastReport,
    battery: battery ?? 0,
    batteryLevel: battery,
    externalVoltage: toNumber(latest?.external_voltage_v),
    signalStrength: toNumber(latest?.gsm_signal_strength),
    gpsSignalStrength: toNumber(latest?.gnss_satellites_in_use),
    temperature: 0,
    speed,
    speedUnit: 'km/h',
    ignitionStatus: ignitionOn ? 'on' : 'off',
    movementStatus: speed > 2 ? 'moving' : ignitionOn ? 'idling' : 'stationary',
    createdAt: toIso(row.registered_at) ?? new Date(0).toISOString(),
  };
}

/** All devices from the ingestion backend, mapped for the web client. Never throws. */
export async function getTrackerDevices(db: D1Like, companyIds: Set<string>): Promise<DeviceRecord[]> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return [];
  const q = `\`${schema}\``;

  // One page load asks for devices several times (overview, list, alerts, map); share one read.
  const cacheKey = `${schema}|${Array.from(companyIds).sort().join(',')}`;
  if (deviceCache && deviceCache.key === cacheKey && Date.now() - deviceCache.at < DEVICE_CACHE_MS) {
    return deviceCache.value;
  }
  const value = await readTrackerDevices(db, q, companyIds);
  deviceCache = { key: cacheKey, value, at: Date.now() };
  return value;
}

/** Drops the short-lived device list cache, so the next read sees a change made here. */
export function clearTrackerDeviceCache(): void {
  deviceCache = null;
}

/**
 * Assigns a tracker to a company: sets the ingestion `devices.customer_id` and status ACTIVE.
 * Returns 'not-tracker' when the device has no row in the ingestion table, 'unavailable' when that
 * table can't be reached, 'ok' when the row was updated.
 */
export async function assignTrackerToCompany(
  db: D1Like,
  device: DeviceRecord,
  companyId: string,
): Promise<'ok' | 'not-tracker' | 'unavailable'> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return 'unavailable';
  const q = `\`${schema}\``;
  const numericId = await resolveTrackerId(db, q, device);
  if (!numericId) return 'not-tracker';
  try {
    const result = (await db
      .prepare(`UPDATE ${q}.devices SET customer_id = ?, status = ? WHERE id = ?`)
      .bind(toTrackerCustomerId(companyId), ASSIGNED_TRACKER_STATUS, Number(numericId))
      .run()) as { affectedRows?: number } | null;
    clearTrackerDeviceCache();
    return result && typeof result.affectedRows === 'number' && result.affectedRows === 0 ? 'not-tracker' : 'ok';
  } catch (err) {
    console.error('[tracker-devices] assign failed:', err instanceof Error ? err.message : err);
    return 'unavailable';
  }
}

let connectionsTableCache: { q: string; present: boolean; at: number } | null = null;

/** Recorded links by IMEI; undefined when the ingestion backend has not created the table yet. */
async function readConnections(db: D1Like, q: string): Promise<Map<string, TrackerConnectionRow> | undefined> {
  if (!connectionsTableCache || connectionsTableCache.q !== q || Date.now() - connectionsTableCache.at >= SCHEMA_CACHE_MS) {
    const found = await safeAll<{ TABLE_NAME: string }>(
      db,
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'device_connections'`,
      q.slice(1, -1),
    );
    connectionsTableCache = { q, present: found.length > 0, at: Date.now() };
  }
  if (!connectionsTableCache.present) return undefined;
  const rows = await safeAll<TrackerConnectionRow>(
    db,
    `SELECT imei, ip_address, connected_at, last_heard_at, disconnected_at FROM ${q}.device_connections`,
  );
  // Nothing at all also means a failed read: unknown, rather than every tracker "not connected".
  return rows.length > 0 ? new Map(rows.map((r) => [r.imei, r])) : undefined;
}

let vinsTableCache: { q: string; present: boolean; at: number } | null = null;

/** VINs read by trackers over OBD or FMS, by IMEI. Empty until the ingestion backend has created the table. */
async function readVins(db: D1Like, q: string): Promise<Map<string, { vin: string; reportedAt?: string }>> {
  if (!vinsTableCache || vinsTableCache.q !== q || Date.now() - vinsTableCache.at >= SCHEMA_CACHE_MS) {
    const found = await safeAll<{ TABLE_NAME: string }>(
      db,
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'device_vins'`,
      q.slice(1, -1),
    );
    vinsTableCache = { q, present: found.length > 0, at: Date.now() };
  }
  if (!vinsTableCache.present) return new Map();
  const rows = await safeAll<{ imei: string; vin: string; reported_at: string | Date | null }>(db, `SELECT imei, vin, reported_at FROM ${q}.device_vins`);
  return new Map(rows.map((r) => [r.imei, { vin: r.vin, reportedAt: toIso(r.reported_at) }]));
}

async function readTrackerDevices(db: D1Like, q: string, companyIds: Set<string>): Promise<DeviceRecord[]> {

  const rows = await safeAll<TrackerDeviceRow>(
    db,
    `SELECT id, device_uid, imei, serial_number, customer_id, device_model, manufacturer, firmware_version,
            iccid, imsi, phone_number, status, last_seen_at, last_ip_address, registered_at
     FROM ${q}.devices
     WHERE status IS NULL OR status <> 'DECOMMISSIONED'`,
  );
  if (rows.length === 0) return [];

  const latestRows = await safeAll<TelemetryRow>(
    db,
    `SELECT ${TELEMETRY_COLUMNS}
     FROM ${q}.telemetry_reports r
     JOIN (SELECT device_id, MAX(report_timestamp) AS ts FROM ${q}.telemetry_reports GROUP BY device_id) m
       ON m.device_id = r.device_id AND m.ts = r.report_timestamp`,
  );
  const latestGpsRows = await safeAll<TelemetryRow>(
    db,
    `SELECT ${TELEMETRY_COLUMNS}
     FROM ${q}.telemetry_reports r
     JOIN (SELECT device_id, MAX(report_timestamp) AS ts FROM ${q}.telemetry_reports WHERE gps_valid = 1 GROUP BY device_id) m
       ON m.device_id = r.device_id AND m.ts = r.report_timestamp
     WHERE r.gps_valid = 1`,
  );

  const latestById = new Map(latestRows.map((r) => [String(r.device_id), r]));
  const latestGpsById = new Map(latestGpsRows.map((r) => [String(r.device_id), r]));

  const links = await readConnections(db, q);

  const vins = await readVins(db, q);

  return rows.map((row) => {
    const vin = row.imei ? vins.get(row.imei) : undefined;
    const device = mapDevice(
      row,
      latestById.get(String(row.id)),
      latestGpsById.get(String(row.id)),
      companyIds,
      links && ((row.imei && links.get(row.imei)) || null),
    );
    return vin ? { ...device, vin: vin.vin, vinReportedAt: vin.reportedAt } : device;
  });
}

/**
 * Overlays live tracker data onto devices created in the web client (matched by IMEI),
 * and appends tracker devices that the web client doesn't know about.
 */
export function mergeTrackerDevices(appDevices: DeviceRecord[], trackerDevices: DeviceRecord[]): DeviceRecord[] {
  if (trackerDevices.length === 0) return appDevices;
  const trackerByImei = new Map(trackerDevices.filter((d) => d.imei).map((d) => [d.imei as string, d]));
  const usedImeis = new Set<string>();

  const merged = appDevices.map((device) => {
    const live = device.imei ? trackerByImei.get(device.imei) : undefined;
    if (!live) return device;
    usedImeis.add(live.imei as string);
    const { id: _id, name: _name, tenantId: _tenant, createdAt: _created, settings: _settings, ...telemetry } = live;
    // The app device keeps its own company, so it is only unassigned if that is the parent company too.
    return { ...device, ...telemetry, unassigned: !!live.unassigned && device.tenantId === PARENT_COMPANY_ID };
  });

  for (const device of trackerDevices) {
    if (device.imei && usedImeis.has(device.imei)) continue;
    merged.push(device);
  }
  return merged;
}

/** Journey (GPS history) for a tracker device, newest first. */
export async function getTrackerDeviceEvents(
  db: D1Like,
  device: DeviceRecord,
  limit: number,
  range?: { fromMs: number; toMs: number },
): Promise<DeviceJourneyEvent[]> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return [];
  const q = `\`${schema}\``;

  const numericId = await resolveTrackerId(db, q, device);
  if (!numericId) return [];

  // A period may return more points (a day of 2-minute reports is ~720).
  const safeLimit = Math.max(1, Math.min(Math.floor(limit) || 100, range ? 5000 : 500));
  const rangeSql = range ? ' AND r.report_timestamp >= ? AND r.report_timestamp <= ?' : '';
  const rangeArgs = range ? [toSqlUtc(range.fromMs), toSqlUtc(range.toMs)] : [];
  const rows = await safeAll<TelemetryRow & { id: number | string }>(
    db,
    `SELECT r.id, ${TELEMETRY_COLUMNS}
     FROM ${q}.telemetry_reports r
     WHERE r.device_id = ? AND r.gps_valid = 1${rangeSql}
     ORDER BY r.report_timestamp DESC, r.id DESC
     LIMIT ${safeLimit}`,
    Number(numericId),
    ...rangeArgs,
  );

  return rows.filter(hasCoords).map((row) => ({
    id: `${device.id}-${row.id}`,
    deviceId: device.id,
    tenantId: device.tenantId,
    timestamp: toIso(row.report_timestamp) ?? '',
    speed: toNumber(row.speed_kph) ?? 0,
    temperature: 0,
    battery: toNumber(row.device_battery_level_percent) ?? 0,
    ignitionStatus: toBool(row.ignition_state) ? 'on' : 'off',
    latitude: toNumber(row.latitude) as number,
    longitude: toNumber(row.longitude) as number,
    heading: toNumber(row.heading_deg),
  }));
}

/** The ingestion backend's numeric device id for a web-client device (tracker-N id, or matched by IMEI). */
export async function resolveTrackerId(db: D1Like, q: string, device: DeviceRecord): Promise<string | null> {
  let numericId: string | null = null;
  if (device.id.startsWith(TRACKER_DEVICE_ID_PREFIX)) {
    numericId = device.id.slice(TRACKER_DEVICE_ID_PREFIX.length);
  } else if (device.imei) {
    numericId = (await safeAll<{ id: number }>(db, `SELECT id FROM ${q}.devices WHERE imei = ? LIMIT 1`, device.imei))[0]?.id?.toString() ?? null;
  }
  return numericId && /^\d+$/.test(numericId) ? numericId : null;
}

function toSqlUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

/** Protocol of the tracker's latest report (e.g. 'astra', 'gt06'); null when unknown. */
export async function getTrackerLatestProtocol(db: D1Like, device: DeviceRecord): Promise<string | null> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return null;
  const q = `\`${schema}\``;
  const numericId = await resolveTrackerId(db, q, device);
  if (!numericId) return null;
  const rows = await safeAll<{ protocol: string | null }>(
    db,
    `SELECT r.protocol FROM ${q}.telemetry_reports r WHERE r.device_id = ? ORDER BY r.report_timestamp DESC LIMIT 1`,
    Number(numericId),
  );
  return rows[0]?.protocol ?? null;
}

const MAX_TRIP_REPORTS = 50_000;

/** Reports for trip detection, oldest first, between two instants. */
export async function getTrackerTripReports(db: D1Like, device: DeviceRecord, fromMs: number, toMs: number): Promise<TripReport[]> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return [];
  const q = `\`${schema}\``;
  const numericId = await resolveTrackerId(db, q, device);
  if (!numericId) return [];

  const rows = await safeAll<
    TelemetryRow & { id: number | string; sequence_number: number | string | null; raw_reason_flags: number | string | null; journey_distance_km: number | string | null }
  >(
    db,
    `SELECT r.id, ${TELEMETRY_COLUMNS}, r.sequence_number, r.raw_reason_flags, r.journey_distance_km
     FROM ${q}.telemetry_reports r
     WHERE r.device_id = ? AND r.report_timestamp >= ? AND r.report_timestamp <= ?
     ORDER BY r.report_timestamp ASC, r.id ASC
     LIMIT ${MAX_TRIP_REPORTS}`,
    Number(numericId),
    toSqlUtc(fromMs),
    toSqlUtc(toMs),
  );

  return rows
    .map((row): TripReport | null => {
      const t = toIso(row.report_timestamp);
      if (!t) return null;
      const lat = toNumber(row.latitude);
      const lng = toNumber(row.longitude);
      return {
        id: String(row.id),
        t: new Date(t).getTime(),
        ignition: toBool(row.ignition_state),
        voltage: toNumber(row.external_voltage_v) ?? null,
        speed: toNumber(row.speed_kph) ?? null,
        lat: lat ?? null,
        lng: lng ?? null,
        seq: toNumber(row.sequence_number) ?? null,
        flags: toNumber(row.raw_reason_flags) ?? 0,
        journeyKm: toNumber(row.journey_distance_km) ?? null,
      };
    })
    .filter((r): r is TripReport => r !== null);
}

type ActivityRow = {
  id: number | string;
  report_timestamp: string | Date | null;
  latitude: string | number | null;
  longitude: string | number | null;
  speed_kph: string | number | null;
  ignition_state: number | boolean | null;
  external_voltage_v: string | number | null;
  raw_reason_flags: string | number | null;
  gps_valid: number | boolean | null;
  immobilised: number | boolean | null;
  network_roaming: number | boolean | null;
  gps_jammer_detected: number | boolean | null;
  luggage_compartment_unlocked: number | boolean | null;
  device_battery_level_percent: string | number | null;
};

export type ActivitySample = {
  id: string;
  t: string;
  lat: number | null;
  lng: number | null;
  speed: number | null;
  ignition: boolean;
  voltage: number | null;
  flags: number;
  gpsValid: boolean;
  immobilised: boolean;
  roaming: boolean;
  gpsJammed: boolean;
  bootUnlocked: boolean;
  battery: number | null;
};

/** Reports with their reason flags, newest first, between two instants. */
export async function getTrackerActivityRows(
  db: D1Like,
  device: DeviceRecord,
  fromMs: number,
  toMs: number,
  limit: number,
): Promise<ActivitySample[]> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return [];
  const q = `\`${schema}\``;
  const numericId = await resolveTrackerId(db, q, device);
  if (!numericId) return [];
  const safeLimit = Math.max(1, Math.min(Math.floor(limit) || 500, 5000));

  const rows = await safeAll<ActivityRow>(
    db,
    `SELECT r.id, r.report_timestamp, r.latitude, r.longitude, r.speed_kph, r.ignition_state, r.external_voltage_v, r.raw_reason_flags,
            r.gps_valid, r.immobilised, r.network_roaming, r.gps_jammer_detected, r.luggage_compartment_unlocked,
            r.device_battery_level_percent
     FROM ${q}.telemetry_reports r
     WHERE r.device_id = ? AND r.report_timestamp >= ? AND r.report_timestamp <= ?
     ORDER BY r.report_timestamp DESC
     LIMIT ${safeLimit}`,
    Number(numericId),
    toSqlUtc(fromMs),
    toSqlUtc(toMs),
  );

  return rows
    .map((row): ActivitySample | null => {
      const t = toIso(row.report_timestamp);
      if (!t) return null;
      const lat = toNumber(row.latitude);
      const lng = toNumber(row.longitude);
      const valid = lat !== undefined && lng !== undefined && !(lat === 0 && lng === 0);
      return {
        id: String(row.id),
        t,
        lat: valid ? lat! : null,
        lng: valid ? lng! : null,
        speed: toNumber(row.speed_kph) ?? null,
        ignition: toBool(row.ignition_state),
        voltage: toNumber(row.external_voltage_v) ?? null,
        flags: toNumber(row.raw_reason_flags) ?? 0,
        gpsValid: toBool(row.gps_valid),
        immobilised: toBool(row.immobilised),
        roaming: toBool(row.network_roaming),
        gpsJammed: toBool(row.gps_jammer_detected),
        bootUnlocked: toBool(row.luggage_compartment_unlocked),
        battery: toNumber(row.device_battery_level_percent) ?? null,
      };
    })
    .filter((r): r is ActivitySample => r !== null);
}

export type TrackerReportRow = {
  id: string;
  reportTime: string;
  receivedAt: string | null;
  /** Seconds from the device's report time to arrival at the server (null when unknown). */
  latencySeconds: number | null;
  lat: number | null;
  lng: number | null;
  gpsValid: boolean;
  speedKph: number | null;
  ignition: boolean;
  externalVoltage: number | null;
  battery: number | null;
  satellites: number | null;
  sequence: number | null;
  reasonFlags: number;
  protocol: string | null;
  /** Firmware the tracker ran when it sent this report; null for reports stored before that was recorded. */
  firmwareVersion: string | null;
  /** The tracker sent this from its memory (buffered while offline), so a long latency is expected. */
  stored: boolean;
};

/** How many reports the device sent in the period, and how many of them had a GPS fix. */
export async function getTrackerReportTotals(db: D1Like, device: DeviceRecord, fromMs: number, toMs: number): Promise<{ reports: number; gpsFix: number } | null> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return null;
  const q = `\`${schema}\``;
  const numericId = await resolveTrackerId(db, q, device);
  if (!numericId) return null;
  const rows = await safeAll<{ reports: number | string | null; gps_fix: number | string | null }>(
    db,
    `SELECT COUNT(*) AS reports, COALESCE(SUM(gps_valid), 0) AS gps_fix
     FROM ${q}.telemetry_reports
     WHERE device_id = ? AND report_timestamp >= ? AND report_timestamp <= ?`,
    Number(numericId),
    toSqlUtc(fromMs),
    toSqlUtc(toMs),
  );
  if (rows.length === 0) return null;
  return { reports: toNumber(rows[0].reports) ?? 0, gpsFix: toNumber(rows[0].gps_fix) ?? 0 };
}

let reportFirmwareCache: { schema: string; present: boolean; at: number } | null = null;

/** Whether telemetry_reports has the per-report firmware_version column (added by the ingestion migration); cached for 5 minutes. */
async function hasReportFirmwareColumn(db: D1Like, schema: string): Promise<boolean> {
  if (reportFirmwareCache && reportFirmwareCache.schema === schema && Date.now() - reportFirmwareCache.at < 5 * 60_000) return reportFirmwareCache.present;
  const rows = await safeAll<{ COLUMN_NAME: string }>(
    db,
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'telemetry_reports' AND COLUMN_NAME = 'firmware_version'`,
    schema,
  );
  reportFirmwareCache = { schema, present: rows.length > 0, at: Date.now() };
  return reportFirmwareCache.present;
}

/** Raw report log for the Activity tab, newest first. */
export async function getTrackerReportLog(db: D1Like, device: DeviceRecord, fromMs: number, toMs: number, limit: number, offset = 0): Promise<TrackerReportRow[]> {
  const { schema } = await getTrackerSchema(db);
  if (!schema) return [];
  const q = `\`${schema}\``;
  const numericId = await resolveTrackerId(db, q, device);
  if (!numericId) return [];
  const safeLimit = Math.max(1, Math.min(Math.floor(limit) || 500, 5000));
  const safeOffset = Math.max(0, Math.min(Math.floor(offset) || 0, 100_000));

  type Row = {
    id: number | string;
    report_timestamp: string | Date | null;
    received_at: string | Date | null;
    stored_at: string | Date | null;
    stored_report: number | boolean | null;
    latitude: string | number | null;
    longitude: string | number | null;
    gps_valid: number | boolean | null;
    speed_kph: string | number | null;
    ignition_state: number | boolean | null;
    external_voltage_v: string | number | null;
    device_battery_level_percent: string | number | null;
    gnss_satellites_in_use: string | number | null;
    sequence_number: string | number | null;
    raw_reason_flags: string | number | null;
    protocol: string | null;
    firmware_version: string | null;
  };
  const firmwareColumn = (await hasReportFirmwareColumn(db, schema)) ? 'r.firmware_version' : 'NULL AS firmware_version';
  const rows = await safeAll<Row>(
    db,
    `SELECT r.id, r.report_timestamp, r.received_at, p.created_at AS stored_at, r.stored_report,
            r.latitude, r.longitude, r.gps_valid, r.speed_kph, r.ignition_state,
            r.external_voltage_v, r.device_battery_level_percent, r.gnss_satellites_in_use, r.sequence_number,
            r.raw_reason_flags, r.protocol, ${firmwareColumn}
     FROM ${q}.telemetry_reports r
     LEFT JOIN ${q}.telemetry_raw_payloads p ON p.telemetry_report_id = r.id
     WHERE r.device_id = ? AND r.report_timestamp >= ? AND r.report_timestamp <= ?
     ORDER BY r.report_timestamp DESC, r.id DESC
     LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    Number(numericId),
    toSqlUtc(fromMs),
    toSqlUtc(toMs),
  );

  return rows
    .map((row): TrackerReportRow | null => {
      const reportTime = toIso(row.report_timestamp);
      if (!reportTime) return null;
      // Received time: received_at when it is a real arrival time; older rows have the report time
      // copied there, so fall back to when the raw packet was saved (set by MySQL on insert).
      const recorded = toIso(row.received_at) ?? null;
      const storedAt = toIso(row.stored_at) ?? null;
      const receivedAt = recorded && recorded !== reportTime ? recorded : storedAt ?? recorded;
      const lat = toNumber(row.latitude);
      const lng = toNumber(row.longitude);
      const hasFix = lat !== undefined && lng !== undefined && !(lat === 0 && lng === 0);
      return {
        id: String(row.id),
        reportTime,
        receivedAt,
        latencySeconds: receivedAt ? Math.round((Date.parse(receivedAt) - Date.parse(reportTime)) / 1000) : null,
        lat: hasFix ? (lat as number) : null,
        lng: hasFix ? (lng as number) : null,
        gpsValid: toBool(row.gps_valid),
        speedKph: toNumber(row.speed_kph) ?? null,
        ignition: toBool(row.ignition_state),
        externalVoltage: toNumber(row.external_voltage_v) ?? null,
        battery: toNumber(row.device_battery_level_percent) ?? null,
        satellites: toNumber(row.gnss_satellites_in_use) ?? null,
        sequence: toNumber(row.sequence_number) ?? null,
        reasonFlags: toNumber(row.raw_reason_flags) ?? 0,
        protocol: row.protocol ?? null,
        firmwareVersion: row.firmware_version ?? null,
        stored: toBool(row.stored_report),
      };
    })
    .filter((r): r is TrackerReportRow => r !== null);
}
