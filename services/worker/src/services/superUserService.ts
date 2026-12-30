import type { AuthUser } from '@evosensefleet/shared';
import type { D1Like, UserRecord } from '../types';
import { getUserByEmail, getUserById, getUsers, saveUser } from '../repositories/userRepository';
import { hashPassword, isPublishedPassword } from '../utils/crypto';
import { countRows, savePayloadRow } from './payloadRows';
import { ALL_PERMISSIONS } from './permissionService';

/** Super Users always belong to the parent company, which is what lets them see every company. */
export const SUPER_USER_COMPANY_ID = 'company-parent';

/**
 * Whether `actor` may change, delete, sign out or set the password of `target`. Only matters for Super
 * Users: they answer to themselves and to whoever made them one, directly or further up; never to a
 * Super User they created, and never to other roles.
 */
export function canManageUser(actor: Pick<AuthUser, 'id' | 'role'>, target: Pick<AuthUser, 'id' | 'role'>): boolean {
  if (target.role !== 'super_user') return true;
  if (actor.role !== 'super_user') return false;
  if (actor.id === target.id) return true;
  const visited = new Set<string>();
  let above = getUserById(target.id)?.superUserBy;
  while (above && !visited.has(above)) {
    if (above === actor.id) return true;
    visited.add(above);
    above = getUserById(above)?.superUserBy;
  }
  return false;
}

/** True when nobody else could take over: this is the only active Super User. */
export function isLastSuperUser(userId: string): boolean {
  return !getUsers().some((u) => u.id !== userId && u.role === 'super_user' && u.status === 'active');
}

/** A Super User is going away (deleted, or given another role): those they made now answer to the one above. */
export async function handOverSuperUsers(db: D1Like | undefined, leaving: UserRecord): Promise<void> {
  for (const user of getUsers()) {
    if (user.superUserBy !== leaving.id || user.id === leaving.id) continue;
    const updated: UserRecord = { ...user, superUserBy: leaving.superUserBy };
    saveUser(updated);
    if (db) await savePayloadRow(db, 'users', updated.id, updated);
  }
}

/**
 * Creates the first Super User from SUPER_USER_EMAIL and SUPER_USER_PASSWORD at server start. Does nothing
 * once any Super User exists, so a deleted account does not come back and a changed password stays changed.
 */
export async function ensureFirstSuperUser(db: D1Like, env: Record<string, string | undefined> = process.env): Promise<'created' | 'promoted' | 'skipped' | 'failed'> {
  const all = getUsers();
  if (all.some((u) => u.role === 'super_user')) return 'skipped';
  // No users: either a new database, or they could not be read.
  if (all.length === 0 && (await countRows(db, 'users')) !== 0) return 'skipped';
  const email = env.SUPER_USER_EMAIL?.trim();
  const password = env.SUPER_USER_PASSWORD;
  if (!email || !password) return 'skipped';
  if (password.length < 8 || isPublishedPassword(password)) {
    console.warn('[super-user] SUPER_USER_PASSWORD must have at least 8 characters and not be a published demo password; no Super User created');
    return 'failed';
  }
  const existing = getUserByEmail(email) ?? all.find((u) => u.email.toLowerCase() === email.toLowerCase());
  const user: UserRecord = {
    ...(existing ?? { id: `u-${Date.now()}`, name: env.SUPER_USER_NAME?.trim() || 'Super User', email, phone: '', createdAt: new Date().toISOString() }),
    role: 'super_user',
    status: 'active',
    tenantId: SUPER_USER_COMPANY_ID,
    permissions: [...ALL_PERMISSIONS],
    passwordHash: await hashPassword(password),
  };
  if (!(await savePayloadRow(db, 'users', user.id, user))) {
    console.error('[super-user] the database did not save the first Super User');
    return 'failed';
  }
  saveUser(user);
  console.log(`[super-user] first Super User ${existing ? 'promoted from an existing account' : 'created'}; change its password after signing in`);
  return existing ? 'promoted' : 'created';
}
