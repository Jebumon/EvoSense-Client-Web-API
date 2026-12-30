import type { Context } from 'hono';
import { getUserByEmail, getUserById, saveUser } from '../repositories/userRepository';
import { jsonResponse } from '../utils/response';
import { hashPassword, isPublishedPassword, needsRehash, verifyPassword } from '../utils/crypto';
import type { D1Like, UserRecord } from '../types';
import { recordAuditEvent } from './auditService';
import { savePayloadRow } from './payloadRows';
import { clientIp, endSession, endUserSessions, recordSignIn, sessionUserOf, storeSession, touchSession } from './presenceService';
import { attemptSucceeded, takeAttempt } from './signInLimiter';
import { createSessionExpiresAt, getUser, tokenFrom } from './sessionService';

export const MIN_PASSWORD_LENGTH = 8;

/** 429 answer for too many wrong passwords, or null when this attempt may go ahead (it is then counted). */
function tooManyAttempts(email: string, ip: string | null): Response | null {
  const seconds = takeAttempt(email, ip);
  if (!seconds) return null;
  const minutes = Math.ceil(seconds / 60);
  const response = jsonResponse({ error: `Too many wrong passwords. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`, code: 'too_many_attempts' }, 429);
  response.headers.set('Retry-After', String(seconds));
  return response;
}

export const login = async (c: Context, email: string, password: string) => {
  const ip = clientIp(c);
  const db = c.env?.DB as D1Like | undefined;
  const found = getUserByEmail(email);
  const refused = tooManyAttempts(email, ip);
  if (refused) {
    await recordSignIn(c, { email, user: found, reason: 'Too many attempts' });
    return refused;
  }
  const correct = await verifyPassword(password, found?.passwordHash);
  // Checking takes a moment: the account may have been changed or deleted meanwhile.
  const user = found && getUserById(found.id);
  if (!found || !user || !correct || user.passwordHash !== found.passwordHash) {
    await recordSignIn(c, { email, user: found, reason: found ? 'Wrong password' : 'Unknown email' });
    return jsonResponse({ error: 'Invalid email or password' }, 401);
  }
  attemptSucceeded(email, ip);
  if (user.status !== 'active') {
    await recordSignIn(c, { email, user, reason: `Account ${user.status}` });
    return jsonResponse({ error: 'User account is not active' }, 403);
  }

  // Published demo passwords stay recognisable, so that they can be switched off at a later start.
  if (needsRehash(user.passwordHash) && !isPublishedPassword(password)) await setPassword(db, user, password);

  const token = `token-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const authUser = sessionUserOf(getUserById(user.id) ?? user);
  const expiresAt = createSessionExpiresAt();
  await storeSession(db, token, authUser, expiresAt);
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
  const passwordHash = await hashPassword(password);
  // Hashing takes a moment: build on the account as it is now, and don't bring back a deleted one.
  const latest = getUserById(user.id);
  if (!latest || latest.passwordHash !== user.passwordHash) return false;
  const updated: UserRecord = { ...latest, passwordHash };
  if (db && !(await savePayloadRow(db, 'users', updated.id, updated))) return false;
  saveUser(updated);
  return true;
}

/** What is wrong with a new password, or null when it is fine. */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) return `The new password must have at least ${MIN_PASSWORD_LENGTH} characters`;
  if (isPublishedPassword(password)) return 'This password is publicly known. Choose another one';
  return password.length > 200 ? 'The new password is too long' : null;
}

/** PUT /api/auth/password { currentPassword, newPassword } — any user changes their own; their other sessions end. */
export const changeOwnPassword = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  const body = await c.req.json<{ currentPassword?: unknown; newPassword?: unknown }>().catch(() => null);
  const record = getUserById(user.id);
  if (!record) return jsonResponse({ error: 'User not found' }, 404);
  if (typeof body?.currentPassword !== 'string') return jsonResponse({ error: 'Your current password is not correct' }, 400);
  const ip = clientIp(c);
  const refused = tooManyAttempts(record.email, ip);
  if (refused) return refused;
  if (!(await verifyPassword(body.currentPassword, record.passwordHash))) return jsonResponse({ error: 'Your current password is not correct' }, 400);
  attemptSucceeded(record.email, ip);
  const problem = passwordProblem(body.newPassword);
  if (problem) return jsonResponse({ error: problem }, 400);
  if (body.newPassword === body.currentPassword) return jsonResponse({ error: 'Choose a password different from the current one' }, 400);

  const db = c.env?.DB as D1Like | undefined;
  if (!(await setPassword(db, record, body.newPassword as string))) return jsonResponse({ error: 'The database did not save the new password' }, 503);
  await endUserSessions(db, user.id, 'password_changed', tokenFrom(c));
  await recordAuditEvent(c, user, 'update', 'user', user.id, user.tenantId, `${user.name} changed their own password`);
  return jsonResponse({ ok: true });
};
