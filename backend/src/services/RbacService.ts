/**
 * RBAC Service
 *
 * Owns the configurable role/permission model that replaced the former
 * hardcoded `role` ENUM. Authorization is permission-based: application code
 * checks permission CODES (e.g. `schedule.manage`), while roles are editable
 * data that bundle permissions and are granted to users — optionally scoped to
 * an org unit and optionally time-bound.
 *
 * Responsibilities:
 *   - resolve a user's effective permissions and role assignments
 *   - CRUD for roles, role-permission membership and user-role grants
 *   - list the permission catalog
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { usingConnection } from '../utils/transaction';
import { ConflictError, NotFoundError } from '../errors';
import {
  Permission,
  Role,
  UserRoleAssignment,
  CreateRoleRequest,
  UpdateRoleRequest,
  SqlParam,
} from '../types';
import { logger } from '../config/logger';
import { AuditLogService } from './AuditLogService';
import { ValidationUtils } from '../utils';

/**
 * Gives an account these roles, organization-wide. Without `roleIds` nobody
 * chose any, and the account gets the default role; an empty list gives none.
 */
export const grantRoles = async (
  connection: PoolConnection,
  userId: number,
  roleIds: number[] | undefined
): Promise<void> => {
  if (roleIds === undefined) {
    await connection.execute(
      'INSERT INTO user_roles (user_id, role_id, scope_org_unit_id) SELECT ?, id, NULL FROM roles WHERE is_default',
      [userId]
    );
  } else if (roleIds.length > 0) {
    await connection.execute(
      `INSERT IGNORE INTO user_roles (user_id, role_id, scope_org_unit_id) VALUES ${roleIds.map(() => '(?, ?, NULL)').join(', ')}`,
      roleIds.flatMap((roleId) => [userId, roleId])
    );
  }
};

export class RbacService {
  private audit: AuditLogService;
  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
  }

  /**
   * Returns the de-duplicated set of permission codes a user effectively holds,
   * merging both role-based permissions and any active delegations received.
   *
   * Delegated permissions are capped to what the delegator currently holds at
   * resolution time. If a delegator has had a permission revoked after the
   * delegation was created, the delegatee no longer benefits from that code.
   * A deactivated delegator hands out nothing.
   */
  async getEffectivePermissions(userId: number): Promise<string[]> {
    const fromRoles = await this.getRolePermissions(userId);

    // Merge active delegations received by this user, capped to what the
    // delegator currently holds to prevent privilege retention after revocation.
    const [delegRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT d.delegator_id, d.permission_codes
         FROM delegations d
         JOIN users u ON u.id = d.delegator_id AND u.is_active = TRUE
        WHERE d.delegatee_id = ?
          AND d.is_active = TRUE
          AND d.starts_at <= NOW()
          AND d.expires_at > NOW()`,
      [userId]
    );

    const fromDelegations: string[] = [];
    const delegatorIds = (delegRows as any[]).map((r) => r.delegator_id as number);

    if (delegatorIds.length > 0) {
      // Batch-fetch all delegators' current permissions, chunked to avoid
      // unbounded IN(...) placeholders on large delegation sets.
      const CHUNK_SIZE = 500;
      const allBatchRows: RowDataPacket[] = [];
      for (let i = 0; i < delegatorIds.length; i += CHUNK_SIZE) {
        const chunk = delegatorIds.slice(i, i + CHUNK_SIZE);
        const [chunkRows] = await this.pool.execute<RowDataPacket[]>(
          `SELECT DISTINCT ur.user_id, p.code
             FROM user_roles ur
             JOIN role_permissions rp ON rp.role_id = ur.role_id
             JOIN permissions p       ON p.id = rp.permission_id
            WHERE ur.user_id IN (${chunk.map(() => '?').join(',')})
              AND (ur.expires_at IS NULL OR ur.expires_at > NOW())`,
          chunk
        );
        allBatchRows.push(...(chunkRows as RowDataPacket[]));
      }
      const batchRows = allBatchRows;

      // Build a per-delegator permission set from the batch result.
      const delegatorPerms = new Map<number, Set<string>>();
      for (const br of batchRows as any[]) {
        const uid = br.user_id as number;
        if (!delegatorPerms.has(uid)) delegatorPerms.set(uid, new Set());
        delegatorPerms.get(uid)!.add(br.code as string);
      }

      // For each active delegation, cap the granted codes to what the delegator still holds.
      for (const row of delegRows as any[]) {
        const delegatedCodes = ValidationUtils.parseStringArray(row.permission_codes);
        const allowedCodes = delegatedCodes.filter(
          (c) => (delegatorPerms.get(row.delegator_id) ?? new Set()).has(c)
        );
        allowedCodes.forEach((c) => fromDelegations.push(c));
      }
    }

    return [...new Set([...fromRoles, ...fromDelegations])];
  }

  /**
   * Returns the user's role assignments (with scope), excluding expired grants.
   */
  async getUserRoles(userId: number): Promise<UserRoleAssignment[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ur.role_id, r.name AS role_name, ur.scope_org_unit_id, ur.expires_at
         FROM user_roles ur
         JOIN roles r ON r.id = ur.role_id
        WHERE ur.user_id = ?
          AND (ur.expires_at IS NULL OR ur.expires_at > NOW())
        ORDER BY r.name ASC`,
      [userId]
    );
    return rows.map((r: any) => ({
      roleId: r.role_id,
      roleName: r.role_name,
      scopeOrgUnitId: r.scope_org_unit_id ?? null,
      expiresAt: r.expires_at ?? null,
    }));
  }

  /** Convenience: does the user hold the given permission code? */
  async userHasPermission(userId: number, code: string): Promise<boolean> {
    const perms = await this.getEffectivePermissions(userId);
    return perms.includes(code);
  }

  // --------------------------------------------------------------------------
  // Permission catalog
  // --------------------------------------------------------------------------

  async listPermissions(): Promise<Permission[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, code, resource, action, description FROM permissions ORDER BY resource, action`
    );
    return rows.map((r: any) => ({
      id: r.id,
      code: r.code,
      resource: r.resource,
      action: r.action,
      description: r.description ?? undefined,
    }));
  }

  // --------------------------------------------------------------------------
  // Roles
  // --------------------------------------------------------------------------

  async listRoles(): Promise<Role[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT r.id, r.name, r.description, r.is_system, r.is_default, r.created_at, r.updated_at,
              GROUP_CONCAT(p.code) AS perm_codes
         FROM roles r
         LEFT JOIN role_permissions rp ON rp.role_id = r.id
         LEFT JOIN permissions p ON p.id = rp.permission_id
        GROUP BY r.id
        ORDER BY r.name ASC`
    );
    return rows.map((r: any) => this.mapRole(r));
  }

  async getRoleById(id: number): Promise<Role | null> {
    return this.findRole('r.id = ?', [id]);
  }

  /** The role an account gets when it is created without `roleIds`. */
  async getDefaultRole(): Promise<Role | null> {
    return this.findRole('r.is_default');
  }

  private async findRole(condition: string, params: SqlParam[] = []): Promise<Role | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT r.id, r.name, r.description, r.is_system, r.is_default, r.created_at, r.updated_at,
              GROUP_CONCAT(p.code) AS perm_codes
         FROM roles r
         LEFT JOIN role_permissions rp ON rp.role_id = r.id
         LEFT JOIN permissions p ON p.id = rp.permission_id
        WHERE ${condition}
        GROUP BY r.id`,
      params
    );
    return rows.length ? this.mapRole(rows[0]) : null;
  }

  async createRole(input: CreateRoleRequest): Promise<Role> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        const [existing] = await connection.execute<RowDataPacket[]>(
          'SELECT id FROM roles WHERE name = ? LIMIT 1',
          [input.name]
        );
        if (existing.length > 0) throw new ConflictError('Role name already exists');

        const [res] = await connection.execute<ResultSetHeader>(
          'INSERT INTO roles (name, description, is_system) VALUES (?, ?, FALSE)',
          [input.name, input.description || null]
        );
        const roleId = res.insertId;
        await this.replacePermissionsTx(connection, roleId, input.permissionCodes || []);
        await connection.commit();
        logger.info(`Role created: ${roleId} (${input.name})`);
        const role = await this.getRoleById(roleId);
        if (!role) throw new Error('Failed to retrieve created role');
        return role;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    });
  }

  async updateRole(id: number, input: UpdateRoleRequest): Promise<Role> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        const updates: string[] = [];
        const values: SqlParam[] = [];
        if (input.name !== undefined) {
          updates.push('name = ?');
          values.push(input.name);
        }
        if (input.description !== undefined) {
          updates.push('description = ?');
          values.push(input.description);
        }
        if (input.isDefault) {
          await connection.execute('UPDATE roles SET is_default = NULL WHERE is_default');
          updates.push('is_default = TRUE');
        }
        if (updates.length > 0) {
          values.push(id);
          const [result] = await connection.execute<ResultSetHeader>(
            `UPDATE roles SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            values
          );
          // Before the commit, or a missing id would leave no default role.
          if (result.affectedRows === 0) throw new NotFoundError('Role not found');
        }
        if (input.permissionCodes !== undefined) {
          await this.replacePermissionsTx(connection, id, input.permissionCodes);
        }
        await connection.commit();
        logger.info(`Role updated: ${id}`);
        const role = await this.getRoleById(id);
        if (!role) throw new NotFoundError('Role not found');
        return role;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    });
  }

  async deleteRole(id: number): Promise<void> {
    const role = await this.getRoleById(id);
    if (!role) throw new NotFoundError('Role not found');
    if (role.isSystem) throw new ConflictError('System roles cannot be deleted');
    const [result] = await this.pool.execute<ResultSetHeader>('DELETE FROM roles WHERE id = ? AND is_default IS NULL', [id]);
    if (result.affectedRows === 0) throw new ConflictError('The default role for new accounts cannot be deleted');
    logger.info(`Role deleted: ${id}`);
  }

  // --------------------------------------------------------------------------
  // User-role grants
  // --------------------------------------------------------------------------

  /** Replaces the user's unscoped role grants with the provided role ids. */
  async setUserRoles(userId: number, roleIds: number[]): Promise<void> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        await connection.execute(
          'DELETE FROM user_roles WHERE user_id = ? AND scope_org_unit_id IS NULL',
          [userId]
        );
        await grantRoles(connection, userId, roleIds);
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    });
  }

  async assignRole(
    userId: number,
    roleId: number,
    scopeOrgUnitId: number | null = null,
    expiresAt: Date | null = null,
    actorId?: number | null,
    justification?: string | null
  ): Promise<void> {
    await this.pool.execute(
      `INSERT INTO user_roles (user_id, role_id, scope_org_unit_id, expires_at)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE expires_at = VALUES(expires_at)`,
      [userId, roleId, scopeOrgUnitId, expiresAt]
    );
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'role.grant',
      entityType: 'user',
      entityId: userId,
      description: `Role ${roleId} granted to user ${userId}`,
      justification: justification ?? null,
      after: { userId, roleId, scopeOrgUnitId, expiresAt },
    });
  }

  async bulkAssignRole(
    userIds: number[],
    roleId: number,
    scopeOrgUnitId: number | null = null,
    expiresAt: Date | null = null,
    actorId?: number | null,
    justification?: string | null
  ): Promise<{ assigned: number }> {
    if (userIds.length === 0) return { assigned: 0 };

    await usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        for (const userId of userIds) {
          await connection.execute(
            `INSERT INTO user_roles (user_id, role_id, scope_org_unit_id, expires_at)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE expires_at = VALUES(expires_at)`,
            [userId, roleId, scopeOrgUnitId, expiresAt]
          );
        }
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    });

    // Audit writes are append-only; run after commit so a write failure
    // does not roll back the role grants.
    for (const userId of userIds) {
      await this.audit.write({
        actorId: actorId ?? null,
        action: 'role.grant',
        entityType: 'user',
        entityId: userId,
        description: `Role ${roleId} granted to user ${userId} (bulk)`,
        justification: justification ?? null,
        after: { userId, roleId, scopeOrgUnitId, expiresAt },
      });
    }

    return { assigned: userIds.length };
  }

  async removeRole(
    userId: number,
    roleId: number,
    scopeOrgUnitId: number | null = null,
    actorId?: number | null,
    justification?: string | null
  ): Promise<void> {
    if (scopeOrgUnitId === null) {
      await this.pool.execute(
        'DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND scope_org_unit_id IS NULL',
        [userId, roleId]
      );
    } else {
      await this.pool.execute(
        'DELETE FROM user_roles WHERE user_id = ? AND role_id = ? AND scope_org_unit_id = ?',
        [userId, roleId, scopeOrgUnitId]
      );
    }
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'role.revoke',
      entityType: 'user',
      entityId: userId,
      description: `Role ${roleId} revoked from user ${userId}`,
      justification: justification ?? null,
      before: { userId, roleId, scopeOrgUnitId },
    });
  }

  // --------------------------------------------------------------------------
  // Org-unit scoping
  // --------------------------------------------------------------------------

  /**
   * Returns the given org-unit ID plus all descendant org-unit IDs using a
   * single recursive CTE. O(tree depth) in DB round-trips (one query total).
   */
  async getDescendantOrgUnitIds(rootId: number, db: Pool | PoolConnection = this.pool): Promise<number[]> {
    const [rows] = await db.execute<RowDataPacket[]>(
      `WITH RECURSIVE subtree (id) AS (
         SELECT id FROM org_units WHERE id = ?
         UNION ALL
         SELECT ou.id FROM org_units ou
         JOIN subtree s ON ou.parent_id = s.id
       )
       SELECT id FROM subtree`,
      [rootId]
    );
    return rows.map((r: any) => r.id as number);
  }

  /**
   * The org units a person BELONGS to, with everything beneath them.
   *
   * Distinct from `getPermissionScopes`, which answers "what may this person's
   * roles reach" and is NULL — unrestricted — for a code whose role carries no
   * scope. That is the right answer for authority and the wrong one
   * for visibility: it would show the whole organization's movements to every
   * employee. This answers "where is this person", which is what a view of
   * one's own colleagues should be bounded by, and returns an empty list when
   * they belong nowhere rather than falling back to everything.
   */
  async getUserOrgUnitSubtreeIds(userId: number): Promise<number[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT org_unit_id FROM user_org_units WHERE user_id = ?',
      [userId]
    );
    const roots = rows.map((r) => r.org_unit_id as number);
    if (roots.length === 0) return [];
    const subtrees = await Promise.all(roots.map((id) => this.getDescendantOrgUnitIds(id)));
    return [...new Set(subtrees.flat())];
  }

  /**
   * The org units each permission of this user reaches, through roles and active
   * delegations; `null` is the whole organization. `AccessPolicy.scopeFor` reads
   * it, one code at a time (#814, #926).
   *
   * WHY PER CODE. A grant gives its role's codes in its own unit and says
   * nothing about the others: `schedule.manage` in ward A and `schedule.read` in
   * ward B is not `schedule.manage` in both, and a role held for one ward does
   * not narrow another role held everywhere. Several grants of one code reach
   * the union of their units, which is also what "cover a colleague's ward while
   * they are away" needs from a manager who already runs another one.
   */
  async getPermissionScopes(userId: number): Promise<Record<string, number[] | null>> {
    const scopes = (await this.getRoleScopes([userId], this.pool)).get(userId)!;
    for (const { permissionCode, reach } of await this.getActiveDelegations(userId)) addReach(scopes, permissionCode, reach);
    return Object.fromEntries(scopes);
  }

  /**
   * Every permission delegated to this user right now, one entry per delegation
   * and code, with who gave it and the org units it reaches (null: all).
   *
   * WHY CAPPED BY THE DELEGATOR'S CURRENT SCOPE. Like the codes themselves
   * (`getEffectivePermissions`), the reach is capped at resolution time: a
   * delegator whose own scope for that code narrowed after delegating cannot
   * keep handing out the wider one, and a delegation that no longer intersects
   * it reaches nothing (an empty list, which matches no row).
   *
   * The cost does not grow with the number of delegations: the delegators'
   * grants are read in one query, and each distinct subtree is expanded once.
   */
  async getActiveDelegations(userId: number, db: Pool | PoolConnection = this.pool): Promise<ActiveDelegation[]> {
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT d.delegator_id, d.permission_codes, d.scope_org_unit_id
         FROM delegations d
         JOIN users u ON u.id = d.delegator_id AND u.is_active = TRUE
        WHERE d.delegatee_id = ? AND d.is_active = TRUE
          AND d.starts_at <= NOW() AND d.expires_at > NOW()`,
      [userId]
    );
    if (rows.length === 0) return [];

    const reachOf = this.subtreeReader(db);
    const held = await this.getRoleScopes([...new Set(rows.map((r) => r.delegator_id as number))], db, reachOf);
    const delegations: ActiveDelegation[] = [];
    for (const row of rows) {
      const delegatorId = row.delegator_id as number;
      const own = await reachOf(row.scope_org_unit_id);
      for (const permissionCode of ValidationUtils.parseStringArray(row.permission_codes)) {
        const cap = held.get(delegatorId)!.get(permissionCode);
        if (cap !== undefined) delegations.push({ delegatorId, permissionCode, reach: intersectScopes(own, cap) });
      }
    }
    return delegations;
  }

  /** What each user's own (unexpired) roles reach, by user and permission code. */
  private async getRoleScopes(
    userIds: number[],
    db: Pool | PoolConnection,
    reachOf = this.subtreeReader(db)
  ): Promise<Map<number, Map<string, number[] | null>>> {
    const [grants] = await db.execute<RowDataPacket[]>(
      `SELECT DISTINCT ur.user_id, p.code, ur.scope_org_unit_id
         FROM user_roles ur
         JOIN role_permissions rp ON rp.role_id = ur.role_id
         JOIN permissions p ON p.id = rp.permission_id
        WHERE ur.user_id IN (${userIds.map(() => '?').join(',')})
          AND (ur.expires_at IS NULL OR ur.expires_at > NOW())`,
      userIds
    );
    const scopes = new Map(userIds.map((id) => [id, new Map<string, number[] | null>()]));
    for (const g of grants) addReach(scopes.get(g.user_id)!, g.code, await reachOf(g.scope_org_unit_id));
    return scopes;
  }

  /** Expands a grant's unit to its subtree (null: everywhere), each unit once. */
  private subtreeReader(db: Pool | PoolConnection): (root: number | null) => Promise<number[] | null> {
    const subtrees = new Map<number, Promise<number[]>>();
    return async (root) => {
      if (root === null) return null;
      if (!subtrees.has(root)) subtrees.set(root, this.getDescendantOrgUnitIds(root, db));
      return subtrees.get(root)!;
    };
  }

  /** Permission codes granted by the user's own (unexpired) roles — delegations excluded. */
  async getRolePermissions(userId: number): Promise<string[]> {
    const [roleRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT DISTINCT p.code
         FROM user_roles ur
         JOIN role_permissions rp ON rp.role_id = ur.role_id
         JOIN permissions p ON p.id = rp.permission_id
        WHERE ur.user_id = ?
          AND (ur.expires_at IS NULL OR ur.expires_at > NOW())`,
      [userId]
    );
    return roleRows.map((r) => r.code as string);
  }

  /** Resolves a role id from its (unique) name. Useful for seeding/import. */
  async getRoleIdByName(name: string): Promise<number | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT id FROM roles WHERE name = ? LIMIT 1',
      [name]
    );
    return rows.length ? (rows[0] as any).id : null;
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  private async replacePermissionsTx(
    connection: any,
    roleId: number,
    permissionCodes: string[]
  ): Promise<void> {
    await connection.execute('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
    if (permissionCodes.length === 0) return;
    const placeholders = permissionCodes.map(() => '?').join(', ');
    await connection.execute(
      `INSERT IGNORE INTO role_permissions (role_id, permission_id)
       SELECT ?, id FROM permissions WHERE code IN (${placeholders})`,
      [roleId, ...permissionCodes]
    );
  }

  private mapRole(r: any): Role {
    return {
      id: r.id,
      name: r.name,
      description: r.description ?? undefined,
      isSystem: Boolean(r.is_system),
      isDefault: Boolean(r.is_default),
      permissions: r.perm_codes ? String(r.perm_codes).split(',') : [],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
}

interface ActiveDelegation {
  delegatorId: number;
  permissionCode: string;
  reach: number[] | null;
}

/** Intersection of two scopes where `null` is unrestricted. */
const intersectScopes = (a: number[] | null, b: number[] | null): number[] | null => {
  if (a === null) return b;
  if (b === null) return a;
  return a.filter((id) => b.includes(id));
};

/** Union of two scopes where `null` is unrestricted. */
const uniteScopes = (a: number[] | null, b: number[] | null): number[] | null =>
  a === null || b === null ? null : [...new Set([...a, ...b])];

const addReach = (scopes: Map<string, number[] | null>, code: string, reach: number[] | null): void => {
  scopes.set(code, scopes.has(code) ? uniteScopes(scopes.get(code)!, reach) : reach);
};
