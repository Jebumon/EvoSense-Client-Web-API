import type { D1Like, UserRecord } from '../types';
import { getUserById, getUsers, saveUser } from '../repositories/userRepository';
import { storesPublishedPassword, wrapOldHash } from '../utils/crypto';
import { savePayloadRow } from './payloadRows';
import { endUserSessions } from './presenceService';

const DEMO_EMAILS = ['admin@evosensefleet.com', 'manager@evosensefleet.com', 'operator@evosensefleet.com'];
/** Not a hash of anything, so no password matches. */
const NO_PASSWORD = 'disabled';

/**
 * The demo accounts' passwords were published in this code. Any that still has one can no longer sign in
 * until a Super User sets a new password (or deletes the account). Waits until another Super User exists,
 * so that nobody is locked out of the whole system.
 */
export async function disablePublishedPasswords(db: D1Like): Promise<string[]> {
  const exposed: UserRecord[] = [];
  for (const user of getUsers()) {
    if (DEMO_EMAILS.includes(user.email.toLowerCase()) && (await storesPublishedPassword(user.passwordHash))) exposed.push(user);
  }
  if (exposed.length === 0) return [];
  const safeSuperUser = getUsers().some((u) => u.role === 'super_user' && u.status === 'active' && !exposed.some((e) => e.id === u.id));
  if (!safeSuperUser) {
    console.warn(`[security] ${exposed.length} demo account(s) still have a published password. Create a Super User (SUPER_USER_EMAIL) and restart, or change them now.`);
    return [];
  }
  const done: string[] = [];
  for (const user of exposed) {
    const updated: UserRecord = { ...user, passwordHash: NO_PASSWORD };
    if (!(await savePayloadRow(db, 'users', user.id, updated))) continue;
    saveUser(updated);
    await endUserSessions(db, user.id, 'password_changed');
    done.push(user.id);
  }
  console.log(`[security] ${done.length} demo account(s) with a published password can no longer sign in; set a new password or delete them on the Users page`);
  return done;
}

/** Strengthens stored passwords of the old kind, one at a time while the server is already running. */
export async function upgradeOldPasswords(db: D1Like): Promise<number> {
  let upgraded = 0;
  const rows = await db.prepare('SELECT id, payload, updated_at FROM users').bind().all<{ id: string; payload: string; updated_at: string }>();
  for (const row of rows) {
    try {
      const user = JSON.parse(row.payload) as UserRecord;
      const wrapped = await wrapOldHash(user.passwordHash);
      if (!wrapped) continue;
      // Only if nobody changed or deleted the user in the meantime.
      const result = (await db
        .prepare('UPDATE users SET payload = ?, updated_at = ? WHERE id = ? AND updated_at = ?')
        .bind(JSON.stringify({ ...user, passwordHash: wrapped }), new Date().toISOString(), row.id, row.updated_at)
        .run()) as { affectedRows?: number } | undefined;
      if (!result?.affectedRows) continue;
      upgraded += 1;
      const current = getUserById(user.id);
      if (current && current.passwordHash === user.passwordHash) saveUser({ ...current, passwordHash: wrapped });
    } catch (err) {
      console.error(`[security] password of user ${row.id} not strengthened:`, err instanceof Error ? err.message : err);
    }
  }
  if (upgraded) console.log(`[security] strengthened the stored passwords of ${upgraded} user(s)`);
  return upgraded;
}
