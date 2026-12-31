import type { Context } from 'hono';
import type { DeviceRecord } from '../types';
import type { Asset, AlertType, AuthUser, UserPermission } from '@evosensefleet/shared';
import { isAlertType } from '../services/processing';
import { jsonResponse } from '../utils/response';
import { getUser } from '../services/sessionService';
import { hasPermission } from '../services/permissionService';
import { isRelationalPersistenceEnabled } from '../services/stateService';
import {
  canAccessCompany,
  isParentUser,
  filterAlertsFor,
  filterAssetsFor,
  filterDevicesFor,
  filterDriversFor,
  filterEventsFor,
  filterAlertsForList,
  filterAssetsForList,
  filterCompaniesForList,
  filterDevicesForList,
  filterDriversForList,
} from '../services/companyService';
import { getCompaniesFromDb, getDevicesFromDb, getDriversFromDb, getAssetsFromDb, getAlertsFromDb } from '../services/dbReadService';
import { getCompanyById } from '../repositories/companyRepository';
import { saveAsset, getAssetById, deleteAsset } from '../repositories/deviceRepository';
import { attachAssetsToDevices, checkAssetDeviceLink, enrichAssetsWithDevices } from '../services/assetDeviceService';
import { listAuditEvents, recordAuditEvent } from '../services/auditService';
import { savePayloadRow } from '../services/payloadRows';
import type { D1Like } from '../types';
import { newestFirst, readPage, slicePage } from '../utils/paging';
import { decorateAssets } from '../services/assetDecorator';
import { setDeviceUnitSystem } from '../services/deviceSettingsService';
import { setOdometer } from '../services/odometerService';
import { getAssetNotificationToggles, normalizeToggles, saveAssetNotificationToggles } from '../services/notificationService';
import { distanceToMeters, isUnitSystem, isVehicleType, type UnitSystem } from '../utils/units';
import { normalizeRegistration, normalizeVin } from '../utils/validators';

type ScopedRequest = { user: AuthUser; companyId?: string } | { error: Response };

function requestScope(c: Context, permission?: UserPermission): ScopedRequest {
  const user = getUser(c);
  if (!user) return { error: jsonResponse({ error: 'Unauthorized' }, 401) };
  if (permission && !hasPermission(user, permission)) {
    return { error: jsonResponse({ error: `Forbidden: missing ${permission} permission` }, 403) };
  }
  const companyId = c.req.query('companyId');
  if (companyId && !canAccessCompany(user, companyId)) {
    return { error: jsonResponse({ error: 'Forbidden for selected company' }, 403) };
  }
  return { user, companyId };
}

export const getOverviewController = async (c: Context) => {
  const scope = requestScope(c);
  if ('error' in scope) return scope.error;

  let devices = filterDevicesFor(scope.user, scope.companyId);
  let alerts = filterAlertsFor(scope.user, scope.companyId);

  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const companies = await getCompaniesFromDb(c.env.DB);
    const devicesDb = await getDevicesFromDb(c.env.DB);
    const alertsDb = await getAlertsFromDb(c.env.DB);

    devices = filterDevicesForList(scope.user, scope.companyId ?? undefined, companies, devicesDb);
    alerts = filterAlertsForList(scope.user, scope.companyId ?? undefined, companies, devicesDb, alertsDb);
  }

  return jsonResponse({
    totalVehicles: devices.length,
    onlineVehicles: devices.filter((device) => device.status === 'online').length,
    activeAlerts: alerts.length,
    averageFuelEfficiency: 18.4,
    lastUpdated: new Date().toISOString(),
  });
};

export const getDriversController = async (c: Context) => {
  const scope = requestScope(c, 'drivers.view');
  if ('error' in scope) return scope.error;

  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const companies = await getCompaniesFromDb(c.env.DB);
    const drivers = await getDriversFromDb(c.env.DB);
    return jsonResponse(filterDriversForList(scope.user, scope.companyId ?? undefined, companies, drivers));
  }

  return jsonResponse(filterDriversFor(scope.user, scope.companyId));
};

export const getAssetsController = async (c: Context) => {
  const scope = requestScope(c, 'assets.view');
  if ('error' in scope) return scope.error;

  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const companies = await getCompaniesFromDb(c.env.DB);
    const assets = await getAssetsFromDb(c.env.DB);
    const visible = filterAssetsForList(scope.user, scope.companyId ?? undefined, companies, assets);
    // Each asset carries its linked device's data (the same record the Devices page shows).
    const devices = visible.some((a) => a.deviceId) ? await getDevicesFromDb(c.env.DB) : [];
    return jsonResponse(await decorateAssets(c.env.DB, enrichAssetsWithDevices(visible, devices), devices));
  }

  return jsonResponse(filterAssetsFor(scope.user, scope.companyId));
};

/**
 * PUT /api/assets/:id/device { deviceId: string | null } — links a device (of the asset's company; any company for parent users) to
 * the asset, or removes the link (null). Needs assets.update. A device serves one asset at a time.
 */
export const setAssetDeviceController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'assets.update')) return jsonResponse({ error: 'Forbidden: missing assets.update permission' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Linking devices needs the database' }, 503);

  const id = c.req.param('id');
  const body = await c.req.json<{ deviceId?: unknown }>().catch(() => null);
  if (!body || !('deviceId' in body) || (body.deviceId !== null && typeof body.deviceId !== 'string')) {
    return jsonResponse({ error: 'deviceId must be a device id, or null to remove the link' }, 400);
  }
  const deviceId = body.deviceId === null ? null : body.deviceId.trim();
  if (deviceId === '') return jsonResponse({ error: 'deviceId must be a device id, or null to remove the link' }, 400);

  const companies = await getCompaniesFromDb(db);
  const allAssets = await getAssetsFromDb(db);
  const asset = filterAssetsForList(user, undefined, companies, allAssets).find((a) => a.id === id);
  if (!asset) return jsonResponse({ error: 'Asset not found' }, 404);

  let device: DeviceRecord | null = null;
  if (deviceId) {
    const devices = filterDevicesForList(user, undefined, companies, await getDevicesFromDb(db));
    device = devices.find((d) => d.id === deviceId) ?? null;
    if (!device) return jsonResponse({ error: 'Device not found' }, 404);
    const check = checkAssetDeviceLink(asset, device, allAssets, isParentUser(user));
    if (!check.ok) return jsonResponse({ error: check.error }, check.status);
  }

  const { device: _linked, ...stored } = asset;
  const updated: Asset = { ...stored, deviceId: deviceId ?? '' };
  // Only this asset's row is written (not the whole app state, which would also rewrite `devices`).
  await db
    .prepare('INSERT INTO assets (id, payload, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload), updated_at = VALUES(updated_at)')
    .bind(updated.id, JSON.stringify(updated), new Date().toISOString())
    .run();
  if (getAssetById(updated.id)) saveAsset(updated);
  await recordAuditEvent(c, user, 'update', 'asset', updated.id, updated.tenantId, device ? `${user.name} linked device ${device.name} to asset ${updated.name}` : `${user.name} removed the device from asset ${updated.name}`);

  return jsonResponse((await decorateAssets(db, enrichAssetsWithDevices([updated], device ? [device] : []), device ? [device] : []))[0]);
};

/** Puts a number plate and VIN from a request on the asset. Returns what is wrong, or null. */
function applyVehicleIdentity(asset: Asset, body: Record<string, unknown>): string | null {
  for (const [key, normalize, problem] of [
    ['registrationNumber', normalizeRegistration, 'The registration number may have up to 20 letters, digits, spaces and dashes'],
    ['vin', normalizeVin, 'The VIN must have 17 letters and digits, without I, O and Q (5 to 16 for older vehicles)'],
  ] as const) {
    if (!(key in body)) continue;
    const value = normalize(body[key]);
    if (value === null) return problem;
    if (value && !isVehicleType(asset.type)) return 'Only vehicles have a registration number and a VIN';
    if (value) asset[key] = value;
    else delete asset[key];
  }
  return null;
}

export const createAssetController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'assets.create')) {
    return jsonResponse({ error: 'Forbidden: missing assets.create permission' }, 403);
  }

  try {
    const body = await c.req.json<{
      name?: string;
      type?: string;
      status?: string;
      deviceId?: string;
      location?: string;
      value?: number;
      tenantId?: string;
      registrationNumber?: string;
      vin?: string;
    }>();

    if (!body.name?.trim()) return jsonResponse({ error: 'Name is required' }, 400);
    if (!body.type?.trim()) return jsonResponse({ error: 'Type is required' }, 400);

    const targetTenantId = body.tenantId ?? user.tenantId;
    const company = getCompanyById(targetTenantId);
    if (!company) return jsonResponse({ error: 'Target company not found' }, 404);
    if (!canAccessCompany(user, targetTenantId)) return jsonResponse({ error: 'Forbidden for target company' }, 403);

    const status = ['active', 'inactive', 'maintenance'] as const;
    const assetStatus = body.status && status.includes(body.status.trim() as any) ? body.status.trim() as typeof status[number] : 'active';

    const asset: Asset = {
      id: `asset-${Date.now()}`,
      name: body.name.trim(),
      type: body.type.trim(),
      status: assetStatus,
      deviceId: body.deviceId ?? '',
      location: body.location ?? '',
      value: Number(body.value ?? 0),
      createdAt: new Date().toISOString(),
      tenantId: targetTenantId,
    };
    const problem = applyVehicleIdentity(asset, body);
    if (problem) return jsonResponse({ error: problem }, 400);

    const db = c.env?.DB as D1Like | undefined;
    if (db && !(await savePayloadRow(db, 'assets', asset.id, asset))) return jsonResponse({ error: 'The database did not save this asset. Try again.' }, 503);
    saveAsset(asset);
    await recordAuditEvent(c, user, 'create', 'asset', asset.id, asset.tenantId, `${user.name} created asset ${asset.name}`);

    return jsonResponse(asset, 201);
  } catch {
    return jsonResponse({ error: 'Invalid request body' }, 400);
  }
};

/** DELETE /api/assets/:id — removes the asset (its device, if any, is simply no longer linked). */
export const deleteAssetController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'assets.delete')) return jsonResponse({ error: 'Forbidden: missing assets.delete permission' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Deleting assets needs the database' }, 503);

  const id = c.req.param('id');
  const companies = await getCompaniesFromDb(db);
  const asset = filterAssetsForList(user, undefined, companies, await getAssetsFromDb(db)).find((a) => a.id === id);
  if (!asset) return jsonResponse({ error: 'Asset not found' }, 404);

  await db.prepare('DELETE FROM assets WHERE id = ?').bind(asset.id).run();
  // The database adapter reports a failed statement as success, so check the row is really gone;
  // otherwise the asset would come back at the next refresh.
  const stillThere = await db.prepare('SELECT id FROM assets WHERE id = ?').bind(asset.id).first<{ id: string }>();
  if (stillThere) {
    console.error(`[assets] DELETE FROM assets did not remove ${asset.id}; does the database user have DELETE permission?`);
    return jsonResponse({ error: 'The database did not delete this asset. Check that its user may delete rows, then try again.' }, 500);
  }
  deleteAsset(asset.id);
  await recordAuditEvent(c, user, 'delete', 'asset', asset.id, asset.tenantId, `${user.name} deleted asset ${asset.name}`);
  return jsonResponse({ ok: true });
};

export const getAlertsController = async (c: Context) => {
  const scope = requestScope(c, 'alerts.view');
  if ('error' in scope) return scope.error;

  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const companies = await getCompaniesFromDb(c.env.DB);
    const devices = await getDevicesFromDb(c.env.DB);
    const alerts = await getAlertsFromDb(c.env.DB);
    return jsonResponse(pageNewestFirst(c, filterAlertsForList(scope.user, scope.companyId ?? undefined, companies, devices, alerts)));
  }

  return jsonResponse(pageNewestFirst(c, filterAlertsFor(scope.user, scope.companyId)));
};

export const getEventsController = async (c: Context) => {
  const scope = requestScope(c, 'events.view');
  if ('error' in scope) return scope.error;

  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const companies = await getCompaniesFromDb(c.env.DB);
    return jsonResponse(await listAuditEvents(c.env.DB, scope.user, scope.companyId, companies, readPage(c)));
  }

  return jsonResponse(pageNewestFirst(c, filterEventsFor(scope.user, scope.companyId)));
};

/** With ?limit=&offset=, the newest-first page the app asked for; without them, the whole list as before. */
function pageNewestFirst<T extends { createdAt: string }>(c: Context, list: T[]): T[] {
  const page = readPage(c);
  return page ? slicePage(newestFirst(list, (item) => item.createdAt), page) : list;
}

const ASSET_STATUSES = ['active', 'inactive', 'maintenance'] as const;

/**
 * PUT /api/assets/:id { name?, type?, status?, location?, value?, registrationNumber?, vin?, driverId? } — edits the asset's settings and
 * driver (driverId null removes the driver). Needs assets.update. The device link has its own endpoint.
 */
export const updateAssetController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'assets.update')) return jsonResponse({ error: 'Forbidden: missing assets.update permission' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Updating assets needs the database' }, 503);

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object') return jsonResponse({ error: 'Invalid request body' }, 400);

  const companies = await getCompaniesFromDb(db);
  const asset = filterAssetsForList(user, undefined, companies, await getAssetsFromDb(db)).find((a) => a.id === c.req.param('id'));
  if (!asset) return jsonResponse({ error: 'Asset not found' }, 404);

  const { device: _linked, ...stored } = asset;
  const updated: Asset = { ...stored };

  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return jsonResponse({ error: 'Name is required' }, 400);
    updated.name = name;
  }
  if ('type' in body) {
    const type = typeof body.type === 'string' ? body.type.trim() : '';
    if (!type) return jsonResponse({ error: 'Type is required' }, 400);
    updated.type = type;
  }
  const identityProblem = applyVehicleIdentity(updated, body);
  if (identityProblem) return jsonResponse({ error: identityProblem }, 400);
  if ('status' in body) {
    if (!ASSET_STATUSES.includes(body.status as (typeof ASSET_STATUSES)[number])) return jsonResponse({ error: 'Status must be active, inactive or maintenance' }, 400);
    updated.status = body.status as Asset['status'];
  }
  if ('location' in body) {
    if (typeof body.location !== 'string') return jsonResponse({ error: 'Location must be text' }, 400);
    updated.location = body.location.trim();
  }
  if ('value' in body) {
    const value = body.value === null || body.value === '' ? 0 : Number(body.value);
    if (!Number.isFinite(value) || value < 0) return jsonResponse({ error: 'Value must be a number' }, 400);
    updated.value = value;
  }
  let newUnit: UnitSystem | undefined;
  if ('unitSystem' in body) {
    if (!isUnitSystem(body.unitSystem)) return jsonResponse({ error: 'unitSystem must be metric or imperial' }, 400);
    newUnit = body.unitSystem;
  }
  if ('speedLimitMps' in body) {
    if (body.speedLimitMps === null || body.speedLimitMps === '') {
      delete updated.speedLimitMps;
    } else {
      const limit = Number(body.speedLimitMps);
      if (!Number.isFinite(limit) || limit <= 0 || limit > 100) return jsonResponse({ error: 'The speed limit must be above 0 and at most 360 km/h' }, 400);
      updated.speedLimitMps = limit;
    }
  }
  if ('alertRules' in body) {
    const rules = body.alertRules as { enabled?: Record<string, unknown>; lowBatteryPercent?: unknown } | null;
    if (!rules || typeof rules !== 'object') return jsonResponse({ error: 'alertRules must be { enabled: { low_battery: true, … }, lowBatteryPercent? }' }, 400);
    const enabled: Partial<Record<AlertType, boolean>> = { ...(updated.alertRules?.enabled ?? {}) };
    for (const [type, on] of Object.entries(rules.enabled ?? {})) {
      if (!isAlertType(type) || typeof on !== 'boolean') return jsonResponse({ error: `Unknown alert or value: ${type}` }, 400);
      enabled[type] = on;
    }
    let lowBatteryPercent = updated.alertRules?.lowBatteryPercent;
    if ('lowBatteryPercent' in rules) {
      const percent = Number(rules.lowBatteryPercent);
      if (!Number.isFinite(percent) || percent < 1 || percent > 99) return jsonResponse({ error: 'The low battery level must be between 1 and 99 percent' }, 400);
      lowBatteryPercent = Math.round(percent);
    }
    updated.alertRules = { enabled, ...(lowBatteryPercent !== undefined ? { lowBatteryPercent } : {}) };
  }
  let driverName: string | undefined;
  if ('driverId' in body) {
    if (body.driverId === null || body.driverId === '') {
      updated.driverId = '';
    } else if (typeof body.driverId === 'string') {
      const driver = (await getDriversFromDb(db)).find((d) => d.id === body.driverId);
      if (!driver) return jsonResponse({ error: 'Driver not found' }, 404);
      if (driver.tenantId !== asset.tenantId) return jsonResponse({ error: "A driver must belong to the asset's company" }, 400);
      updated.driverId = driver.id;
      driverName = driver.name;
    } else {
      return jsonResponse({ error: 'driverId must be a driver id, or null to remove the driver' }, 400);
    }
  }

  // One unit choice: the linked device's when there is one (so the device page shows the same), else the asset's own.
  if (newUnit) {
    if (updated.deviceId) {
      if (!(await setDeviceUnitSystem(db, updated.deviceId, newUnit))) return jsonResponse({ error: 'Could not save the unit setting; is the database reachable?' }, 503);
    } else {
      updated.unitSystem = newUnit;
    }
  }

  // Only this asset's row is written, not the whole app state.
  await db
    .prepare('INSERT INTO assets (id, payload, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE payload = VALUES(payload), updated_at = VALUES(updated_at)')
    .bind(updated.id, JSON.stringify(updated), new Date().toISOString())
    .run();
  if (getAssetById(updated.id)) saveAsset(updated);
  await recordAuditEvent(
    c,
    user,
    'update',
    'asset',
    updated.id,
    updated.tenantId,
    'driverId' in body ? (driverName ? `${user.name} assigned driver ${driverName} to asset ${updated.name}` : `${user.name} removed the driver from asset ${updated.name}`) : `${user.name} updated asset ${updated.name}`,
  );

  const device = updated.deviceId ? (await getDevicesFromDb(db)).find((d) => d.id === updated.deviceId) : undefined;
  return jsonResponse((await decorateAssets(db, enrichAssetsWithDevices([updated], device ? [device] : []), device ? [device] : []))[0]);
};

/** The asset this user may see (and, with `edit`, change), or an error response. */
export async function visibleAsset(c: Context, edit: boolean): Promise<{ user: AuthUser; db: D1Like; asset: Asset } | Response> {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const permission: UserPermission = edit ? 'assets.update' : 'assets.view';
  if (!hasPermission(user, permission)) return jsonResponse({ error: `Forbidden: missing ${permission} permission` }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'This needs the database' }, 503);
  const companies = await getCompaniesFromDb(db);
  const asset = filterAssetsForList(user, undefined, companies, await getAssetsFromDb(db)).find((a) => a.id === c.req.param('id'));
  if (!asset) return jsonResponse({ error: 'Asset not found' }, 404);
  return { user, db, asset };
}

/**
 * PUT /api/assets/:id/odometer { value, unitSystem? } — a user sets a vehicle's odometer. `value` is in the unit
 * system's distance unit (km or miles; the asset's own choice when unitSystem is left out) and is stored in metres.
 */
export const setAssetOdometerController = async (c: Context) => {
  const scope = await visibleAsset(c, true);
  if (scope instanceof Response) return scope;
  const { db, asset } = scope;
  if (!isVehicleType(asset.type)) return jsonResponse({ error: 'Only vehicle assets have an odometer; set the asset type to vehicle, car, truck, van …' }, 400);

  const body = await c.req.json<{ value?: unknown; unitSystem?: unknown }>().catch(() => null);
  const value = typeof body?.value === 'number' || typeof body?.value === 'string' ? Number(body.value) : NaN;
  if (!Number.isFinite(value) || value < 0 || value > 10_000_000) return jsonResponse({ error: 'The odometer must be a number from 0 to 10,000,000' }, 400);
  if (body?.unitSystem !== undefined && !isUnitSystem(body.unitSystem)) return jsonResponse({ error: 'unitSystem must be metric or imperial' }, 400);

  const devices = asset.deviceId ? await getDevicesFromDb(db) : [];
  const [current] = await decorateAssets(db, enrichAssetsWithDevices([asset], devices), devices);
  const unit: UnitSystem = (body?.unitSystem as UnitSystem | undefined) ?? current.unitSystem ?? 'metric';
  if (!(await setOdometer(db, asset.id, distanceToMeters(value, unit)))) return jsonResponse({ error: 'Could not save the odometer; is the database reachable?' }, 503);

  await recordAuditEvent(c, scope.user, 'update', 'asset', asset.id, asset.tenantId, `${scope.user.name} set the odometer of ${asset.name} to ${value} ${unit === 'imperial' ? 'mi' : 'km'}`);

  return jsonResponse((await decorateAssets(db, enrichAssetsWithDevices([asset], devices), devices))[0]);
};

/** GET /api/assets/:id/notification-settings — which events the signed-in user is notified about for this asset. */
export const getAssetNotificationSettingsController = async (c: Context) => {
  const scope = await visibleAsset(c, false);
  if (scope instanceof Response) return scope;
  return jsonResponse({ assetId: scope.asset.id, events: await getAssetNotificationToggles(scope.db, scope.user.id, scope.asset.id) });
};

/** PUT /api/assets/:id/notification-settings { events: { geofence_enter: true, … } } — the signed-in user's own choice. */
export const setAssetNotificationSettingsController = async (c: Context) => {
  const scope = await visibleAsset(c, false);
  if (scope instanceof Response) return scope;
  const body = await c.req.json<{ events?: unknown }>().catch(() => null);
  if (!body || !body.events || typeof body.events !== 'object') return jsonResponse({ error: 'events is required' }, 400);
  const current = await getAssetNotificationToggles(scope.db, scope.user.id, scope.asset.id);
  const toggles = normalizeToggles({ ...current, ...(body.events as Record<string, unknown>) });
  if (!(await saveAssetNotificationToggles(scope.db, scope.user.id, scope.asset.id, toggles))) {
    return jsonResponse({ error: 'Could not save the notification settings; is the database reachable?' }, 503);
  }
  await recordAuditEvent(c, scope.user, 'update', 'settings', scope.asset.id, scope.asset.tenantId, `${scope.user.name} changed their notification settings for ${scope.asset.name}`);
  return jsonResponse({ assetId: scope.asset.id, events: toggles });
};
