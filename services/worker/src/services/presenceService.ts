import type { Context } from 'hono';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { AuthUser, SignInRecord, SystemSession } from '@evosensefleet/shared';
import type { D1Like, UserRecord } from '../types';
import { sessions } from '../repositories/authRepository';
import { getUsers } from '../repositories/userRepository';
import type { Page } from '../utils/paging';
import { getAccessibleCompanyIds } from './companyService';
import { ensureFeatureTables, featureAll, featureRun } from './featureStore';
import { effectiveSessionPermissions, sanitizePermissions } from './permissionService';
import { SESSION_TTL_MS, isSessionExpired, revokedTokens, tokenFrom } from './sessionService';
import { canManageUser } from './superUserService';

/**
 * Who is online. The web app calls the server at least every 30 seconds while it is open (browsers slow
 * that to once a minute in a background tab), so a user heard from within this window is online.
 */
const ONLINE_WINDOW_MS = 3 * 60_000;

type Activity = { ip: string | null; userAgent: string | null; onlineSince: number; lastSeen: number };
/** By session id. In memory only: nothing is written per request. */
const activity = new Map<string, Activity>();

/** Names a session without giving away its token. */
export const sessionId = (token: string) => bytesToHex(sha256(token)).slice(0, 24);

export const isLocalAddress = (ip: string) => /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd])/i.test(ip);

/**
 * The caller's address. Proxy headers are believed only when the request came from our own proxy (a local
 * address), since anyone can send them. Behind a CDN, name its header in CLIENT_IP_HEADER.
 */
export function clientIp(c: Context): string | null {
  const clean = (value: string | null | undefined) => (value ?? '').trim().replace(/^::ffff:/i, '').slice(0, 45) || null;
  const peer = clean((c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress);
  if (!peer || !isLocalAddress(peer)) return peer;
  const custom = process.env.CLIENT_IP_HEADER;
  return (
    (custom ? clean(c.req.header(custom)) : null) ??
    clean(c.req.header('x-real-ip')) ??
    clean(c.req.header('x-forwarded-for')?.split(',').pop()) ??
    peer
  );
}

const userAgentOf = (c: Context) => (c.req.header('user-agent') ?? '').slice(0, 255) || null;

/** Different people heard from in the last few minutes. */
export function onlineUserCount(now = Date.now()): number {
  const ids = new Set<string>();
  for (const [token, { user }] of sessions) {
    const seen = activity.get(sessionId(token));
    if (seen && now - seen.lastSeen <= ONLINE_WINDOW_MS) ids.add(user.id);
  }
  return ids.size;
}

/** Notes that this session is active. Called for every signed-in request. */
export function touchSession(c: Context, token = tokenFrom(c), now = Date.now()): void {
  if (!token || !sessions.has(token)) return;
  const id = sessionId(token);
  const before = activity.get(id);
  activity.set(id, {
    ip: clientIp(c) ?? before?.ip ?? null,
    userAgent: userAgentOf(c) ?? before?.userAgent ?? null,
    onlineSince: before && now - before.lastSeen <= ONLINE_WINDOW_MS ? before.onlineSince : now,
    lastSeen: now,
  });
}

/** Sessions the viewer may see: their companies' users; only Super Users see Super Users. Online first. */
export function listSessions(viewer: AuthUser, currentToken: string, now = Date.now()): SystemSession[] {
  const scope = getAccessibleCompanyIds(viewer);
  const list: SystemSession[] = [];
  const live = new Set<string>();
  for (const [token, session] of sessions) {
    if (isSessionExpired(session.expiresAt)) continue;
    const id = sessionId(token);
    live.add(id);
    const { user } = session;
    if (!scope.has(user.tenantId) || (user.role === 'super_user' && viewer.role !== 'super_user')) continue;
    const seen = activity.get(id);
    const online = !!seen && now - seen.lastSeen <= ONLINE_WINDOW_MS;
    list.push({
      id,
      user: { id: user.id, name: user.name, email: user.email, role: user.role, tenantId: user.tenantId },
      online,
      onlineSince: online ? new Date(seen.onlineSince).toISOString() : null,
      lastSeenAt: seen ? new Date(seen.lastSeen).toISOString() : null,
      signedInAt: new Date(Date.parse(session.expiresAt) - SESSION_TTL_MS).toISOString(),
      ipAddress: seen?.ip ?? null,
      userAgent: seen?.userAgent ?? null,
      current: token === currentToken,
      canSignOut: canManageUser(viewer, user),
    });
  }
  for (const id of activity.keys()) if (!live.has(id)) activity.delete(id);
  return list.sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? '') || a.user.name.localeCompare(b.user.name));
}

export const findSessionToken = (id: string) => Array.from(sessions.keys()).find((token) => sessionId(token) === id);

/** Saves one session row (not the whole app state). */
export async function storeSession(db: D1Like | undefined, token: string, user: AuthUser, expiresAt: string): Promise<void> {
  sessions.set(token, { user, expiresAt });
  if (db) await featureRun(db, 'REPLACE INTO sessions (token, payload, expires_at) VALUES (?, ?, ?)', token, JSON.stringify(user), expiresAt);
}

/** Ends a session for good, here and in the database. */
export async function endSession(db: D1Like | undefined, token: string, reason: NonNullable<SignInRecord['endReason']>): Promise<void> {
  // Remembered so that a request already reloading sessions cannot bring this one back.
  revokedTokens.add(token);
  sessions.delete(token);
  activity.delete(sessionId(token));
  if (!db) return;
  await featureRun(db, 'DELETE FROM sessions WHERE token = ?', token);
  if (await ensureFeatureTables(db)) {
    await featureRun(db, 'UPDATE fleet_sign_ins SET ended_at = ?, end_reason = ? WHERE session_id = ? AND ended_at IS NULL', new Date().toISOString(), reason, sessionId(token));
  }
}

export async function endUserSessions(db: D1Like | undefined, userId: string, reason: NonNullable<SignInRecord['endReason']>, exceptToken?: string): Promise<number> {
  const tokens = Array.from(sessions).filter(([token, s]) => s.user.id === userId && token !== exceptToken).map(([token]) => token);
  for (const token of tokens) await endSession(db, token, reason);
  return tokens.length;
}

/** What a session holds about its user. */
export function sessionUserOf(user: UserRecord): AuthUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    tenantId: user.tenantId,
    status: user.status,
    createdAt: user.createdAt,
    permissions: effectiveSessionPermissions(user),
    explicitPermissions: sanitizePermissions(user.permissions, user.role),
  };
}

/** Applies a changed account to its open sessions at once; an account that is no longer active is signed out. */
export async function refreshUserSessions(db: D1Like | undefined, user: UserRecord): Promise<void> {
  if (user.status !== 'active') {
    await endUserSessions(db, user.id, 'account_changed');
    return;
  }
  for (const [token, session] of Array.from(sessions)) {
    if (session.user.id === user.id) await storeSession(db, token, sessionUserOf(user), session.expiresAt);
  }
}

// ---- sign-in history ----

/** At most this many failed attempts are stored per minute, so guessing passwords can't fill the database. */
const MAX_FAILED_PER_MINUTE = 60;
let failedMinute = 0;
let failedCount = 0;

export async function recordSignIn(c: Context, attempt: { email: string; user?: UserRecord; token?: string; reason?: string }): Promise<void> {
  const db = c.env?.DB as D1Like | undefined;
  if (!db) return;
  if (!attempt.token) {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== failedMinute) [failedMinute, failedCount] = [minute, 0];
    if (++failedCount > MAX_FAILED_PER_MINUTE) return;
  }
  try {
    if (!(await ensureFeatureTables(db))) return;
    await featureRun(
      db,
      'INSERT INTO fleet_sign_ins (email, user_id, tenant_id, ok, reason, ip_address, user_agent, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      String(attempt.email).slice(0, 190),
      attempt.user?.id ?? null,
      attempt.user?.tenantId ?? null,
      attempt.token ? 1 : 0,
      attempt.reason ?? null,
      clientIp(c),
      userAgentOf(c),
      attempt.token ? sessionId(attempt.token) : null,
      new Date().toISOString(),
    );
  } catch (err) {
    console.error('[sign-ins] not stored:', err instanceof Error ? err.message : err);
  }
}

/** Newest first. Anyone but a Super User sees only their companies' users, and no Super Users. */
export async function listSignIns(db: D1Like, viewer: AuthUser, page: Page): Promise<SignInRecord[]> {
  if (!(await ensureFeatureTables(db))) return [];
  const args: string[] = [];
  let where = '';
  if (viewer.role !== 'super_user') {
    const scope = Array.from(getAccessibleCompanyIds(viewer));
    const hidden = getUsers().filter((u) => u.role === 'super_user').map((u) => u.id);
    if (scope.length === 0) return [];
    where = `WHERE tenant_id IN (${scope.map(() => '?').join(', ')})${hidden.length ? ` AND user_id NOT IN (${hidden.map(() => '?').join(', ')})` : ''}`;
    args.push(...scope, ...hidden);
  }
  const rows = await featureAll<{
    id: number; email: string; user_id: string | null; tenant_id: string | null; ok: number; reason: string | null;
    ip_address: string | null; user_agent: string | null; created_at: string; ended_at: string | null; end_reason: SignInRecord['endReason'];
  }>(db, `SELECT * FROM fleet_sign_ins ${where} ORDER BY id DESC LIMIT ${Math.floor(page.limit)} OFFSET ${Math.floor(page.offset)}`, ...args);
  return rows.map((r) => ({
    id: Number(r.id), email: r.email, userId: r.user_id, tenantId: r.tenant_id, ok: Number(r.ok) === 1, reason: r.reason,
    ipAddress: r.ip_address, userAgent: r.user_agent, createdAt: r.created_at, endedAt: r.ended_at, endReason: r.end_reason,
  }));
}
