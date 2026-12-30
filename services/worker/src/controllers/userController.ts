import type { Context } from 'hono';
import type { AuthUser } from '@evosensefleet/shared';
import type { UserRecord } from '../types';
import { jsonResponse } from '../utils/response';
import { getUser } from '../services/sessionService';
import { hasPermission, sanitizePermissions } from '../services/permissionService';
import { getUsers, saveUser, deleteUser, getUserById, getUserByEmail } from '../repositories/userRepository';
import { getCompanyById } from '../repositories/companyRepository';
import { clearAttempts } from '../services/signInLimiter';
import { hashPassword } from '../utils/crypto';
import { recordAuditEvent } from '../services/auditService';
import { canAccessCompany, filterUsersFor, inScope } from '../services/companyService';
import { deletePayloadRow, savePayloadRow } from '../services/payloadRows';
import type { D1Like } from '../types';
import { endUserSessions, refreshUserSessions } from '../services/presenceService';
import { passwordProblem, setPassword } from '../services/authService';
import { SUPER_USER_COMPANY_ID, canManageUser, handOverSuperUsers, isLastSuperUser } from '../services/superUserService';
import { validateEmail, validatePhone } from '../utils/validators';

const ROLES = ['super_user', 'admin', 'manager', 'operator', 'viewer'];

/** A user as the app may see it: never with the password hash. */
function publicUser(viewer: AuthUser, { passwordHash: _hash, ...user }: UserRecord) {
  return { ...user, canManage: canManageUser(viewer, user) };
}

export const getUsersController = (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'users.view')) return jsonResponse({ error: 'Forbidden: missing users.view permission' }, 403);

  const requestedCompanyId = c.req.query('companyId');
  return jsonResponse(filterUsersFor(user, requestedCompanyId ?? undefined).map((item) => publicUser(user, item)));
};

const NOT_SAVED = 'The database did not save this user. Try again.';

/** Writes just this user's row. */
async function storeUser(c: Context, user: UserRecord): Promise<boolean> {
  const db = c.env?.DB as D1Like | undefined;
  if (db && !(await savePayloadRow(db, 'users', user.id, user))) return false;
  saveUser(user);
  return true;
}

export const createUserController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'users.create')) return jsonResponse({ error: 'Forbidden: missing users.create permission' }, 403);

  try {
    const body = await c.req.json<{
      name?: string;
      email?: string;
      password?: string;
      role?: string;
      phone?: string;
      tenantId?: string;
      permissions?: unknown;
    }>();

    if (!body.name?.trim()) return jsonResponse({ error: 'Name is required' }, 400);
    if (!body.email || !validateEmail(body.email)) return jsonResponse({ error: 'Valid email is required' }, 400);
    const problem = passwordProblem(body.password);
    if (!body.password || problem) return jsonResponse({ error: problem }, 400);
    if (!validatePhone(body.phone)) return jsonResponse({ error: 'Invalid phone number' }, 400);
    if (!ROLES.includes(body.role || '')) return jsonResponse({ error: 'Invalid role' }, 400);
    const superUser = body.role === 'super_user';
    if (superUser && user.role !== 'super_user') return jsonResponse({ error: 'Only a Super User can create a Super User' }, 403);

    if (getUserByEmail(body.email)) return jsonResponse({ error: 'Email already in use' }, 409);

    const targetTenantId = superUser ? SUPER_USER_COMPANY_ID : body.tenantId ?? user.tenantId;
    const company = getCompanyById(targetTenantId);
    if (!company) return jsonResponse({ error: 'Target company not found' }, 404);
    if (!canAccessCompany(user, targetTenantId)) return jsonResponse({ error: 'Forbidden for target company' }, 403);

    if (Array.isArray(body.permissions) && body.permissions.length === 0) {
      return jsonResponse({ error: 'Select at least one permission for the user.' }, 400);
    }
    const granted = sanitizePermissions(body.permissions, body.role as any);
    const notYours = granted.filter((permission) => !hasPermission(user, permission));
    if (notYours.length) return jsonResponse({ error: `You cannot give permissions you do not have yourself: ${notYours.join(', ')}.` }, 403);

    const passwordHash = await hashPassword(body.password);
    // Hashing takes a moment: check again that nobody took this email meanwhile.
    if (getUserByEmail(body.email)) return jsonResponse({ error: 'Email already in use' }, 409);
    const newUser: UserRecord = {
      id: `u-${Date.now()}`,
      name: body.name.trim(),
      email: body.email,
      passwordHash,
      role: body.role as any,
      tenantId: targetTenantId,
      status: 'active',
      createdAt: new Date().toISOString(),
      phone: body.phone || '',
      permissions: granted,
      ...(superUser ? { superUserBy: user.id } : {}),
    };

    if (!(await storeUser(c, newUser))) return jsonResponse({ error: NOT_SAVED }, 503);
    await recordAuditEvent(c, user, 'create', 'user', newUser.id, newUser.tenantId, `${user.name} created user ${newUser.email}`);

    return jsonResponse({
      id: newUser.id,
      name: newUser.name,
      email: newUser.email,
      role: newUser.role,
      tenantId: newUser.tenantId,
      status: newUser.status,
      phone: newUser.phone,
      createdAt: newUser.createdAt,
      permissions: newUser.permissions,
    }, 201);
  } catch {
    return jsonResponse({ error: 'Invalid request body' }, 400);
  }
};

export const updateUserController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'users.update')) return jsonResponse({ error: 'Forbidden: missing users.update permission' }, 403);

  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'User ID is required' }, 400);
  const stored = getUserById(id);
  if (!stored) return jsonResponse({ error: 'User not found' }, 404);
  if (!inScope(user, stored.tenantId)) return jsonResponse({ error: 'Forbidden for target user' }, 403);
  if (!canManageUser(user, stored)) return jsonResponse({ error: 'You cannot change this Super User' }, 403);
  // Changed as a copy: nothing takes effect unless every check passes and the database keeps it.
  const existing: UserRecord = { ...stored };

  try {
    const body = await c.req.json<Partial<Record<string, unknown>>>();

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) return jsonResponse({ error: 'Name cannot be empty' }, 400);
      existing.name = name;
    }
    if (body.role !== undefined) {
      const role = String(body.role);
      if (!ROLES.includes(role)) return jsonResponse({ error: 'Invalid role' }, 400);
      const wasSuper = existing.role === 'super_user';
      if (role === 'super_user' && !wasSuper) {
        if (user.role !== 'super_user') return jsonResponse({ error: 'Only a Super User can make someone a Super User' }, 403);
        existing.superUserBy = user.id;
        existing.tenantId = SUPER_USER_COMPANY_ID;
      }
      existing.role = role as any;
      // Leaving Super User starts from the new role's own permissions, not from everything.
      existing.permissions = sanitizePermissions(wasSuper && role !== 'super_user' ? [] : existing.permissions, existing.role);
      if (role !== 'super_user') delete existing.superUserBy;
    }
    if (body.status !== undefined) {
      const status = String(body.status);
      if (!['active', 'inactive', 'suspended'].includes(status)) return jsonResponse({ error: 'Invalid status' }, 400);
      existing.status = status as any;
    }
    if (body.phone !== undefined) {
      const phone = String(body.phone);
      if (!validatePhone(phone)) return jsonResponse({ error: 'Invalid phone number' }, 400);
      existing.phone = phone;
    }
    if (Array.isArray(body.permissions)) {
      if (body.permissions.length === 0) return jsonResponse({ error: 'Select at least one permission for the user.' }, 400);
      const next = sanitizePermissions(body.permissions, existing.role);
      const before = new Set(sanitizePermissions(existing.permissions, existing.role));
      const notYours = next.filter((permission) => !before.has(permission) && !hasPermission(user, permission));
      if (notYours.length) return jsonResponse({ error: `You cannot give permissions you do not have yourself: ${notYours.join(', ')}.` }, 403);
      existing.permissions = next;
    }

    if (stored.role === 'super_user' && (existing.role !== 'super_user' || existing.status !== 'active') && isLastSuperUser(existing.id)) {
      return jsonResponse({ error: 'This is the only active Super User. Create another one first.' }, 409);
    }

    if (!(await storeUser(c, existing))) return jsonResponse({ error: NOT_SAVED }, 503);
    const db = c.env?.DB as D1Like | undefined;
    if (stored.role === 'super_user' && existing.role !== 'super_user') await handOverSuperUsers(db, stored);
    await refreshUserSessions(db, existing);
    await recordAuditEvent(c, user, 'update', 'user', existing.id, existing.tenantId, `${user.name} updated user ${existing.email}`);

    return jsonResponse(publicUser(user, existing));
  } catch {
    return jsonResponse({ error: 'Invalid request body' }, 400);
  }
};

/** PUT /api/users/:id/password { password } — sets someone else's password and signs them out. Needs system.manage. */
export const setUserPasswordController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'system.manage')) return jsonResponse({ error: 'Forbidden: missing system.manage permission' }, 403);
  const target = getUserById(c.req.param('id') ?? '');
  if (!target) return jsonResponse({ error: 'User not found' }, 404);
  if (!inScope(user, target.tenantId)) return jsonResponse({ error: 'Forbidden for target user' }, 403);
  if (target.id === user.id) return jsonResponse({ error: 'Use "Change my password" for your own account' }, 400);
  if (!canManageUser(user, target)) return jsonResponse({ error: 'You cannot set the password of this Super User' }, 403);
  // Signing in as someone gives their permissions, so nobody may do it for a user who can do more than they can.
  const more = sanitizePermissions(target.permissions, target.role).filter((permission) => !hasPermission(user, permission));
  if (more.length) return jsonResponse({ error: `This user has permissions you do not have: ${more.join(', ')}.` }, 403);
  const body = await c.req.json<{ password?: unknown }>().catch(() => null);
  const problem = passwordProblem(body?.password);
  if (problem) return jsonResponse({ error: problem }, 400);

  const db = c.env?.DB as D1Like | undefined;
  if (!(await setPassword(db, target, body!.password as string))) return jsonResponse({ error: NOT_SAVED }, 503);
  clearAttempts(target.email);
  await endUserSessions(db, target.id, 'password_changed');
  await recordAuditEvent(c, user, 'update', 'user', target.id, target.tenantId, `${user.name} set a new password for ${target.email}`);
  return jsonResponse({ ok: true });
};

export const deleteUserController = async (c: Context) => {
  const user = getUser(c);
  if (!user) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!hasPermission(user, 'users.delete')) return jsonResponse({ error: 'Forbidden: missing users.delete permission' }, 403);

  const id = c.req.param('id');
  if (!id) return jsonResponse({ error: 'User ID is required' }, 400);
  const existing = getUserById(id);
  if (!existing) return jsonResponse({ error: 'User not found' }, 404);
  if (!inScope(user, existing.tenantId)) return jsonResponse({ error: 'Forbidden for target user' }, 403);
  if (!canManageUser(user, existing)) return jsonResponse({ error: 'You cannot delete this Super User' }, 403);
  if (existing.id === user.id && user.role !== 'super_user') return jsonResponse({ error: 'Users cannot delete their own account' }, 400);
  if (existing.role === 'super_user' && isLastSuperUser(existing.id)) {
    return jsonResponse({ error: 'This is the only active Super User. Create another one first.' }, 409);
  }

  const db = c.env?.DB as D1Like | undefined;
  if (db) {
    // Users are reloaded from this table on every request, and saving state only adds or updates rows,
    // so the row itself has to be deleted or the user comes back.
    if (!(await deletePayloadRow(db, 'users', id))) {
      console.error(`[users] DELETE FROM users did not remove ${id}; does the database user have DELETE permission?`);
      return jsonResponse({ error: 'The database did not delete this user. Check that its user may delete rows, then try again.' }, 500);
    }
  }
  // Sign the deleted user out everywhere, including saved sessions.
  await endUserSessions(db, id, 'account_changed');
  if (existing.role === 'super_user') await handOverSuperUsers(db, existing);
  deleteUser(id);
  await recordAuditEvent(c, user, 'delete', 'user', existing.id, existing.tenantId, `${user.name} deleted user ${existing.email}`);

  return jsonResponse({ ok: true });
};
