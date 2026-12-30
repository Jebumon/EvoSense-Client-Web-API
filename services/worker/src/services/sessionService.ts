import type { Context } from 'hono';
import { sessions } from '../repositories/authRepository';
import type { AuthUser } from '@evosensefleet/shared';
import { jsonResponse } from '../utils/response';

export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/** Tokens signed out since the server started; see endSession in presenceService. */
export const revokedTokens = new Set<string>();

export const tokenFrom = (c: Context) => (c.req.header('Authorization') || '').replace('Bearer ', '').trim();

export function createSessionExpiresAt(): string {
  return new Date(Date.now() + SESSION_TTL_MS).toISOString();
}

export function isSessionExpired(expiresAt: string): boolean {
  return new Date(expiresAt).getTime() <= Date.now();
}

export function cleanupExpiredSessions() {
  for (const [token, session] of Array.from(sessions.entries())) {
    if (isSessionExpired(session.expiresAt)) {
      sessions.delete(token);
    }
  }
}

export function getUser(c: Context): AuthUser | null {
  const token = tokenFrom(c);
  if (!token || revokedTokens.has(token)) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (isSessionExpired(session.expiresAt)) {
    sessions.delete(token);
    return null;
  }
  return session.user;
}

export function setSession(token: string, user: AuthUser, expiresAt: string) {
  sessions.set(token, { user, expiresAt });
}

export function clearSession(token: string) {
  sessions.delete(token);
}
