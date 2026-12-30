import type { Context } from 'hono';
import type { DeviceRecord } from '../types';
import { jsonResponse } from '../utils/response';
import { getUser } from '../services/sessionService';
import { hasPermission } from '../services/permissionService';
import { filterDevicesFor, filterDeviceEventsFor, canAccessCompanyFromList, getCompanyScopeForRequest, filterDevicesForList, getCompanyScopeForRequestFromList, isParentUser } from '../services/companyService';
import { getDeviceById, saveDevice, deleteDevice } from '../repositories/deviceRepository';
import { getCompanyById } from '../repositories/companyRepository';
import { getAssetsFromDb, getCompaniesFromDb, getDevicesFromDb, getDeviceFromDb, getDeviceJourneyFromDb } from '../services/dbReadService';
import { attachAssetsToDevices } from '../services/assetDeviceService';
import { isRelationalPersistenceEnabled } from '../services/stateService';
import { recordAuditEvent } from '../services/auditService';
import { validateIMEI } from '../utils/validators';
import { assignTrackerToCompany, toTrackerCustomerId, getTrackerActivityRows, getTrackerReportLog, getTrackerLatestProtocol, getTrackerReportTotals, getTrackerTripReports } from '../services/trackerDeviceService';
import { buildActivityEvents, countActivity, decodeReasons, filterActivity, isActivityFilter } from '../services/deviceEventService';
import { computeTripsFor, readStoredTrips, rebuildDeviceTrips, syncDeviceTrips } from '../services/tripStoreService';
import type { DeviceTrip } from '../services/tripService';
import type { D1Like } from '../types';
import { getDeviceTripMode, isTripMode, setDeviceTripMode, setDeviceUnitSystem } from '../services/deviceSettingsService';
import { deleteAppDevice, findDeviceWithImei, getAppDevice, insertAppDevice, updateAppDevice } from '../services/deviceStoreService';
import { isUnitSystem, unitSystemFromSpeedUnit } from '../utils/units';
import { readPage, slicePage } from '../utils/paging';
import { cancelDeviceCommand, listDeviceCommands, queueDeviceCommand, validateCommand } from '../services/deviceCommandService';

const MAX_TRIP_RANGE_MS = 31 * 24 * 60 * 60 * 1000;

export const getDevicesController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'devices.view')) return jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403);

  const requestedCompanyId = c.req.query('companyId');
  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const companies = await getCompaniesFromDb(c.env.DB);
    const devices = await getDevicesFromDb(c.env.DB);
    const visible = filterDevicesForList(user, requestedCompanyId ?? undefined, companies, devices);
    return jsonResponse(attachAssetsToDevices(visible, await getAssetsFromDb(c.env.DB)));
  }

  return jsonResponse(filterDevicesFor(user, requestedCompanyId ?? undefined));
};

export const getDeviceController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'devices.view')) return jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403);

  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'Device ID is required' }, 400);

  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const dbDevice = await getDeviceFromDb(c.env.DB, id);
    if (!dbDevice) return jsonResponse({ error: 'Device not found' }, 404);
    const companies = await getCompaniesFromDb(c.env.DB);
    if (filterDevicesForList(user, undefined, companies, [dbDevice]).length === 0) return jsonResponse({ error: 'Forbidden for target device' }, 403);
    return jsonResponse(attachAssetsToDevices([dbDevice], await getAssetsFromDb(c.env.DB))[0]);
  }

  const device = getDeviceById(id);
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);
  if (!filterDevicesFor(user).includes(device)) return jsonResponse({ error: 'Forbidden for target device' }, 403);

  return jsonResponse(device);
};

export const getDeviceEventsController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'devices.view')) return jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403);

  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'Device ID is required' }, 400);
  const limitParam = Number(c.req.query('limit') ?? '100');
  const limit = Number.isFinite(limitParam) ? limitParam : 100;
  // Optional period: ?from=ISO&to=ISO returns GPS positions in that window (newest first).
  const fromParam = c.req.query('from');
  const toParam = c.req.query('to');
  let range: { fromMs: number; toMs: number } | undefined;
  if (fromParam || toParam) {
    const toMs = toParam ? Date.parse(toParam) : Date.now();
    const fromMs = fromParam ? Date.parse(fromParam) : toMs - 24 * 60 * 60 * 1000;
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
      return jsonResponse({ error: 'Invalid from/to; use ISO dates with from before to' }, 400);
    }
    if (toMs - fromMs > MAX_TRIP_RANGE_MS) return jsonResponse({ error: 'Range too long; at most 31 days' }, 400);
    range = { fromMs, toMs };
  }

  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const dbDevice = await getDeviceFromDb(c.env.DB, id);
    if (!dbDevice) return jsonResponse({ error: 'Device not found' }, 404);
    const companies = await getCompaniesFromDb(c.env.DB);
    if (filterDevicesForList(user, undefined, companies, [dbDevice]).length === 0) return jsonResponse({ error: 'Forbidden for target device' }, 403);
    return jsonResponse(await getDeviceJourneyFromDb(c.env.DB, dbDevice, limit, range));
  }

  const device = getDeviceById(id);
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);
  if (!filterDevicesFor(user).includes(device)) return jsonResponse({ error: 'Forbidden for target device' }, 403);

  return jsonResponse(filterDeviceEventsFor(device.id, limit));
};


type RangeScope = { device: DeviceRecord; from: number; to: number; now: number };

/** Shared checks for /trips and /activity: auth, permission, range (default last 24 h), device access. */
async function resolveDeviceRange(c: Context): Promise<RangeScope | Response> {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'devices.view')) return jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403);
  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'Device ID is required' }, 400);
  if (!c.env?.DB) return jsonResponse([]);

  const now = Date.now();
  const toParam = c.req.query('to');
  const fromParam = c.req.query('from');
  const to = toParam ? Date.parse(toParam) : now;
  const from = fromParam ? Date.parse(fromParam) : to - 24 * 60 * 60 * 1000;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    return jsonResponse({ error: 'Invalid from/to; use ISO dates with from before to' }, 400);
  }
  if (to - from > MAX_TRIP_RANGE_MS) return jsonResponse({ error: 'Range too long; at most 31 days' }, 400);

  const device = await getDeviceFromDb(c.env.DB, id);
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);
  const companies = await getCompaniesFromDb(c.env.DB);
  if (filterDevicesForList(user, undefined, companies, [device]).length === 0) return jsonResponse({ error: 'Forbidden for target device' }, 403);
  return { device, from, to, now };
}

/** Trips overlapping the range: from the trips table (synced first), else computed on the fly. */
async function tripsForRange(db: D1Like, device: DeviceRecord, from: number, to: number, now: number): Promise<DeviceTrip[]> {
  if (await syncDeviceTrips(db, device)) {
    const stored = await readStoredTrips(db, device, from, to);
    if (stored) return stored;
  }
  // Read a little before the range so a trip under way at `from` keeps its real start.
  const [reports, mode] = await Promise.all([getTrackerTripReports(db, device, from - 60 * 60 * 1000, to), getDeviceTripMode(db, device.id)]);
  return computeTripsFor(mode, device.id, reports, now).filter((t) => Date.parse(t.end.t) >= from && Date.parse(t.start.t) <= to);
}

/** GET /api/devices/:id/trips?from=ISO&to=ISO&limit=N&offset=M — trips with start/end, trigger and idle periods, newest first. */
export const getDeviceTripsController = async (c: Context) => {
  const scope = await resolveDeviceRange(c);
  if (scope instanceof Response) return scope;
  return jsonResponse(slicePage(await tripsForRange(c.env.DB, scope.device, scope.from, scope.to, scope.now), readPage(c)));
};

/**
 * GET /api/devices/:id/activity?from=ISO&to=ISO&include=routine&limit=N&offset=M
 * Device timeline, newest first: ignition on/off, movement / idling / stationary (the same states
 * trips are built from), trip start/end, status changes (power, battery, GPS jamming, immobiliser,
 * roaming, boot lock) and the tracker's own alarms (vibration while parked, harsh driving, …).
 * Events during a trip carry its tripId. Routine reports are left out unless include=routine.
 * With counts=1 (Events tab): { events: one page, total, counts } where the page is limit/offset
 * (default 15) of the list after filter=all|motion|alert|warning|info|routine|trip (trip=<tripId>),
 * and counts (first page only) cover the whole period, so they don't depend on how much is loaded.
 */
export const getDeviceActivityController = async (c: Context) => {
  const scope = await resolveDeviceRange(c);
  if (scope instanceof Response) return scope;
  const { device, from, to, now } = scope;
  const includeRoutine = c.req.query('include') === 'routine';

  const samples = (await getTrackerActivityRows(c.env.DB, device, from - 60 * 60 * 1000, to, 20000)).reverse(); // oldest first
  const trips = await tripsForRange(c.env.DB, device, from, to, now);
  const events = buildActivityEvents(device.id, samples, trips, from, to, includeRoutine);

  // Older app builds: the plain list (optionally a page of it).
  if (c.req.query('counts') !== '1') return jsonResponse(slicePage(events, readPage(c, 500)));

  // Events tab: one page of the filtered list, plus counts for the whole period (first page only).
  const filterParam = c.req.query('filter') ?? 'all';
  const filter = isActivityFilter(filterParam) ? filterParam : 'all';
  const tripId = c.req.query('trip') || null;
  const page = readPage(c, 200) ?? { limit: 15, offset: 0 };
  const filtered = filterActivity(events, filter, tripId);
  return jsonResponse({
    events: filtered.slice(page.offset, page.offset + page.limit),
    total: filtered.length,
    ...(page.offset === 0 ? { counts: countActivity(events, tripId) } : {}),
  });
};

/**
 * GET /api/devices/:id/reports?from=ISO&to=ISO&limit=N&offset=M
 * Raw report log (Activity tab), newest first: report time, received time, latency, position,
 * every reason the tracker gave (including routine ones such as GPS fix and sleep start),
 * the firmware each report was sent with, and the device's current firmware version.
 */
export const getDeviceReportsController = async (c: Context) => {
  const scope = await resolveDeviceRange(c);
  if (scope instanceof Response) return scope;
  const limitParam = Number(c.req.query('limit') ?? '1000');
  const offsetParam = Number(c.req.query('offset') ?? '0');
  const offset = Number.isFinite(offsetParam) ? offsetParam : 0;
  const [rows, totals] = await Promise.all([
    getTrackerReportLog(c.env.DB, scope.device, scope.from, scope.to, Number.isFinite(limitParam) ? limitParam : 1000, offset),
    // Period totals only with the first page; older pages don't need them again.
    offset === 0 ? getTrackerReportTotals(c.env.DB, scope.device, scope.from, scope.to) : Promise.resolve(null),
  ]);
  return jsonResponse({
    firmwareVersion: scope.device.firmwareVersion ?? null,
    model: scope.device.model ?? null,
    ...(totals ? { totals } : {}),
    // Each report carries the firmware it was sent with; null for reports stored before that was recorded.
    reports: rows.map(({ reasonFlags, ...row }) => ({
      ...row,
      events: decodeReasons(reasonFlags).map((r) => ({ code: r.code, label: r.label, severity: r.severity })),
    })),
  });
};

export const createDeviceController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'devices.create')) return jsonResponse({ error: 'Forbidden: missing devices.create permission' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Creating devices needs the database' }, 503);

  const body = await c.req
    .json<{ name?: string; imei?: string; tenantId?: string; settings?: { speedUnit?: string; unitSystem?: string } }>()
    .catch(() => null);
  if (!body) return jsonResponse({ error: 'Invalid request body' }, 400);

  const imei = typeof body.imei === 'string' ? body.imei.trim() : '';
  if (!body.name?.trim()) return jsonResponse({ error: 'Name is required' }, 400);
  if (!validateIMEI(imei)) return jsonResponse({ error: 'IMEI must be 15 digits' }, 400);

  const unitSystem = isUnitSystem(body.settings?.unitSystem) ? body.settings.unitSystem : unitSystemFromSpeedUnit(body.settings?.speedUnit) ?? 'metric';
  const speedUnit = unitSystem === 'imperial' ? 'mi/h' : 'km/h';

  const targetTenantId = body.tenantId ?? user.tenantId;
  const companies = await getCompaniesFromDb(db);
  if (!companies.some((company) => company.id === targetTenantId)) return jsonResponse({ error: 'Target company not found' }, 404);
  if (!canAccessCompanyFromList(user, targetTenantId, companies)) return jsonResponse({ error: 'Forbidden for target company' }, 403);

  const existing = await findDeviceWithImei(db, imei);
  if (existing) {
    return jsonResponse(
      { error: existing === 'tracker' ? 'A device with this IMEI is already registered (it connected as a tracker). Find it in the Devices list instead of adding it again.' : 'A device with this IMEI already exists.' },
      409,
    );
  }

  const now = new Date().toISOString();
  const device: DeviceRecord = {
    id: `DEV-${Date.now()}`,
    name: body.name.trim(),
    tenantId: targetTenantId,
    status: 'offline',
    location: 'Unknown',
    lastSeen: now,
    battery: 0,
    lastCommunication: now,
    lastGps: 'Unknown',
    lastReport: now,
    batteryLevel: 0,
    externalVoltage: 0,
    signalStrength: 0,
    gpsSignalStrength: 0,
    temperature: 0,
    speed: 0,
    speedUnit,
    unitSystem,
    ignitionStatus: 'off',
    movementStatus: 'stationary',
    settings: { speedUnit, unitSystem },
    createdAt: now,
    imei,
    parameters: { batteryVoltage: 0, batteryCurrent: 0, batteryPercentage: 0, temperature: 0, imei, imsi: '', iccid: '', signalStrength: 0, gpsSatellites: 0, firmwareVersion: 'v1.0.0' },
  };

  // Written to its own table and read back, so a device that was not really stored is reported instead of
  // showing up in the audit log but never in the list.
  if (!(await insertAppDevice(db, device))) {
    return (await findDeviceWithImei(db, imei))
      ? jsonResponse({ error: 'A device with this IMEI already exists.' }, 409)
      : jsonResponse({ error: 'The device could not be saved; is the database reachable and may its user create tables?' }, 503);
  }
  await setDeviceUnitSystem(db, device.id, unitSystem);
  await recordAuditEvent(c, user, 'create', 'device', device.id, device.tenantId, `${user.name} created device ${device.name}`);

  return jsonResponse(device, 201);
};

/** The app-created device behind :id when this user may see it, or an error response. Trackers from the ingestion backend are read-only here. */
async function editableAppDevice(c: Context, permission: 'devices.update' | 'devices.delete') {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, permission)) return jsonResponse({ error: `Forbidden: missing ${permission} permission` }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'This needs the database' }, 503);
  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'Device ID is required' }, 400);
  const companies = await getCompaniesFromDb(db);
  const device = await getDeviceFromDb(db, id);
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);
  if (filterDevicesForList(user, undefined, companies, [device]).length === 0) return jsonResponse({ error: 'Forbidden for target device' }, 403);
  const stored = await getAppDevice(db, id);
  if (!stored) return jsonResponse({ error: 'This device comes from the tracker backend and cannot be changed here' }, 400);
  return { user, db, stored };
}

export const updateDeviceController = async (c: Context) => {
  const scope = await editableAppDevice(c, 'devices.update');
  if (scope instanceof Response) return scope;
  const { user, db, stored } = scope;
  const body = await c.req.json<Partial<Record<string, unknown>>>().catch(() => null);
  if (!body) return jsonResponse({ error: 'Invalid request body' }, 400);

  const updated = { ...stored };
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) return jsonResponse({ error: 'Name is required' }, 400);
    updated.name = name;
  }
  if (body.status !== undefined) updated.status = String(body.status) as DeviceRecord['status'];
  if (body.location !== undefined) updated.location = String(body.location);
  if (body.parameters && typeof body.parameters === 'object') updated.parameters = { ...updated.parameters, ...(body.parameters as object) } as DeviceRecord['parameters'];

  if (!(await updateAppDevice(db, updated))) return jsonResponse({ error: 'The device could not be saved' }, 503);
  await recordAuditEvent(c, user, 'update', 'device', updated.id, updated.tenantId, `${user.name} updated device ${updated.name}`);
  return jsonResponse((await getDeviceFromDb(db, updated.id)) ?? updated);
};

export const deleteDeviceController = async (c: Context) => {
  const scope = await editableAppDevice(c, 'devices.delete');
  if (scope instanceof Response) return scope;
  const { user, db, stored } = scope;
  if (!(await deleteAppDevice(db, stored.id))) return jsonResponse({ error: 'The database did not delete this device' }, 500);
  await recordAuditEvent(c, user, 'delete', 'device', stored.id, stored.tenantId, `${user.name} deleted device ${stored.name}`);
  return jsonResponse({ ok: true });
};

/** The device behind :id, if this user may see it (and, for `permission`, act on it). */
async function resolveDeviceAccess(c: Context, permission: 'devices.view' | 'devices.update') {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, permission)) return jsonResponse({ error: `Forbidden: missing ${permission} permission` }, 403);
  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'Device ID is required' }, 400);
  if (!c.env?.DB) return jsonResponse({ error: 'Commands need the tracker database' }, 503);
  const device = await getDeviceFromDb(c.env.DB, id);
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);
  const companies = await getCompaniesFromDb(c.env.DB);
  if (filterDevicesForList(user, undefined, companies, [device]).length === 0) return jsonResponse({ error: 'Forbidden for target device' }, 403);
  if (!device.imei) return jsonResponse({ error: 'Device has no IMEI' }, 400);
  return { user, device, db: c.env.DB as D1Like };
}

/** GET /api/devices/:id/commands?limit=N&offset=M — commands sent to the tracker and its replies, newest first. */
export const getDeviceCommandsController = async (c: Context) => {
  const scope = await resolveDeviceAccess(c, 'devices.view');
  if (scope instanceof Response) return scope;
  const limit = Number(c.req.query('limit') ?? '200');
  const offset = Number(c.req.query('offset') ?? '0');
  return jsonResponse({ commands: await listDeviceCommands(scope.db, scope.device, Number.isFinite(limit) ? limit : 200, Number.isFinite(offset) ? offset : 0) });
};

/** POST /api/devices/:id/commands { command: "$TEST" } — queues a command; it is sent when the tracker is connected. */
export const createDeviceCommandController = async (c: Context) => {
  const scope = await resolveDeviceAccess(c, 'devices.update');
  if (scope instanceof Response) return scope;
  const body = await c.req.json<{ command?: unknown }>().catch(() => ({ command: undefined }));
  const command = validateCommand(body.command);
  if (!command) return jsonResponse({ error: 'A command is one line of plain text starting with $ or #, at most 200 characters (e.g. $TEST or #STAT)' }, 400);
  const row = await queueDeviceCommand(scope.db, scope.device, command, scope.user);
  if (!row) return jsonResponse({ error: 'Could not queue the command; is the tracker database reachable?' }, 503);
  // The row itself records who queued what and when.
  console.log(`[commands] ${scope.user.email ?? scope.user.id} queued ${command} for ${scope.device.imei}`);
  await recordAuditEvent(c, scope.user, 'create', 'command', scope.device.id, scope.device.tenantId, `${scope.user.name} sent command ${command} to ${scope.device.name}`);
  return jsonResponse({ command: row }, 201);
};

/** POST /api/devices/:id/commands/:commandId/cancel — only while it is still queued. */
export const cancelDeviceCommandController = async (c: Context) => {
  const scope = await resolveDeviceAccess(c, 'devices.update');
  if (scope instanceof Response) return scope;
  const commandId = Number(c.req.param('commandId'));
  if (!Number.isInteger(commandId) || commandId <= 0) return jsonResponse({ error: 'Invalid command id' }, 400);
  if (!(await cancelDeviceCommand(scope.db, scope.device, commandId))) {
    return jsonResponse({ error: 'Only a command that has not been sent yet can be cancelled' }, 409);
  }
  await recordAuditEvent(c, scope.user, 'delete', 'command', scope.device.id, scope.device.tenantId, `${scope.user.name} cancelled a command to ${scope.device.name}`);
  return jsonResponse({ ok: true });
};

/** Company ids are `company-<timestamp>` (21 characters); the ingestion `customer_id` column is VARCHAR(20), so
 * the tracker stores the cut form (see toTrackerCustomerId) and reads map it back to the company. */
const MAX_COMPANY_ID_LENGTH = 64;

/**
 * POST /api/devices/:id/assign { companyId } — parent company only. Moves a tracker to a company:
 * sets its ingestion `devices.customer_id` and status ACTIVE (so it is no longer "unassigned").
 */
export const assignDeviceCompanyController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!isParentUser(user)) return jsonResponse({ error: 'Forbidden: only the parent company can assign trackers' }, 403);
  if (!hasPermission(user, 'devices.update')) return jsonResponse({ error: 'Forbidden: missing devices.update permission' }, 403);

  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'Device ID is required' }, 400);
  const body = await c.req.json<{ companyId?: unknown }>().catch(() => ({ companyId: undefined }));
  const companyId = typeof body.companyId === 'string' ? body.companyId.trim() : '';
  if (!companyId || companyId.length > MAX_COMPANY_ID_LENGTH) {
    return jsonResponse({ error: `companyId is required, at most ${MAX_COMPANY_ID_LENGTH} characters` }, 400);
  }
  if (!c.env?.DB) return jsonResponse({ error: 'Assigning needs the tracker database' }, 503);
  const db = c.env.DB as D1Like;

  const companies = await getCompaniesFromDb(db);
  if (!companies.some((company) => company.id === companyId)) return jsonResponse({ error: 'Target company not found' }, 404);
  // A cut customer_id must name exactly one company, or the tracker would show under the wrong one.
  if (companies.filter((company) => toTrackerCustomerId(company.id) === toTrackerCustomerId(companyId)).length > 1) {
    return jsonResponse({ error: 'Another company has an id too similar to store on a tracker' }, 409);
  }
  const device = await getDeviceFromDb(db, id);
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);

  const result = await assignTrackerToCompany(db, device, companyId);
  if (result === 'not-tracker') return jsonResponse({ error: 'Only trackers from the ingestion backend can be assigned' }, 400);
  if (result === 'unavailable') return jsonResponse({ error: 'Could not update the tracker; is the tracker database reachable?' }, 503);

  const companyName = companies.find((company) => company.id === companyId)?.name ?? companyId;
  await recordAuditEvent(c, user, 'update', 'device', device.id, companyId, `${user.name} assigned device ${device.name} to ${companyName}`);

  return jsonResponse((await getDeviceFromDb(db, device.id)) ?? { ...device, tenantId: companyId, unassigned: false, trackerStatus: 'ACTIVE' });
};

/**
 * PUT /api/devices/:id/settings { unitSystem?: 'metric' | 'imperial', tripMode?: 'system' | 'device' }
 *  - unitSystem: kilometres or miles for this device. The asset linked to the device shows (and changes) the same choice.
 *  - tripMode: how trips are found. 'system' from movement, ignition and stops; 'device' from the tracker's
 *    journey start/stop reports. Changing it rebuilds the device's stored trips (last TRIP_BACKFILL_DAYS).
 * Needs devices.update.
 */
export const updateDeviceSettingsController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'devices.update')) return jsonResponse({ error: 'Forbidden: missing devices.update permission' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Device settings need the database' }, 503);

  const id = c.req.param('id');
  const device = id ? await getDeviceFromDb(db, id) : null;
  if (!device) return jsonResponse({ error: 'Device not found' }, 404);
  const companies = await getCompaniesFromDb(db);
  if (filterDevicesForList(user, undefined, companies, [device]).length === 0) return jsonResponse({ error: 'Forbidden for target device' }, 403);

  const body = await c.req.json<{ unitSystem?: unknown; tripMode?: unknown }>().catch(() => null);
  const hasUnit = body !== null && 'unitSystem' in body;
  const hasTripMode = body !== null && 'tripMode' in body;
  if (!hasUnit && !hasTripMode) return jsonResponse({ error: 'Send unitSystem and/or tripMode' }, 400);
  if (hasUnit && !isUnitSystem(body.unitSystem)) return jsonResponse({ error: 'unitSystem must be metric or imperial' }, 400);
  if (hasTripMode && !isTripMode(body.tripMode)) return jsonResponse({ error: 'tripMode must be system or device' }, 400);
  if (hasTripMode && body.tripMode === 'device') {
    // Only Astra Protocol X trackers send journey start/stop; others would get no trips at all.
    const protocol = await getTrackerLatestProtocol(db, device);
    if (protocol !== null && protocol.toLowerCase() !== 'astra') {
      return jsonResponse({ error: `This tracker (${protocol}) doesn't report journeys; use system trip detection` }, 400);
    }
  }

  const changes: string[] = [];
  if (hasUnit && isUnitSystem(body.unitSystem) && !(await setDeviceUnitSystem(db, device.id, body.unitSystem))) {
    return jsonResponse({ error: 'Could not save the unit setting; is the database reachable?' }, 503);
  }
  if (hasUnit) changes.push(`units to ${body.unitSystem === 'imperial' ? 'miles' : 'kilometres'}`);
  if (hasTripMode && isTripMode(body.tripMode)) {
    changes.push(`trip detection to ${body.tripMode === 'device' ? 'by device' : 'by system'}`);
    const before = await getDeviceTripMode(db, device.id);
    if (!(await setDeviceTripMode(db, device, body.tripMode))) return jsonResponse({ error: 'Could not save the trip setting; is the database reachable?' }, 503);
    if (before !== body.tripMode) {
      // Rebuilding reads up to 30 days of reports; do it in the background so the request returns at once.
      void rebuildDeviceTrips(db, device).catch((err) => console.error('[trips] rebuild failed:', err instanceof Error ? err.message : err));
      console.log(`[devices] ${user.email ?? user.id} set trip mode of ${device.imei ?? device.id} to ${body.tripMode}`);
    }
  }
  await recordAuditEvent(c, user, 'update', 'settings', device.id, device.tenantId, `${user.name} set ${changes.join(' and ')} for device ${device.name}`);
  return jsonResponse((await getDeviceFromDb(db, device.id)) ?? device);
};
