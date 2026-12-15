import type { Context } from 'hono';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { getUser } from '../services/sessionService';
import { isExpoPushToken, registerPushToken, removePushToken } from '../services/pushService';

/** POST /api/push-tokens { token, platform } — the phone registers its Expo push token after sign-in. */
export const registerPushTokenController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Push needs the database' }, 503);
  const body = await c.req.json<{ token?: unknown; platform?: unknown }>().catch(() => null);
  if (!isExpoPushToken(body?.token)) return jsonResponse({ error: 'Send a valid Expo push token' }, 400);
  const platform = typeof body?.platform === 'string' ? body.platform : 'unknown';
  const ok = await registerPushToken(db, user.id, body.token, platform);
  return jsonResponse({ ok }, ok ? 200 : 503);
};

/** DELETE /api/push-tokens { token } — the phone removes its token on sign-out. */
export const removePushTokenController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return jsonResponse({ error: 'Push needs the database' }, 503);
  const body = await c.req.json<{ token?: unknown }>().catch(() => null);
  if (!isExpoPushToken(body?.token)) return jsonResponse({ error: 'Send a valid Expo push token' }, 400);
  await removePushToken(db, user.id, body.token);
  return jsonResponse({ ok: true });
};
