import type { Context } from 'hono';
import type { D1Like } from '../types';
import { jsonResponse } from '../utils/response';
import { getUser } from '../services/sessionService';
import { countUnread, listNotifications, markRead } from '../services/notificationService';

function scope(c: Context) {
  const user = getUser(c);
  if (!user) return { error: jsonResponse({ error: 'Unauthorized' }, 401) };
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return { error: jsonResponse({ error: 'Notifications need the database' }, 503) };
  return { user, db };
}

/** GET /api/notifications?limit=50&offset=0&unread=1 — the signed-in user's notifications, newest first, with the unread count. */
export const getNotificationsController = async (c: Context) => {
  const s = scope(c);
  if ('error' in s) return s.error;
  const limit = Number(c.req.query('limit') ?? '50');
  const offset = Number(c.req.query('offset') ?? '0');
  const unreadOnly = c.req.query('unread') === '1';
  return jsonResponse({
    notifications: await listNotifications(s.db, s.user.id, Number.isFinite(limit) ? limit : 50, unreadOnly, Number.isFinite(offset) ? offset : 0),
    unreadCount: await countUnread(s.db, s.user.id),
  });
};

/** POST /api/notifications/read { ids: string[] } or { all: true } */
export const markNotificationsReadController = async (c: Context) => {
  const s = scope(c);
  if ('error' in s) return s.error;
  const body = await c.req.json<{ ids?: unknown; all?: unknown }>().catch(() => null);
  if (body?.all === true) await markRead(s.db, s.user.id, 'all');
  else if (Array.isArray(body?.ids) && body.ids.every((id) => typeof id === 'string')) await markRead(s.db, s.user.id, body.ids as string[]);
  else return jsonResponse({ error: 'Send ids (a list of notification ids) or all: true' }, 400);
  return jsonResponse({ ok: true, unreadCount: await countUnread(s.db, s.user.id) });
};
