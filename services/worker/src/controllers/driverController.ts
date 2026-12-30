import type { Context } from 'hono';
import type { Asset, Driver } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { getUser } from '../services/sessionService';
import { hasPermission } from '../services/permissionService';
import { filterCompaniesForList, filterDriversForList } from '../services/companyService';
import { getAssetsFromDb, getCompaniesFromDb, getDriversFromDb } from '../services/dbReadService';
import { deletePayloadRow, savePayloadRow } from '../services/payloadRows';
import { recordAuditEvent } from '../services/auditService';
import { drivers as driverStore } from '../repositories/deviceRepository';
import { assets as assetStore } from '../repositories/deviceRepository';

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

/** POST /api/drivers { name, email, phone, licenseNumber, tenantId? } — adds a driver to a company. */
export const createDriverController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Your session has expired. Sign in again.' }, 401);
  if (!hasPermission(user, 'drivers.create')) return jsonResponse({ error: 'You do not have permission to create drivers (needs drivers.create).' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'The server has no database connection, so drivers cannot be saved right now.' }, 503);

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object') return jsonResponse({ error: 'The request was not valid JSON.' }, 400);

  const name = text(body.name);
  const email = text(body.email);
  const phone = text(body.phone);
  const licenseNumber = text(body.licenseNumber);
  if (!name) return jsonResponse({ error: 'Name is required.' }, 400);
  if (!email) return jsonResponse({ error: 'Email is required.' }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonResponse({ error: `"${email}" is not a valid email address.` }, 400);
  if (!phone) return jsonResponse({ error: 'Phone is required.' }, 400);
  if (!licenseNumber) return jsonResponse({ error: 'Licence number is required.' }, 400);

  const tenantId = text(body.tenantId) || user.tenantId;
  const companies = await getCompaniesFromDb(db);
  if (!companies.some((company) => company.id === tenantId)) return jsonResponse({ error: 'The chosen company does not exist.' }, 404);
  if (!filterCompaniesForList(user, undefined, companies).some((company) => company.id === tenantId)) {
    return jsonResponse({ error: 'You cannot add drivers to that company.' }, 403);
  }

  const existing = await getDriversFromDb(db);
  const duplicate = existing.find((d) => d.tenantId === tenantId && d.licenseNumber.trim().toLowerCase() === licenseNumber.toLowerCase());
  if (duplicate) return jsonResponse({ error: `A driver with licence number ${licenseNumber} already exists in this company (${duplicate.name}).` }, 409);

  const driver: Driver = {
    id: `driver-${Date.now()}`,
    name,
    email,
    phone,
    licenseNumber,
    status: 'active',
    assignedDevices: [],
    createdAt: new Date().toISOString(),
    tenantId,
  };

  if (!(await savePayloadRow(db, 'drivers', driver.id, driver))) {
    console.error(`[drivers] INSERT INTO drivers did not store ${driver.id}`);
    return jsonResponse({ error: 'The database did not save the driver. Check the server log and that its user may write to the drivers table.' }, 500);
  }
  driverStore.set(driver.id, driver);
  await recordAuditEvent(c, user, 'create', 'driver', driver.id, driver.tenantId, `${user.name} created driver ${driver.name}`);
  return jsonResponse(driver, 201);
};

/** DELETE /api/drivers/:id — removes a driver; assets that had them are left without a driver. */
export const deleteDriverController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Your session has expired. Sign in again.' }, 401);
  if (!hasPermission(user, 'drivers.delete')) return jsonResponse({ error: 'You do not have permission to delete drivers (needs drivers.delete).' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'The server has no database connection, so drivers cannot be deleted right now.' }, 503);

  const companies = await getCompaniesFromDb(db);
  const driver = filterDriversForList(user, undefined, companies, await getDriversFromDb(db)).find((d) => d.id === c.req.param('id'));
  if (!driver) return jsonResponse({ error: 'Driver not found, or it belongs to a company you cannot manage.' }, 404);

  if (!(await deletePayloadRow(db, 'drivers', driver.id))) {
    console.error(`[drivers] DELETE FROM drivers did not remove ${driver.id}; does the database user have DELETE permission?`);
    return jsonResponse({ error: 'The database did not delete this driver. Check that its user may delete rows, then try again.' }, 500);
  }
  driverStore.delete(driver.id);

  // Assets that used this driver no longer have one.
  const freed = (await getAssetsFromDb(db)).filter((asset: Asset) => asset.driverId === driver.id);
  for (const asset of freed) {
    const { device: _linked, ...stored } = asset;
    const updated: Asset = { ...stored, driverId: '' };
    await savePayloadRow(db, 'assets', updated.id, updated);
    if (assetStore.has(updated.id)) assetStore.set(updated.id, updated);
  }

  await recordAuditEvent(c, user, 'delete', 'driver', driver.id, driver.tenantId, `${user.name} deleted driver ${driver.name}`);
  return jsonResponse({ ok: true, assetsUpdated: freed.length });
};

