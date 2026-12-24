/**
 * Test helper: maps the legacy role shorthand used by the test fixtures
 * ('admin' | 'manager' | 'employee') to the effective permission codes the
 * corresponding seeded role grants. Mirrors the grants seeded by the schema
 * migrations so route tests can exercise permission-based handlers
 * without standing up the real RBAC tables.
 */

import { User } from '../../types';

// These lists must mirror the role_permissions seeds in the baseline
// migration (db/migrations/*_initial_schema.sql) exactly: route tests use
// them to decide what a given role may do, so a code missing here silently
// weakens every authorization test for that area (this happened with the
// attendance.*, responsibility.* and change_request.* codes). When a
// migration adds a permission or changes a role's grants, update these lists
// in the same PR.
export const ALL_PERMISSIONS: string[] = [
  'employee.read', 'employee.manage',
  'schedule.read', 'schedule.manage', 'schedule.publish', 'schedule.optimize',
  'assignment.manage', 'shift.manage',
  'department.read', 'department.manage',
  'org_unit.read', 'org_unit.manage',
  'oncall.manage',
  'policy.read', 'policy.manage', 'policy.approve',
  'approval.manage', 'delegation.manage',
  'loan.request', 'loan.approve',
  'timeoff.approve', 'shiftswap.approve',
  'preferences.manage',
  'report.read', 'report.manage', 'audit.read',
  'user.read', 'user.read_all', 'user.manage',
  'settings.manage', 'role.manage',
  'responsibility.read', 'responsibility.manage',
  'change_request.create', 'change_request.review',
  'attendance.read', 'attendance.approve',
];

export const MANAGER_PERMISSIONS: string[] = [
  'employee.read', 'employee.manage',
  'schedule.read', 'schedule.manage', 'schedule.publish', 'schedule.optimize',
  'assignment.manage', 'shift.manage',
  'department.read', 'department.manage',
  'org_unit.read',
  'oncall.manage',
  'policy.read', 'policy.manage', 'policy.approve',
  'delegation.manage',
  'loan.request', 'loan.approve',
  'timeoff.approve', 'shiftswap.approve',
  'preferences.manage',
  'report.read', 'audit.read',
  'user.read', 'user.manage',
  'responsibility.read', 'responsibility.manage',
  'change_request.create', 'change_request.review',
  'attendance.read', 'attendance.approve',
];

export const EMPLOYEE_PERMISSIONS: string[] = [
  'schedule.read', 'department.read', 'org_unit.read', 'policy.read', 'employee.read',
];

export const permissionsForRole = (role?: string): string[] => {
  if (role === 'admin') return ALL_PERMISSIONS;
  if (role === 'manager') return MANAGER_PERMISSIONS;
  if (role === 'employee') return EMPLOYEE_PERMISSIONS;
  return [];
};

/** `User.permissionScopes` for someone holding each of `codes` for the same org units. */
export const scopesOf = (codes: string[], orgUnitIds: number[] | null): Record<string, number[] | null> =>
  Object.fromEntries(codes.map((code) => [code, orgUnitIds]));

/** The permission fields of a user holding each of `codes` for the whole organization. */
export const orgWide = (codes: string[]) => ({ permissions: codes, permissionScopes: scopesOf(codes, null) });

export const grantsForRole = (role?: string) => orgWide(permissionsForRole(role));

/**
 * An actor holding every permission, for tests of import mechanics that now
 * pass through the role-grant authority check (#809) without being about it.
 */
export const ADMIN_ACTOR = { id: 1, ...orgWide(ALL_PERMISSIONS) } as unknown as User;
