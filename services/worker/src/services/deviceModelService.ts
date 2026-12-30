import type { AuthUser, DeviceModel, DeviceModelInput, RefusedDevice, UserPermission } from '@evosensefleet/shared';
import type { D1Like, DeviceRecord, UserRecord } from '../types';
import { getUsers, saveUser } from '../repositories/userRepository';
import { inScope } from './companyService';
import { ensureFeatureTables, featureAll, featureFirst, featureRun, parseJson } from './featureStore';
import { savePayloadRow } from './payloadRows';
import { refreshUserSessions } from './presenceService';
import { getTrackerSchema } from './trackerDeviceService';

/**
 * Device models: the kinds of tracker this system knows. The tracker server reads them from one row in its own
 * database (`device_model_rules`) and, when "only accept listed models" is on, turns other trackers away.
 */
const PARENT_COMPANY_ID = 'company-parent';
const ENFORCE = 'accept_only_listed_models';
const SYNC_MS = 60_000;
/** The tracker database keeps only this much of a reported model name. */
const STORED_MODEL_LENGTH = 10;

type StoredModel = Omit<DeviceModel, 'imageUrl'> & { imageId: string | null };
export type ModelList = { models: StoredModel[]; enforce: boolean };

export const publicModel = ({ imageId, ...model }: StoredModel): DeviceModel => ({ ...model, imageUrl: imageId ? `/api/device-models/images/${imageId}` : null });

export const canSeeModel = (user: AuthUser, model: StoredModel) => model.tenantId === PARENT_COMPANY_ID || inScope(user, model.tenantId);
export const canChangeModel = (user: AuthUser, model: StoredModel) => inScope(user, model.tenantId);

/** All models and the switch, or null when the database did not answer (never taken for an empty list). */
export async function loadModels(db: D1Like): Promise<ModelList | null> {
  if (!(await ensureFeatureTables(db))) return null;
  const head = await featureFirst<{ total: number | string; enforce: string | null }>(
    db,
    `SELECT (SELECT COUNT(*) FROM fleet_device_models) AS total, (SELECT value FROM fleet_settings WHERE name = '${ENFORCE}') AS enforce`,
  );
  if (!head) return null;
  const rows = await featureAll<{ payload: string }>(db, 'SELECT payload FROM fleet_device_models');
  const models = rows.map((row) => parseJson<StoredModel | null>(row.payload, null)).filter((m): m is StoredModel => m !== null);
  if (models.length !== Number(head.total)) return null;
  return { models: models.sort((a, b) => a.name.localeCompare(b.name)), enforce: head.enforce === '1' };
}

export async function saveModel(db: D1Like, model: StoredModel): Promise<boolean> {
  const result = await featureRun(
    db,
    'INSERT INTO fleet_device_models (id, tenant_id, payload, updated_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE tenant_id = VALUES(tenant_id), payload = VALUES(payload), updated_at = VALUES(updated_at)',
    model.id, model.tenantId, JSON.stringify(model), model.updatedAt,
  );
  return typeof result.affectedRows === 'number';
}

export async function deleteModel(db: D1Like, id: string): Promise<boolean> {
  return typeof (await featureRun(db, 'DELETE FROM fleet_device_models WHERE id = ?', id)).affectedRows === 'number';
}

async function saveSetting(db: D1Like, name: string, value: string): Promise<boolean> {
  const result = await featureRun(db, 'INSERT INTO fleet_settings (name, value, updated_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)', name, value, new Date().toISOString());
  return typeof result.affectedRows === 'number';
}
export const saveEnforce = (db: D1Like, on: boolean) => saveSetting(db, ENFORCE, on ? '1' : '0');

/** Checks and tidies what the user typed; a string says what is wrong. Without codes or IMEI starts, the name is the code. */
export function readModelInput(body: Partial<Record<keyof DeviceModelInput, unknown>>): DeviceModelInput | string {
  const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const list = (value: unknown) => Array.from(new Set((Array.isArray(value) ? value : []).map((v) => String(v).trim().toUpperCase()).filter(Boolean)));
  const name = text(body.name, 80);
  if (!name) return 'Name is required';
  let codes = list(body.codes);
  const imeiPrefixes = list(body.imeiPrefixes);
  if (codes.length === 0 && imeiPrefixes.length === 0) codes = [name.toUpperCase()];
  if (codes.length > 20 || imeiPrefixes.length > 50) return 'Too many reported names or IMEI starts';
  const badCode = codes.find((code) => code.length > 40);
  if (badCode) return 'A reported model name can have at most 40 characters';
  const badPrefix = imeiPrefixes.find((prefix) => !/^\d{8,15}$/.test(prefix));
  if (badPrefix) return `"${badPrefix}" is not the start of an IMEI: use 8 to 15 digits`;
  return { name, manufacturer: text(body.manufacturer, 80), notes: text(body.notes, 500), active: body.active !== false, codes, imeiPrefixes };
}

/** The same rule as the tracker server's device-gate.js, for a device as stored. */
export function modelMatches(model: Pick<StoredModel, 'codes' | 'imeiPrefixes'>, device: Pick<DeviceRecord, 'imei' | 'model'>): boolean {
  const reported = (device.model ?? '').trim().toUpperCase();
  return (
    model.imeiPrefixes.some((prefix) => (device.imei ?? '').startsWith(prefix)) ||
    (reported !== '' && model.codes.some((code) => code === reported || code.slice(0, STORED_MODEL_LENGTH) === reported))
  );
}

export function unmatchedDevices(models: StoredModel[], devices: DeviceRecord[]): DeviceRecord[] {
  const active = models.filter((m) => m.active);
  return devices.filter((d) => d.imei && !active.some((m) => modelMatches(m, d)));
}

const rulesFor = ({ models, enforce }: ModelList) =>
  JSON.stringify({ enforce, models: models.filter((m) => m.active).map(({ name, codes, imeiPrefixes }) => ({ name, codes, imeiPrefixes })) });

const hasTable = async (db: D1Like, schema: string, table: string) =>
  (await featureAll(db, 'SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', schema, table)).length > 0;

/** Gives the tracker server the current rules. False when it cannot take them yet, or the models could not be read. */
export async function publishModels(db: D1Like, list?: ModelList | null): Promise<boolean> {
  const current = list ?? (await loadModels(db));
  const { schema } = await getTrackerSchema(db);
  if (!current || !schema || !(await hasTable(db, schema, 'device_model_rules'))) return false;
  const read = async () => (await featureFirst<{ payload: string }>(db, `SELECT payload FROM \`${schema}\`.device_model_rules WHERE id = 1`))?.payload;
  const rules = rulesFor(current);
  if ((await read()) === rules) return true;
  await featureRun(
    db,
    `INSERT INTO \`${schema}\`.device_model_rules (id, payload, updated_at) VALUES (1, ?, UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE payload = VALUES(payload), updated_at = VALUES(updated_at)`,
    rules,
  );
  return (await read()) === rules;
}

export function startDeviceModelSync(db: D1Like): void {
  const run = () => void publishModels(db).catch((err) => console.error('[models] not sent to the tracker server:', err instanceof Error ? err.message : err));
  run();
  setInterval(run, SYNC_MS).unref();
}

const utc = (value: unknown) => (value instanceof Date ? value : new Date(`${String(value).replace(' ', 'T')}Z`)).toISOString();

/** Trackers turned away in the last 30 days that still match nothing, newest first. */
export async function listRefused(db: D1Like, models: StoredModel[]): Promise<RefusedDevice[]> {
  const { schema } = await getTrackerSchema(db);
  if (!schema || !(await hasTable(db, schema, 'device_refusals'))) return [];
  const rows = await featureAll<{ imei: string; model: string | null; protocol: string; ip_address: string | null; first_at: unknown; last_at: unknown; attempts: number }>(
    db,
    `SELECT imei, model, protocol, ip_address, first_at, last_at, attempts FROM \`${schema}\`.device_refusals ORDER BY last_at DESC LIMIT 100`,
  );
  const active = models.filter((m) => m.active);
  return rows
    .filter((r) => !active.some((m) => modelMatches(m, { imei: r.imei, model: r.model ?? undefined })))
    .map((r) => ({ imei: r.imei, model: r.model, protocol: r.protocol, ipAddress: r.ip_address, firstAt: utc(r.first_at), lastAt: utc(r.last_at), attempts: Number(r.attempts) }));
}

const PERMISSIONS_GIVEN = 'model_permissions_given';

/**
 * Users keep an explicit list of permissions, so the new ones would reach nobody. Gives them once: managers and
 * admins what they may already do with devices, everyone else who sees devices the right to look.
 */
export async function giveModelPermissions(db: D1Like): Promise<number> {
  if (!(await ensureFeatureTables(db))) return 0;
  const head = await featureFirst<{ done: number | string }>(db, `SELECT COUNT(*) AS done FROM fleet_settings WHERE name = '${PERMISSIONS_GIVEN}'`);
  if (!head || Number(head.done) > 0 || getUsers().length === 0) return 0;
  let given = 0;
  let failed = false;
  for (const user of getUsers()) {
    // Without a list of their own they follow their role, which has the new permissions already.
    if (user.role === 'super_user' || !user.permissions?.length) continue;
    const manages = user.role === 'admin' || user.role === 'manager';
    const add = (['view', 'create', 'update', 'delete'] as const)
      .filter((action) => (action === 'view' || manages) && user.permissions.includes(`devices.${action}`))
      .map((action) => `models.${action}` as UserPermission)
      .filter((permission) => !user.permissions.includes(permission));
    if (add.length === 0) continue;
    const updated: UserRecord = { ...user, permissions: [...user.permissions, ...add] };
    if (!(await savePayloadRow(db, 'users', user.id, updated))) {
      failed = true;
      continue;
    }
    saveUser(updated);
    await refreshUserSessions(db, updated);
    given += 1;
  }
  if (!failed) await saveSetting(db, PERMISSIONS_GIVEN, '1');
  return given;
}
