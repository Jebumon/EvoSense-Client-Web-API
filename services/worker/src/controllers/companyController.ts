import type { Context } from 'hono';
import type { Company } from '@evosensefleet/shared';
import { jsonResponse } from '../utils/response';
import { getUser } from '../services/sessionService';
import { hasPermission } from '../services/permissionService';
import { canAccessCompany, filterCompaniesFor, filterCompaniesForList } from '../services/companyService';
import { isRelationalPersistenceEnabled } from '../services/stateService';
import { getCompaniesFromDb } from '../services/dbReadService';
import { deleteCompany, getCompanyById, saveCompany } from '../repositories/companyRepository';
import { getUsers } from '../repositories/userRepository';
import { getAssetsFromDb, getDevicesFromDb, getDriversFromDb } from '../services/dbReadService';
import { recordAuditEvent } from '../services/auditService';
import { savePayloadRow } from '../services/payloadRows';
import type { D1Like } from '../types';

export const getCompaniesController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'companies.view')) {
    return jsonResponse({ error: 'Forbidden: missing companies.view permission' }, 403);
  }

  const requestedCompanyId = c.req.query('companyId');
  if (requestedCompanyId && !canAccessCompany(user, requestedCompanyId)) {
    return jsonResponse({ error: 'Forbidden for selected company' }, 403);
  }

  if (isRelationalPersistenceEnabled() && c.env?.DB) {
    const companies = await getCompaniesFromDb(c.env.DB);
    return jsonResponse(filterCompaniesForList(user, requestedCompanyId ?? undefined, companies));
  }

  return jsonResponse(filterCompaniesFor(user, requestedCompanyId ?? undefined));
};

export const createCompanyController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'companies.create')) {
    return jsonResponse({ error: 'Forbidden: missing companies.create permission' }, 403);
  }

  try {
    const body = await c.req.json<{
      name?: string;
      parentCompanyId?: string | null;
      status?: string;
    }>();

    if (!body.name?.trim()) return jsonResponse({ error: 'Name is required' }, 400);

    const parentCompanyId = body.parentCompanyId ?? null;
    if (parentCompanyId) {
      const parentCompany = getCompanyById(parentCompanyId);
      if (!parentCompany) return jsonResponse({ error: 'Parent company not found' }, 404);
      if (!canAccessCompany(user, parentCompanyId)) return jsonResponse({ error: 'Forbidden for parent company' }, 403);
    }

    const validStatuses = ['active', 'inactive'] as const;
    const status = validStatuses.includes(body.status as any) ? (body.status as any) : 'active';

    const company: Company = {
      id: `company-${Date.now()}`,
      name: body.name.trim(),
      parentCompanyId,
      status,
      createdAt: new Date().toISOString(),
    };

    const db = c.env?.DB as D1Like | undefined;
    if (db && !(await savePayloadRow(db, 'companies', company.id, company))) return jsonResponse({ error: 'The database did not save this company. Try again.' }, 503);
    saveCompany(company);
    await recordAuditEvent(c, user, 'create', 'company', company.id, company.parentCompanyId ?? user.tenantId, `${user.name} created company ${company.name}`);

    return jsonResponse(company, 201);
  } catch {
    return jsonResponse({ error: 'Invalid request body' }, 400);
  }
};

const PARENT_COMPANY_ID = 'company-parent';

/**
 * DELETE /api/companies/:id — removes an empty company. The parent company, the caller's own company and
 * any company that still has child companies, users, devices, assets or drivers cannot be deleted.
 */
export const deleteCompanyController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'companies.delete')) return jsonResponse({ error: 'Forbidden: missing companies.delete permission' }, 403);

  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'Company ID is required' }, 400);
  const db = c.env?.DB as D1Like | undefined;

  const companies = db ? await getCompaniesFromDb(db) : Array.from(filterCompaniesFor(user));
  const company = companies.find((item) => item.id === id);
  if (!company) return jsonResponse({ error: 'Company not found' }, 404);
  if (!filterCompaniesForList(user, undefined, companies).some((item) => item.id === id)) {
    return jsonResponse({ error: 'Forbidden for target company' }, 403);
  }
  if (id === PARENT_COMPANY_ID) return jsonResponse({ error: 'The parent company cannot be deleted' }, 400);
  if (id === user.tenantId) return jsonResponse({ error: 'You cannot delete your own company' }, 400);

  const inUse: string[] = [];
  const children = companies.filter((item) => item.parentCompanyId === id).length;
  if (children) inUse.push(`${children} child ${children === 1 ? 'company' : 'companies'}`);
  const userCount = getUsers().filter((item) => item.tenantId === id).length;
  if (userCount) inUse.push(`${userCount} ${userCount === 1 ? 'user' : 'users'}`);
  if (db) {
    const devices = (await getDevicesFromDb(db)).filter((item) => item.tenantId === id).length;
    if (devices) inUse.push(`${devices} ${devices === 1 ? 'device' : 'devices'}`);
    const assets = (await getAssetsFromDb(db)).filter((item) => item.tenantId === id).length;
    if (assets) inUse.push(`${assets} ${assets === 1 ? 'asset' : 'assets'}`);
    const drivers = (await getDriversFromDb(db)).filter((item) => item.tenantId === id).length;
    if (drivers) inUse.push(`${drivers} ${drivers === 1 ? 'driver' : 'drivers'}`);
  }
  if (inUse.length) {
    return jsonResponse({ error: `${company.name} still has ${inUse.join(', ')}. Move or delete them first.` }, 409);
  }

  if (db) {
    // State is saved by upserting rows, so a removed company has to be deleted from the table explicitly.
    await db.prepare('DELETE FROM companies WHERE id = ?').bind(id).run();
  }
  deleteCompany(id);
  await recordAuditEvent(c, user, 'delete', 'company', id, company.parentCompanyId ?? user.tenantId, `${user.name} deleted company ${company.name}`);

  return jsonResponse({ ok: true });
};

/** PUT /api/companies/:id { name?, status? } — renames a company or sets it active/inactive. Needs companies.edit. */
export const updateCompanyController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Your session has expired. Sign in again.' }, 401);
  if (!hasPermission(user, 'companies.edit')) return jsonResponse({ error: 'You do not have permission to edit companies (needs companies.edit).' }, 403);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'The server has no database connection, so companies cannot be changed right now.' }, 503);

  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== 'object') return jsonResponse({ error: 'The request was not valid JSON.' }, 400);

  const companies = await getCompaniesFromDb(db);
  const company = companies.find((item) => item.id === c.req.param('id'));
  if (!company) return jsonResponse({ error: 'Company not found.' }, 404);
  if (!filterCompaniesForList(user, undefined, companies).some((item) => item.id === company.id)) {
    return jsonResponse({ error: 'You cannot edit that company.' }, 403);
  }

  const updated: Company = { ...company };
  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return jsonResponse({ error: 'Company name is required.' }, 400);
    updated.name = name;
  }
  if ('status' in body) {
    if (body.status !== 'active' && body.status !== 'inactive') return jsonResponse({ error: 'Status must be active or inactive.' }, 400);
    if (body.status === 'inactive' && (company.id === PARENT_COMPANY_ID || company.id === user.tenantId)) {
      return jsonResponse({ error: 'You cannot deactivate the parent company or your own company.' }, 400);
    }
    updated.status = body.status;
  }

  if (!(await savePayloadRow(db, 'companies', updated.id, updated))) {
    console.error(`[companies] INSERT INTO companies did not store ${updated.id}`);
    return jsonResponse({ error: 'The database did not save the company. Check the server log and that its user may write to the companies table.' }, 500);
  }
  saveCompany(updated);
  await recordAuditEvent(c, user, 'update', 'company', updated.id, updated.id, `${user.name} updated company ${updated.name}`);
  return jsonResponse(updated);
};
