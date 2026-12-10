import type { Context } from 'hono';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { getUser } from '../services/sessionService';
import { hasPermission } from '../services/permissionService';
import { canAccessCompanyFromList, filterAssetsForList, filterDevicesForList } from '../services/companyService';
import { getAlertsFromDb, getAssetsFromDb, getCompaniesFromDb, getDevicesFromDb, getDriversFromDb } from '../services/dbReadService';
import { attachAssetsToDevices } from '../services/assetDeviceService';
import { listMaintenance } from '../services/maintenanceService';
import { getOdometers } from '../services/odometerService';
import { listDevicePlans } from '../services/planService';
import { buildInsights, loadTripTotals } from '../services/insightService';
import { buildCommunication, loadCommunicationStats } from '../services/communicationService';

const MAX_RANGE_MS = 366 * 86_400_000;

/**
 * GET /api/insights?from=ISO&to=ISO&companyId=…
 * Totals per device, per asset and for the company (and the companies under it) over the period, for the
 * Insights page to turn into Excel, CSV or PDF. Defaults to the last 30 days and the caller's own company.
 */
export const getInsightsController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'devices.view')) return jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Insights need the database' }, 503);

  const now = Date.now();
  const to = c.req.query('to') ? Date.parse(c.req.query('to') as string) : now;
  const from = c.req.query('from') ? Date.parse(c.req.query('from') as string) : to - 30 * 86_400_000;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return jsonResponse({ error: 'Invalid from/to; use ISO dates with from before to' }, 400);
  if (to - from > MAX_RANGE_MS) return jsonResponse({ error: 'Range too long; at most 366 days' }, 400);

  const companies = await getCompaniesFromDb(db);
  const companyId = c.req.query('companyId') || user.tenantId;
  if (!companies.some((co) => co.id === companyId)) return jsonResponse({ error: 'Company not found' }, 404);
  if (!canAccessCompanyFromList(user, companyId, companies)) return jsonResponse({ error: 'Forbidden for selected company' }, 403);

  const allAssets = await getAssetsFromDb(db);
  const devices = attachAssetsToDevices(filterDevicesForList(user, undefined, companies, await getDevicesFromDb(db)), allAssets);
  const canSeeAssets = hasPermission(user, 'assets.view');
  const assets = canSeeAssets ? filterAssetsForList(user, undefined, companies, allAssets) : [];
  const { totals, dataFrom } = await loadTripTotals(db, devices, from, to);

  return jsonResponse(
    buildInsights({
      now, from, to, companyId, companies, devices, assets,
      drivers: canSeeAssets ? await getDriversFromDb(db) : [],
      alerts: await getAlertsFromDb(db),
      maintenance: canSeeAssets ? await listMaintenance(db) : [],
      odometers: await getOdometers(db), plans: await listDevicePlans(db), trips: totals, tripDataFrom: dataFrom,
    }),
  );
};

const MAX_COMM_RANGE_MS = 92 * 86_400_000;

/**
 * GET /api/insights/communication?from=ISO&to=ISO&companyId=…
 * How well devices communicated over the period (report volume, GPS fix rate, latency, GSM signal, satellites,
 * first fix, silences), per device, per asset and for the company and those below it. At most 92 days at a time.
 */
export const getCommunicationInsightsController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'devices.view')) return jsonResponse({ error: 'Forbidden: missing devices.view permission' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Insights need the database' }, 503);

  const now = Date.now();
  const to = c.req.query('to') ? Date.parse(c.req.query('to') as string) : now;
  const from = c.req.query('from') ? Date.parse(c.req.query('from') as string) : to - 30 * 86_400_000;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return jsonResponse({ error: 'Invalid from/to; use ISO dates with from before to' }, 400);
  if (to - from > MAX_COMM_RANGE_MS) return jsonResponse({ error: 'Range too long; communication insight covers at most 92 days' }, 400);

  const companies = await getCompaniesFromDb(db);
  const companyId = c.req.query('companyId') || user.tenantId;
  if (!companies.some((co) => co.id === companyId)) return jsonResponse({ error: 'Company not found' }, 404);
  if (!canAccessCompanyFromList(user, companyId, companies)) return jsonResponse({ error: 'Forbidden for selected company' }, 403);

  const allAssets = await getAssetsFromDb(db);
  const devices = attachAssetsToDevices(filterDevicesForList(user, undefined, companies, await getDevicesFromDb(db)), allAssets);
  const assets = hasPermission(user, 'assets.view') ? filterAssetsForList(user, undefined, companies, allAssets) : [];
  const scope = new Set(devices.filter((d) => canAccessCompanyFromList(user, d.tenantId, companies)).map((d) => d.id));
  const stats = await loadCommunicationStats(db, devices.filter((d) => scope.has(d.id)), from, to);
  return jsonResponse(buildCommunication({ now, from, to, companyId, companies, devices, assets, ...stats }));
};
