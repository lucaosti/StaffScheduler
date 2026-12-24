/**
 * UserAuthorityService — who may write which account, and grant which role.
 *
 * WHY ONE SERVICE, CALLED FROM EVERY WRITE PATH. Accounts and role grants are
 * written by five surfaces: `/users`, `/employees` (single and batch), the CSV
 * import and the vCard import. The anti-escalation rule used to live inside
 * `routes/users.ts` only, so the other four were open doors: a Manager holding
 * `employee.manage` could `PUT /employees/<self> {"roleIds":[<Administrator>]}`
 * or import a CSV row with role `Administrator` (#809). A rule that guards one
 * door of five is not a rule, so it now lives here and each surface calls it.
 *
 * WHY THE TARGET'S PERMISSIONS, NOT ONLY THE ROLES BEING GRANTED. `user.manage`
 * on its own let a Manager reset an Administrator's password and log in as
 * them, or strip their roles with `roleIds: []` (#810). Writing an account is
 * authority over everything that account can do, so an actor may only write
 * accounts whose effective permissions are a subset of their own. The same
 * subset test is what already decided which roles may be granted, so one
 * principle covers both: you cannot reach, directly or through another
 * account, a permission you do not hold.
 *
 * WHY `role.manage` IS THE EXCEPTION. It is the explicit authority to assign
 * any role, held by Administrators. Without the bypass an Administrator could
 * not manage another Administrator, nor grant a role carrying a permission
 * they lack (e.g. a custom role with a newly added code). The bypass covers
 * scope too, deliberately: `role.manage` already admits `/roles/users/:id`,
 * which assigns any role to anyone organization-wide, so holding it scoped
 * would bound nothing it does not already reach.
 *
 * WHY IT IS BUILT WITH A PERMISSION. Each surface is admitted by a different
 * code — `user.manage` for `/users` and the directory, `employee.manage` for
 * `/employees` and the imports — and the org-unit scope that bounds the actor
 * is the scope of THAT code (`AccessPolicy.scopeFor`): someone holding
 * `user.manage` for one unit and other roles everywhere manages the accounts
 * of that unit only (#814).
 *
 * WHY ORG-UNIT SCOPE APPLIES TO TARGETS AND GRANTS. A scoped actor reaching an
 * account outside their subtree is the cross-unit access scoping exists to
 * prevent; such a target is answered 404, like every out-of-scope row (see
 * AccessPolicy for why). A target belonging to no unit yet is reachable here —
 * the account-editing counterpart of AccessPolicy's `placeableUser` opt-in: it
 * is the account a scoped manager just created and must be able to edit and
 * place; the permission-subset test still bounds which such accounts may be
 * written. Every other write about a person refuses such a target. Grants made here are always organization-wide
 * (`scope_org_unit_id NULL`), so a scoped actor granting any role would hand
 * out authority wider than their own — e.g. create an org-wide Manager with a
 * password they chose and log in as it. Scoped actors therefore name no role
 * and leave role assignment to role administration.
 *
 * WHY THE DEFAULT ROLE PASSES THE SCOPE RULE AND NOT THE SUBSET RULE. An
 * account created without `roleIds`, from a CSV row without a role or from a
 * vCard naming no known role, gets
 * the default role (#1180). An administrator chose it for everyone, so a scoped
 * actor may create such an account. The actor may also choose its password, so
 * a default role with a permission they do not hold is still refused.
 *
 * NOT DECIDED HERE: whether a target's own scope is wider than the actor's. A
 * per-permission comparison is the only sound form of that rule, and under the
 * default roles it refuses every scoped manager every employee — the Employee
 * role is unscoped, so each employee's `schedule.read` is organization-wide.
 * The permission-subset test above bounds what such a write can reach; the
 * breadth question needs a decision about the default roles first.
 *
 * Rejected: putting the check inside `UserService.createUser/updateUser`. Those
 * are also called by seeding and SSO provisioning, which have no actor, so the
 * methods would need an optional actor — and an optional authorization check
 * is exactly the kind that gets silently skipped.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import { RbacService } from '../RbacService';
import { ForbiddenError, ValidationError } from '../../errors';
import { User } from '../../types';
import { AccessPolicy, assertInScope, scopeFor } from './AccessPolicy';

export class UserAuthorityService {
  private readonly rbac: RbacService;
  private readonly policy: AccessPolicy;

  /** `permission` is the code admitting the calling surface; its scope bounds the actor. */
  constructor(private readonly pool: Pool, private readonly permission: string) {
    this.rbac = new RbacService(pool);
    this.policy = new AccessPolicy(pool);
  }

  /**
   * Refuses granting a role whose permissions the actor does not hold, and any
   * change to the actor's own roles. `targetUserId` is omitted when creating.
   * Absent `roleIds` means "roles unchanged", or the default role when
   * creating; an empty list is a change.
   */
  async assertCanAssignRoles(actor: User, roleIds: number[] | undefined, targetUserId?: number): Promise<void> {
    if (roleIds === undefined && targetUserId !== undefined) return;
    if (targetUserId === actor.id) throw new ForbiddenError('You cannot change your own roles');
    const held = new Set(actor.permissions ?? []);
    if (held.has('role.manage')) return;
    if (roleIds === undefined) {
      const role = await this.rbac.getDefaultRole();
      if ((role?.permissions ?? []).some((code) => !held.has(code))) {
        throw new ForbiddenError('New accounts get a default role with permissions you do not hold');
      }
      return;
    }
    if (roleIds.length > 0 && scopeFor(actor, this.permission) !== null) {
      throw new ForbiddenError('An account scoped to part of the organization cannot grant organization-wide roles');
    }
    for (const roleId of roleIds) {
      const role = await this.rbac.getRoleById(roleId);
      if (!role) throw new ForbiddenError(`Role ${roleId} not found`);
      if ((role.permissions ?? []).some((code) => !held.has(code))) {
        throw new ForbiddenError('You cannot assign a role with permissions you do not hold');
      }
    }
  }

  /**
   * The same rule for the CSV import, which names roles instead of ids.
   * Unknown names are left to the importer, which reports them; they grant
   * nothing, so they cannot escalate.
   */
  async assertCanAssignRoleNames(actor: User, roleNames: string[]): Promise<void> {
    if ((actor.permissions ?? []).includes('role.manage')) return;
    const ids: number[] = [];
    for (const name of new Set(roleNames)) {
      const id = await this.rbac.getRoleIdByName(name);
      if (id !== null) ids.push(id);
    }
    await this.assertCanAssignRoles(actor, ids);
  }

  /**
   * Refuses writing (updating, deactivating, deleting) another account that
   * holds a permission the actor does not, or that lies outside the actor's
   * org-unit scope. Writing one's own account is otherwise decided by the
   * caller's self-service rules — except deactivating it, which is refused for
   * everyone: it would lock the actor out, possibly the last Administrator.
   */
  async assertCanManageUser(
    actor: User,
    targetUserId: number,
    change: { deactivate?: boolean } = {}
  ): Promise<void> {
    if (targetUserId === actor.id) {
      if (change.deactivate) throw new ValidationError('You cannot deactivate your own account');
      return;
    }
    const held = new Set(actor.permissions ?? []);
    if (held.has('role.manage')) return;

    // Scope before the subset test, so an account outside the actor's units
    // is answered 404 — exactly like one that does not exist — without first
    // disclosing, through a 403, what it holds.
    const scope = scopeFor(actor, this.permission);
    if (scope !== null) {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        'SELECT org_unit_id FROM user_org_units WHERE user_id = ?',
        [targetUserId]
      );
      const units = rows.map((r) => r.org_unit_id as number);
      if (units.length > 0) assertInScope(actor, this.permission, units, 'User');
    }

    const targetPermissions = await this.rbac.getEffectivePermissions(targetUserId);
    if (targetPermissions.some((code) => !held.has(code))) {
      throw new ForbiddenError('You cannot modify an account with permissions you do not hold');
    }
  }

  /**
   * Refuses (404) adding the target to, or removing them from, a department
   * outside the actor's scope. Memberships that stay as they are need no
   * authority, so a person shared with another unit can still be moved within
   * the actor's own. Absent `departmentIds` means "unchanged".
   */
  async assertCanSetDepartments(actor: User, targetUserId: number, departmentIds: number[] | undefined): Promise<void> {
    if (departmentIds === undefined || scopeFor(actor, this.permission) === null) return;
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT department_id FROM user_departments WHERE user_id = ?',
      [targetUserId]
    );
    const current = rows.map((r) => r.department_id as number);
    const changed = [
      ...departmentIds.filter((id) => !current.includes(id)),
      ...current.filter((id) => !departmentIds.includes(id)),
    ];
    await this.policy.assertReach(actor, this.permission, 'department', changed);
  }
}
