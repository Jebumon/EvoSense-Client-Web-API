import type { AuthUser, UserPermission, UserRole } from '@evosensefleet/shared';

export const VIEW_PERMISSIONS: UserPermission[] = [
  'companies.view',
  'devices.view',
  'models.view',
  'drivers.view',
  'assets.view',
  'alerts.view',
  'events.view',
  'users.view',
];

/** Consumers' personal data: like the system permissions, only Super Users have these until they are given. */
const SERVICE_DESK_PERMISSIONS: UserPermission[] = ['servicedesk.view', 'servicedesk.create', 'servicedesk.update', 'servicedesk.delete'];

/** Every permission there is. A Super User always has all of them. */
export const ALL_PERMISSIONS: UserPermission[] = [
  ...VIEW_PERMISSIONS,
  'companies.create',
  'companies.edit',
  'companies.delete',
  'devices.create',
  'devices.update',
  'devices.delete',
  'models.create',
  'models.update',
  'models.delete',
  'drivers.create',
  'drivers.update',
  'drivers.delete',
  'assets.create',
  'assets.update',
  'assets.delete',
  'users.create',
  'users.update',
  'users.delete',
  'system.view',
  'system.manage',
  ...SERVICE_DESK_PERMISSIONS,
];

export function defaultPermissionsForRole(role: UserRole): UserPermission[] {
  if (role === 'super_user') return [...ALL_PERMISSIONS];

  if (role === 'admin' || role === 'manager') {
    return [
      ...VIEW_PERMISSIONS,
      'companies.create',
      'companies.edit',
      'companies.delete',
      'devices.create',
      'devices.update',
      'devices.delete',
      'models.create',
      'models.update',
      'models.delete',
      'drivers.create',
      'drivers.update',
      'drivers.delete',
      'assets.create',
      'assets.update',
      'assets.delete',
      'users.create',
      'users.update',
      'users.delete',
    ];
  }

  if (role === 'operator') {
    return [...VIEW_PERMISSIONS, 'devices.create', 'drivers.create', 'assets.create'];
  }

  return [...VIEW_PERMISSIONS];
}

export function sanitizePermissions(input: unknown, role: UserRole): UserPermission[] {
  if (role === 'super_user') return [...ALL_PERMISSIONS];
  const allowed = ALL_PERMISSIONS;

  const defaults = defaultPermissionsForRole(role);
  if (!Array.isArray(input) || input.length === 0) return defaults;

  const set = new Set<UserPermission>();
  for (const item of input) {
    if (typeof item !== 'string') continue;
    if (allowed.includes(item as UserPermission)) {
      set.add(item as UserPermission);
    }
  }

  // Any action on a module needs seeing it: the app hides a module without its View permission.
  for (const permission of Array.from(set)) {
    const view = `${permission.split('.')[0]}.view` as UserPermission;
    if (allowed.includes(view)) set.add(view);
  }

  return Array.from(set);
}

export function effectiveSessionPermissions(user: AuthUser): UserPermission[] {
  return sanitizePermissions(user.permissions, user.role);
}

export function hasPermission(user: AuthUser, permission: UserPermission): boolean {
  const permissions = sanitizePermissions(user.permissions, user.role);
  return permissions.includes(permission);
}
