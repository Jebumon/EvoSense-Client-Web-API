import type { Context } from 'hono';
import { getUserByEmail, getUserById, saveUser } from '../repositories/userRepository';
import { jsonResponse } from '../utils/response';
import { hashPassword, verifyPassword } from '../utils/crypto';
import type { D1Like, UserRecord } from '../types';
import { recordAuditEvent } from './auditService';
import { savePayloadRow } from './payloadRows';
import { endSession, endUserSessions, recordSignIn, sessionUserOf, storeSession, touchSession } from './presenceService';
import { createSessionExpiresAt, getUser, tokenFrom } from './sessionService';

export const MIN_PASSWORD_LENGTH = 8;

export const login = async (c: Context, email: string, password: string) => {
  const user = getUserByEmail(email);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    await recordSignIn(c, { email, user, reason: user ? 'Wrong password' : 'Unknown email' });
    return jsonResponse({ error: 'Invalid email or password' }, 401);
  }
  if (user.status !== 'active') {
    await recordSignIn(c, { email, user, reason: `Account ${user.status}` });
    return jsonResponse({ error: 'User account is not active' }, 403);
  }

  const token = `token-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const authUser = sessionUserOf(user);
  const expiresAt = createSessionExpiresAt();
  await storeSession(c.env?.DB as D1Like | undefined, token, authUser, expiresAt);
  touchSession(c, token);
  await recordSignIn(c, { email, user, token });

  return jsonResponse({ token, user: authUser, expiresAt });
};

export const getUserFromContext = async (c: Context) => {
  const user = getUser(c as any);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);

  return jsonResponse(user);
};

export const logout = async (c: Context) => {
  const token = tokenFrom(c);
  if (token && getUser(c)) await endSession(c.env?.DB as D1Like | undefined, token, 'signed_out');
  return jsonResponse({ ok: true });
};

/** Stores a new password. False when the database did not keep it. */
export async function setPassword(db: D1Like | undefined, user: UserRecord, password: string): Promise<boolean> {
  const updated: UserRecord = { ...user, passwordHash: hashPassword(password) };
  if (db && !(await savePayloadRow(db, 'users', updated.id, updated))) return false;
  saveUser(updated);
  return true;
}

/** What is wrong with a new password, or null when it is fine. */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) return `The new password must have at least ${MIN_PASSWORD_LENGTH} characters`;
  return password.length > 200 ? 'The new password is too long' : null;
}

/** PUT /api/auth/password { currentPassword, newPassword } — any user changes their own; their other sessions end. */
export const changeOwnPassword = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const body = await c.req.json<{ currentPassword?: unknown; newPassword?: unknown }>().catch(() => null);
  const record = getUserById(user.id);
  if (!record) return jsonResponse({ error: 'User not found' }, 404);
  if (typeof body?.currentPassword !== 'string' || !verifyPassword(body.currentPassword, record.passwordHash)) {
    return jsonResponse({ error: 'Your current password is not correct' }, 400);
  }
  const problem = passwordProblem(body.newPassword);
  if (problem) return jsonResponse({ error: problem }, 400);
  if (body.newPassword === body.currentPassword) return jsonResponse({ error: 'Choose a password different from the current one' }, 400);

  const db = c.env?.DB as D1Like | undefined;
  if (!(await setPassword(db, record, body.newPassword as string))) return jsonResponse({ error: 'The database did not save the new password' }, 503);
  await endUserSessions(db, user.id, 'password_changed', tokenFrom(c));
  await recordAuditEvent(c, user, 'update', 'user', user.id, user.tenantId, `${user.name} changed their own password`);
  return jsonResponse({ ok: true });
};
