import type { Context } from 'hono';
import type { AuthUser, DeviceModelsPage, UserPermission } from '@evosensefleet/shared';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { recordAuditEvent } from '../services/auditService';
import { inScope, isParentUser } from '../services/companyService';
import { getDevicesFromDb } from '../services/dbReadService';
import {
  canChangeModel, canSeeModel, deleteModel, listRefused, loadModels, modelMatches, publicModel, publishModels, readModelInput, saveEnforce, saveModel, unmatchedDevices,
  type ModelList,
} from '../services/deviceModelService';
import { loadImage, readImage, removeImage, saveImage } from '../services/imageStore';
import { hasPermission } from '../services/permissionService';
import { getUser } from '../services/sessionService';

const NOT_SAVED = 'The database did not save this. Try again.';

async function scope(c: Context, permission: UserPermission): Promise<{ user: AuthUser; db: D1Like; list: ModelList } | Response> {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, permission)) return jsonResponse({ error: `Forbidden: missing ${permission} permission` }, 403);
  const db = c.env?.DB as D1Like | undefined;
  const list = db ? await loadModels(db) : null;
  if (!db || !list) return jsonResponse({ error: 'The database did not answer. Try again in a moment.' }, 503);
  return { user, db, list };
}

/**
 * While only listed models are accepted, a change that would cut off devices needs `?confirm=1`; this answers
 * how many. Null when the change may go ahead.
 */
async function wouldCutOff(c: Context, db: D1Like, before: ModelList, after: ModelList): Promise<Response | null> {
  if (!after.enforce) return null;
  if (!after.models.some((m) => m.active)) {
    return jsonResponse({ error: before.enforce ? 'This is the last active model. First switch off "Only accept listed models".' : 'Add at least one active device model first.' }, 409);
  }
  if (c.req.query('confirm') === '1') return null;
  const devices = await getDevicesFromDb(db);
  const already = new Set(before.enforce ? unmatchedDevices(before.models, devices).map((d) => d.id) : []);
  const count = unmatchedDevices(after.models, devices).filter((d) => !already.has(d.id)).length;
  if (count === 0) return null;
  const error = `${count} known ${count === 1 ? 'device matches' : 'devices match'} no active model and would no longer be accepted.`;
  return jsonResponse({ error, code: 'would_cut_off', count }, 409);
}

/** GET /api/device-models */
export const getDeviceModelsController = async (c: Context) => {
  const s = await scope(c, 'models.view');
  if (s instanceof Response) return s;
  const { user, db, list } = s;
  const devices = (await getDevicesFromDb(db)).filter((d) => inScope(user, d.tenantId));
  const canUpdate = hasPermission(user, 'models.update');
  const page: DeviceModelsPage = {
    models: list.models.filter((m) => canSeeModel(user, m)).map((m) => ({ ...publicModel(m), deviceCount: devices.filter((d) => modelMatches(m, d)).length, canEdit: canChangeModel(user, m) })),
    enforce: list.enforce,
    canEnforce: isParentUser(user) && canUpdate,
    trackerReady: await publishModels(db, list),
    unmatched: unmatchedDevices(list.models, devices).slice(0, 200).map((d) => ({ id: d.id, name: d.name, imei: d.imei!, model: d.model ?? null })),
    // Refused trackers belong to no company yet.
    refused: isParentUser(user) ? await listRefused(db, list.models) : [],
  };
  return jsonResponse(page);
};

/** POST /api/device-models { name, manufacturer?, notes?, active?, codes?, imeiPrefixes? } */
export const createDeviceModelController = async (c: Context) => {
  const s = await scope(c, 'models.create');
  if (s instanceof Response) return s;
  const { user, db, list } = s;
  const input = readModelInput((await c.req.json().catch(() => null)) ?? {});
  if (typeof input === 'string') return jsonResponse({ error: input }, 400);
  if (list.models.some((m) => canSeeModel(user, m) && m.name.toLowerCase() === input.name.toLowerCase())) return jsonResponse({ error: 'There is already a model with this name' }, 409);
  const now = new Date().toISOString();
  const model = { ...input, id: `model-${crypto.randomUUID()}`, tenantId: user.tenantId, imageId: null, createdAt: now, updatedAt: now };
  if (!(await saveModel(db, model))) return jsonResponse({ error: NOT_SAVED }, 503);
  await publishModels(db);
  await recordAuditEvent(c, user, 'create', 'model', model.id, model.tenantId, `${user.name} created device model ${model.name}`);
  return jsonResponse(publicModel(model), 201);
};

/** PUT /api/device-models/:id — the same fields, all of them. */
export const updateDeviceModelController = async (c: Context) => {
  const s = await scope(c, 'models.update');
  if (s instanceof Response) return s;
  const { user, db, list } = s;
  const model = list.models.find((m) => m.id === c.req.param('id') && canSeeModel(user, m));
  if (!model) return jsonResponse({ error: 'Device model not found' }, 404);
  if (!canChangeModel(user, model)) return jsonResponse({ error: 'This model belongs to another company' }, 403);
  const input = readModelInput((await c.req.json().catch(() => null)) ?? {});
  if (typeof input === 'string') return jsonResponse({ error: input }, 400);
  if (list.models.some((m) => m.id !== model.id && canSeeModel(user, m) && m.name.toLowerCase() === input.name.toLowerCase())) return jsonResponse({ error: 'There is already a model with this name' }, 409);
  const updated = { ...model, ...input, updatedAt: new Date().toISOString() };
  const stop = await wouldCutOff(c, db, list, { ...list, models: list.models.map((m) => (m.id === model.id ? updated : m)) });
  if (stop) return stop;
  if (!(await saveModel(db, updated))) return jsonResponse({ error: NOT_SAVED }, 503);
  await publishModels(db);
  await recordAuditEvent(c, user, 'update', 'model', model.id, model.tenantId, `${user.name} updated device model ${updated.name}`);
  return jsonResponse(publicModel(updated));
};

/** DELETE /api/device-models/:id */
export const deleteDeviceModelController = async (c: Context) => {
  const s = await scope(c, 'models.delete');
  if (s instanceof Response) return s;
  const { user, db, list } = s;
  const model = list.models.find((m) => m.id === c.req.param('id') && canSeeModel(user, m));
  if (!model) return jsonResponse({ error: 'Device model not found' }, 404);
  if (!canChangeModel(user, model)) return jsonResponse({ error: 'This model belongs to another company' }, 403);
  const stop = await wouldCutOff(c, db, list, { ...list, models: list.models.filter((m) => m.id !== model.id) });
  if (stop) return stop;
  if (!(await deleteModel(db, model.id))) return jsonResponse({ error: NOT_SAVED }, 503);
  if (model.imageId) await removeImage(db, model.imageId);
  await publishModels(db);
  await recordAuditEvent(c, user, 'delete', 'model', model.id, model.tenantId, `${user.name} deleted device model ${model.name}`);
  return jsonResponse({ ok: true });
};

/** PUT /api/device-models/:id/image { image: data URL, or null to remove it } */
export const setDeviceModelImageController = async (c: Context) => {
  const s = await scope(c, 'models.view');
  if (s instanceof Response) return s;
  const { user, db, list } = s;
  // Whoever may create a model may also give it its first picture.
  const model = list.models.find((m) => m.id === c.req.param('id') && canSeeModel(user, m));
  if (!model) return jsonResponse({ error: 'Device model not found' }, 404);
  if (!canChangeModel(user, model) || !(hasPermission(user, 'models.update') || (hasPermission(user, 'models.create') && !model.imageId))) {
    return jsonResponse({ error: 'You cannot change the picture of this model' }, 403);
  }
  const body = await c.req.json<{ image?: unknown }>().catch(() => null);
  let imageId: string | null = null;
  if (body?.image !== null) {
    const image = readImage(body?.image);
    if (typeof image === 'string') return jsonResponse({ error: image }, 400);
    imageId = await saveImage(db, image);
    if (!imageId) return jsonResponse({ error: NOT_SAVED }, 503);
  }
  const updated = { ...model, imageId, updatedAt: new Date().toISOString() };
  if (!(await saveModel(db, updated))) return jsonResponse({ error: NOT_SAVED }, 503);
  if (model.imageId) await removeImage(db, model.imageId);
  await recordAuditEvent(c, user, 'update', 'model', model.id, model.tenantId, `${user.name} ${imageId ? 'set' : 'removed'} the picture of device model ${model.name}`);
  return jsonResponse(publicModel(updated));
};

/** GET /api/device-models/images/:id — open to all, since an <img> cannot sign in; the id cannot be guessed. */
export const getDeviceModelImageController = async (c: Context) => {
  const db = c.env?.DB as D1Like | undefined;
  const id = c.req.param('id') ?? '';
  const image = db && /^[0-9a-f-]{36}$/.test(id) ? await loadImage(db, id) : null;
  if (!image) return jsonResponse({ error: 'Picture not found' }, 404);
  return new Response(new Uint8Array(image.bytes), {
    headers: { 'Content-Type': image.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'cross-origin' },
  });
};

/** PUT /api/device-models/acceptance { enforce } — parent company only, since it is for the whole server. */
export const setModelAcceptanceController = async (c: Context) => {
  const s = await scope(c, 'models.update');
  if (s instanceof Response) return s;
  const { user, db, list } = s;
  if (!isParentUser(user)) return jsonResponse({ error: 'Only the parent company can change this' }, 403);
  const body = await c.req.json<{ enforce?: unknown }>().catch(() => null);
  if (typeof body?.enforce !== 'boolean') return jsonResponse({ error: 'enforce must be true or false' }, 400);
  const next = { ...list, enforce: body.enforce };
  const stop = await wouldCutOff(c, db, list, next);
  if (stop) return stop;
  if (!(await saveEnforce(db, body.enforce))) return jsonResponse({ error: NOT_SAVED }, 503);
  const trackerReady = await publishModels(db);
  await recordAuditEvent(c, user, 'update', 'model', 'acceptance', user.tenantId, `${user.name} switched "Only accept listed models" ${body.enforce ? 'on' : 'off'}`);
  return jsonResponse({ enforce: body.enforce, trackerReady });
};
