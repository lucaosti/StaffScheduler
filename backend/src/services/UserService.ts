/**
 * User CRUD, credential verification, and manager-scoped listings.
 *
 * `getUserById` fetches departments and skills as two parallel queries
 * rather than a single JOIN: either relation is many-to-many, so a join
 * would fan out the row set and need de-duplication in application code for
 * a result that is already cheap as two indexed round trips.
 *
 * `deleteUser` is a soft delete (`is_active = 0`): users are referenced by
 * assignments, audit entries and approval history, so a real DELETE would
 * either cascade through data that must stay for the record or leave
 * orphaned foreign keys.
 *
 * Every mutation writes an `AuditLogService` entry — this service owns user
 * accounts, so create/update/delete here always change something worth being
 * able to answer "who did this and when" about later.
 *
 * `getUsersForManager`/`countUsersForManager` are a second, narrower listing
 * next to `getAllUsers`: a caller without `settings.manage` sees only users
 * in departments they manage, resolved in SQL (a `JOIN` on `departments.manager_id`)
 * rather than fetched-then-filtered, so the result stays bounded regardless
 * of headcount. Full hierarchical org-subtree scoping is a known follow-up;
 * this only covers direct department management.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { usingConnection, withTransaction } from '../utils/transaction';
import { limitOffsetClause } from '../utils/sql';
import { ConflictError, NotFoundError } from '../errors';
import bcrypt from 'bcrypt';
import { User, CreatedUser, CreateUserRequest, UpdateUserRequest, SqlParam } from '../types';
import { logger } from '../config/logger';
import { config } from '../config';
import { AuditLogService } from './AuditLogService';
import { memberCondition } from './access/AccessPolicy';
import { PasswordTokenService, unusablePassword } from './PasswordTokenService';
import { RefreshTokenService } from './RefreshTokenService';
import { invalidateAuthContext } from './cacheStore';

export class UserService {
  private audit: AuditLogService;
  private refreshTokens: RefreshTokenService;
  private passwordTokens: PasswordTokenService;
  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
    this.refreshTokens = new RefreshTokenService(pool);
    this.passwordTokens = new PasswordTokenService(pool);
  }

  async createUser(userData: CreateUserRequest, actorId?: number | null): Promise<CreatedUser> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        const [existingUsers] = await connection.execute<RowDataPacket[]>(
          'SELECT id FROM users WHERE email = ? LIMIT 1',
          [userData.email]
        );
        if (existingUsers.length > 0) {
          throw new ConflictError('Email already exists');
        }
        const passwordHash = await bcrypt.hash(userData.password ?? unusablePassword(), config.security.bcryptRounds);
        const [result] = await connection.execute<ResultSetHeader>(
          'INSERT INTO users (email, password_hash, first_name, last_name, phone, employee_id, position, hourly_rate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [userData.email, passwordHash, userData.firstName, userData.lastName, userData.phone || null, userData.employeeId || null, userData.position || null, userData.hourlyRate ?? null]
        );
        const userId = result.insertId;
        if (userData.roleIds && userData.roleIds.length > 0) {
          const ph = userData.roleIds.map(() => '(?, ?, NULL)').join(', ');
          await connection.execute(
            `INSERT IGNORE INTO user_roles (user_id, role_id, scope_org_unit_id) VALUES ${ph}`,
            userData.roleIds.flatMap(roleId => [userId, roleId])
          );
        }
        if (userData.departmentIds && userData.departmentIds.length > 0) {
          const ph = userData.departmentIds.map(() => '(?, ?)').join(', ');
          await connection.execute(
            `INSERT INTO user_departments (user_id, department_id) VALUES ${ph}`,
            userData.departmentIds.flatMap(deptId => [userId, deptId])
          );
        }
        if (userData.skillIds && userData.skillIds.length > 0) {
          const ph = userData.skillIds.map(() => '(?, ?)').join(', ');
          await connection.execute(
            `INSERT INTO user_skills (user_id, skill_id) VALUES ${ph}`,
            userData.skillIds.flatMap(skillId => [userId, skillId])
          );
        }
        const invitationLink = userData.sendInvitation
          ? await this.passwordTokens.invite(userId, connection)
          : undefined;
        await connection.commit();
        logger.info('User created: ' + userId);
        const newUser = await this.getUserById(userId);
        if (!newUser) throw new Error('Failed to retrieve created user');
        await this.audit.write({
          actorId: actorId ?? null,
          action: 'user.create',
          entityType: 'user',
          entityId: userId,
          description: `User created: ${userData.email}`,
          after: { email: userData.email, firstName: userData.firstName, lastName: userData.lastName },
        });
        return { ...newUser, invitationLink };
      } catch (error) {
        await connection.rollback();
        // Unique-key races (email, employee_id) surface as ER_DUP_ENTRY from the
        // driver; translate them into the domain conflict the caller expects.
        if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
          throw new ConflictError('Email or employee ID already exists');
        }
        logger.error('Failed to create user:', error);
        throw error;
      }
    });
  }

  async getUserById(id: number): Promise<User | null> {
    try {
      const [userRows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT id, email, first_name, last_name, employee_id, phone, position, hourly_rate, is_active, last_login, organization_name, created_at, updated_at,
                EXISTS(SELECT 1 FROM two_factor_methods m WHERE m.user_id = users.id AND m.enabled = 1) AS two_factor_enabled
           FROM users WHERE id = ?`,
        [id]
      );
      if (userRows.length === 0) return null;
      const row = userRows[0];
      const [[dRows], [sRows]] = await Promise.all([
        this.pool.execute<RowDataPacket[]>('SELECT d.id, d.name FROM departments d JOIN user_departments ud ON d.id = ud.department_id WHERE ud.user_id = ? LIMIT 1000', [id]),
        this.pool.execute<RowDataPacket[]>('SELECT s.id, s.name, s.description, s.is_active, s.created_at FROM skills s JOIN user_skills us ON s.id = us.skill_id WHERE us.user_id = ? LIMIT 1000', [id]),
      ]);
      const deptRows = dRows;
      const skillRows = sRows;
      return {
        id: row.id,
        email: row.email,
        firstName: row.first_name,
        lastName: row.last_name,
        employeeId: row.employee_id,
        phone: row.phone,
        position: row.position ?? undefined,
        hourlyRate: row.hourly_rate != null ? Number(row.hourly_rate) : undefined,
        isActive: Boolean(row.is_active),
        // Whether the account has two-factor enabled — NOT the secret, which
        // never leaves the server. Without this the enrolment UI cannot say
        // whether 2FA is already on, so the feature was unusable from the
        // application even though the endpoints all existed.
        twoFactorEnabled: Boolean(row.two_factor_enabled),
        lastLogin: row.last_login,
        organizationName: (row.organization_name as string | null) ?? null,
        departments: deptRows.map((d: any) => ({ id: d.id, name: d.name })),
        skills: skillRows.map((s: any) => ({ id: s.id, name: s.name, description: s.description, isActive: Boolean(s.is_active), createdAt: s.created_at })),
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    } catch (error) {
      logger.error('Failed to get user by ID:', error);
      throw error;
    }
  }

  async getUserByEmail(email: string): Promise<User | null> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
      if (rows.length === 0) return null;
      return this.getUserById(rows[0].id);
    } catch (error) {
      logger.error('Failed to get user by email:', error);
      throw error;
    }
  }

  async getAllUsers(filters?: {
    roleId?: number;
    departmentId?: number;
    /** Filter by department name (case-insensitive exact match). */
    departmentName?: string;
    isActive?: boolean;
    search?: string;
    /** When set, restricts results to users whose primary org-unit membership
     *  falls within the provided set. Pass `null` or omit for full access. */
    orgUnitIds?: number[];
  }, pagination?: { limit: number; offset: number }): Promise<User[]> {
    try {
      let query = `SELECT DISTINCT u.id, u.email, u.first_name, u.last_name, u.employee_id, u.phone,
        u.position, u.hourly_rate, u.is_active, u.last_login, u.created_at, u.updated_at,
        (SELECT d.name FROM departments d
         JOIN user_departments ud2 ON d.id = ud2.department_id
         WHERE ud2.user_id = u.id ORDER BY d.name ASC, d.id ASC LIMIT 1) AS department_name,
        (SELECT GROUP_CONCAT(d.id ORDER BY d.name ASC, d.id ASC) FROM departments d
         JOIN user_departments ud3 ON d.id = ud3.department_id
         WHERE ud3.user_id = u.id) AS department_ids
        FROM users u`;
      const conditions: string[] = [];
      const params: SqlParam[] = [];
      if (filters?.departmentId) {
        query += ' JOIN user_departments ud ON u.id = ud.user_id';
        conditions.push('ud.department_id = ?');
        params.push(filters.departmentId);
      }
      if (filters?.departmentName) {
        query += filters?.departmentId
          ? ''
          : ' JOIN user_departments ud ON u.id = ud.user_id';
        query += ' JOIN departments dept_f ON ud.department_id = dept_f.id';
        conditions.push('dept_f.name = ?');
        params.push(filters.departmentName);
      }
      if (filters?.roleId) {
        query += ' JOIN user_roles ur ON u.id = ur.user_id';
        conditions.push('ur.role_id = ?');
        params.push(filters.roleId);
      }
      // A subquery rather than a join, so a person in two units of the scope is
      // listed once; and an empty scope matches nobody (see AccessPolicy).
      const scope = memberCondition('u.id', filters?.orgUnitIds);
      if (scope) { conditions.push(scope.sql); params.push(...scope.params); }
      if (filters?.isActive !== undefined) {
        conditions.push('u.is_active = ?');
        params.push(filters.isActive ? 1 : 0);
      }
      if (filters?.search) {
        conditions.push('(u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ? OR u.employee_id LIKE ?)');
        const searchPattern = `%${filters.search}%`;
        params.push(searchPattern, searchPattern, searchPattern, searchPattern);
      }
      if (conditions.length > 0) query += ' WHERE ' + conditions.join(' AND ');
      // `u.id` breaks name ties: without a total order MySQL may return the
      // same row on two pages and skip another.
      query += ' ORDER BY u.last_name ASC, u.first_name ASC, u.id ASC';
      if (pagination) {
        query += ` ${limitOffsetClause(pagination)}`;
      } else {
        query += ' LIMIT 1000';
      }
      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);
      return rows.map((row: any) => ({
        id: row.id,
        email: row.email,
        firstName: row.first_name,
        lastName: row.last_name,
        employeeId: row.employee_id,
        phone: row.phone,
        position: row.position ?? undefined,
        hourlyRate: row.hourly_rate != null ? Number(row.hourly_rate) : undefined,
        isActive: Boolean(row.is_active),
        lastLogin: row.last_login,
        department: row.department_name ?? undefined,
        departmentIds: row.department_ids?.split(',').map(Number) ?? [],
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }));
    } catch (error) {
      logger.error('Failed to get all users:', error);
      throw error;
    }
  }

  async countUsers(filters?: {
    roleId?: number;
    departmentId?: number;
    departmentName?: string;
    isActive?: boolean;
    search?: string;
    orgUnitIds?: number[];
  }): Promise<number> {
    try {
      let query = 'SELECT COUNT(DISTINCT u.id) AS total FROM users u';
      const conditions: string[] = [];
      const params: SqlParam[] = [];
      if (filters?.departmentId) {
        query += ' JOIN user_departments ud ON u.id = ud.user_id';
        conditions.push('ud.department_id = ?');
        params.push(filters.departmentId);
      }
      if (filters?.departmentName) {
        query += filters?.departmentId ? '' : ' JOIN user_departments ud ON u.id = ud.user_id';
        query += ' JOIN departments dept_f ON ud.department_id = dept_f.id';
        conditions.push('dept_f.name = ?');
        params.push(filters.departmentName);
      }
      if (filters?.roleId) {
        query += ' JOIN user_roles ur ON u.id = ur.user_id';
        conditions.push('ur.role_id = ?');
        params.push(filters.roleId);
      }
      // A subquery rather than a join, so a person in two units of the scope is
      // listed once; and an empty scope matches nobody (see AccessPolicy).
      const scope = memberCondition('u.id', filters?.orgUnitIds);
      if (scope) { conditions.push(scope.sql); params.push(...scope.params); }
      if (filters?.isActive !== undefined) {
        conditions.push('u.is_active = ?');
        params.push(filters.isActive ? 1 : 0);
      }
      if (filters?.search) {
        conditions.push('(u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ? OR u.employee_id LIKE ?)');
        const searchPattern = `%${filters.search}%`;
        params.push(searchPattern, searchPattern, searchPattern, searchPattern);
      }
      if (conditions.length > 0) query += ' WHERE ' + conditions.join(' AND ');
      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);
      return Number(rows[0]?.total ?? 0);
    } catch (error) {
      logger.error('Failed to count users:', error);
      throw error;
    }
  }

  async updateUser(id: number, userData: UpdateUserRequest, actorId?: number | null): Promise<User> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        // Every fragment pushed below is a hardcoded string literal, never derived from
        // user-controlled input.  The UPDATE template is therefore not susceptible to
        // SQL injection through column-name interpolation.
        const updates: string[] = [];
        const values: SqlParam[] = [];
        let emailChanges = false;
        if (userData.email !== undefined) {
          const [holder] = await connection.execute<RowDataPacket[]>('SELECT id FROM users WHERE email = ? LIMIT 1', [userData.email]);
          if (holder.length > 0 && holder[0].id !== id) throw new ConflictError('Email already exists');
          emailChanges = holder.length === 0;
          updates.push('email = ?');
          values.push(userData.email);
        }
        if (userData.password !== undefined) {
          const passwordHash = await bcrypt.hash(userData.password, config.security.bcryptRounds);
          updates.push('password_hash = ?');
          values.push(passwordHash);
        }
        if (userData.firstName !== undefined) {
          updates.push('first_name = ?');
          values.push(userData.firstName);
        }
        if (userData.lastName !== undefined) {
          updates.push('last_name = ?');
          values.push(userData.lastName);
        }
        if (userData.employeeId !== undefined) {
          updates.push('employee_id = ?');
          values.push(userData.employeeId);
        }
        if (userData.phone !== undefined) {
          updates.push('phone = ?');
          values.push(userData.phone);
        }
        if (userData.position !== undefined) {
          updates.push('position = ?');
          values.push(userData.position || null);
        }
        if (userData.hourlyRate !== undefined) {
          updates.push('hourly_rate = ?');
          values.push(userData.hourlyRate);
        }
        if (userData.isActive !== undefined) {
          updates.push('is_active = ?');
          values.push(userData.isActive ? 1 : 0);
        }
        if (Object.prototype.hasOwnProperty.call(userData, 'organizationName')) {
          updates.push('organization_name = ?');
          values.push(userData.organizationName ?? null);
        }
        if (updates.length > 0) {
          values.push(id);
          await connection.execute(`UPDATE users SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, values);
        }
        // Replace unscoped role grants when roleIds is provided.
        if (userData.roleIds !== undefined) {
          await connection.execute(
            'DELETE FROM user_roles WHERE user_id = ? AND scope_org_unit_id IS NULL',
            [id]
          );
          if (userData.roleIds.length > 0) {
            const ph = userData.roleIds.map(() => '(?, ?, NULL)').join(', ');
            await connection.execute(
              `INSERT IGNORE INTO user_roles (user_id, role_id, scope_org_unit_id) VALUES ${ph}`,
              userData.roleIds.flatMap(roleId => [id, roleId])
            );
          }
        }
        if (userData.departmentIds !== undefined) {
          await connection.execute('DELETE FROM user_departments WHERE user_id = ?', [id]);
          const departmentIds = [...new Set(userData.departmentIds)];
          if (departmentIds.length > 0) {
            // Selected from both tables so that a missing user or department
            // is a 404, not a foreign-key fault.
            const [inserted] = await connection.execute<ResultSetHeader>(
              `INSERT INTO user_departments (user_id, department_id)
               SELECT u.id, d.id FROM users u JOIN departments d ON d.id IN (${departmentIds.map(() => '?').join(', ')})
                WHERE u.id = ?`,
              [...departmentIds, id]
            );
            if (inserted.affectedRows !== departmentIds.length) throw new NotFoundError('User or department not found');
          }
        }
        // A new password or a deactivation must end every existing session
        // (#818): a reset is how an administrator locks out whoever holds a
        // compromised account, and leaving its refresh tokens alive kept them
        // in for up to 30 days. Revoked in the same transaction, so the
        // credential and the sessions it vouched for never disagree.
        const endsSessions = userData.password !== undefined || userData.isActive === false;
        if (endsSessions) await this.refreshTokens.revokeAllForUser(id, connection);
        // A link sent to the old address, or before this password, must not work.
        if (userData.password !== undefined || emailChanges) await this.passwordTokens.revoke(id, connection);
        await connection.commit();
        // After the commit: invalidating first would let a concurrent request
        // re-cache the still-active account before the change landed.
        if (endsSessions) await invalidateAuthContext(id);
        logger.info('User updated: ' + id);
        const updatedUser = await this.getUserById(id);
        if (!updatedUser) throw new NotFoundError('User not found after update');
        await this.audit.write({
          actorId: actorId ?? null,
          action: 'user.update',
          entityType: 'user',
          entityId: id,
          description: `User updated: ${updatedUser.email}`,
          after: { email: updatedUser.email, firstName: updatedUser.firstName, lastName: updatedUser.lastName, isActive: updatedUser.isActive },
        });
        return updatedUser;
      } catch (error) {
        await connection.rollback();
        if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
          throw new ConflictError('Email or employee ID already exists');
        }
        logger.error('Failed to update user:', error);
        throw error;
      }
    });
  }

  /**
   * Sends an account that has never signed in a new invitation, replacing any
   * earlier one. Answers like `CreatedUser.invitationLink`.
   */
  async inviteUser(id: number, actorId: number): Promise<string | null> {
    const user = await this.getUserById(id);
    if (!user) throw new NotFoundError('User not found');
    if (!user.isActive || user.lastLogin) {
      throw new ConflictError('Only an active account that has never signed in can be invited');
    }
    const invitationLink = await withTransaction(this.pool, (conn) => this.passwordTokens.invite(id, conn));
    await this.audit.write({
      actorId,
      action: 'user.invite',
      entityType: 'user',
      entityId: id,
      description: `User invited: ${user.email}`,
    });
    return invitationLink;
  }

  async deleteUser(id: number, actorId?: number | null): Promise<boolean> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        const [exists] = await connection.execute<RowDataPacket[]>('SELECT id FROM users WHERE id = ? LIMIT 1', [id]);
        if ((exists as RowDataPacket[]).length === 0) throw new NotFoundError('User not found');
        await connection.execute('UPDATE users SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [id]);
        // Same as a deactivation through updateUser (#818).
        await this.refreshTokens.revokeAllForUser(id, connection);
        await connection.commit();
        await invalidateAuthContext(id);
        logger.info('User deleted: ' + id);
        await this.audit.write({
          actorId: actorId ?? null,
          action: 'user.delete',
          entityType: 'user',
          entityId: id,
          description: `User deactivated: ${id}`,
        });
        return true;
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to delete user:', error);
        throw error;
      }
    });
  }

  async updateUserSkills(userId: number, skillIds: number[]): Promise<boolean> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        await connection.execute('DELETE FROM user_skills WHERE user_id = ?', [userId]);
        if (skillIds.length > 0) {
          const ph = skillIds.map(() => '(?, ?)').join(', ');
          await connection.execute(
            `INSERT INTO user_skills (user_id, skill_id) VALUES ${ph}`,
            skillIds.flatMap(s => [userId, s])
          );
        }
        await connection.commit();
        logger.info('User skills updated: ' + userId);
        return true;
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to update user skills:', error);
        throw error;
      }
    });
  }

  private async getUserPasswordHash(userId: number): Promise<string | null> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        'SELECT password_hash FROM users WHERE id = ? LIMIT 1',
        [userId]
      );
      return rows.length > 0 ? (rows[0] as any).password_hash : null;
    } catch (error) {
      logger.error('Failed to get password hash:', error);
      return null;
    }
  }

  async verifyPassword(userId: number, password: string): Promise<boolean> {
    try {
      const hash = await this.getUserPasswordHash(userId);
      if (!hash) return false;
      return await bcrypt.compare(password, hash);
    } catch (error) {
      logger.error('Failed to verify password:', error);
      return false;
    }
  }

  async validatePassword(email: string, password: string): Promise<User | null> {
    const user = await this.getUserByEmail(email);
    if (!user || !user.isActive) return null;
    const isValid = await this.verifyPassword(user.id, password);
    if (!isValid) return null;
    await this.pool.execute('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?', [user.id]);
    logger.info('User logged in: ' + email);
    return user;
  }

  async getUsersByDepartment(departmentId: number): Promise<User[]> {
    return this.getAllUsers({ departmentId, isActive: true });
  }

  async getUsersByRoleId(roleId: number): Promise<User[]> {
    return this.getAllUsers({ roleId, isActive: true });
  }

  async getUserStatistics(): Promise<{ total: number; active: number; inactive: number; byRole: Array<{ role: string; count: number }> }> {
    try {
      const [totalRows] = await this.pool.execute<RowDataPacket[]>('SELECT COUNT(*) as count FROM users');
      const [activeRows] = await this.pool.execute<RowDataPacket[]>('SELECT COUNT(*) as count FROM users WHERE is_active = 1');
      // Headcount per role, derived from role assignments (a user may hold
      // more than one role and therefore count under several role names).
      const [roleRows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT r.name AS role, COUNT(DISTINCT ur.user_id) AS count
           FROM roles r
           LEFT JOIN user_roles ur ON ur.role_id = r.id
           GROUP BY r.id
           ORDER BY r.name ASC`
      );
      return {
        total: totalRows[0].count || 0,
        active: activeRows[0].count || 0,
        inactive: (totalRows[0].count || 0) - (activeRows[0].count || 0),
        byRole: roleRows.map((row: any) => ({ role: row.role, count: row.count || 0 }))
      };
    } catch (error) {
      logger.error('Failed to get user statistics:', error);
      throw error;
    }
  }

  /**
   * Returns the users the given actor may list.
   *
   * Users whose management is unrestricted (they hold the `settings.manage`
   * administrator permission) see everyone; otherwise the listing is scoped to
   * the departments the actor manages. Fine-grained org-subtree scoping across
   * all resources is tracked as a follow-up (hierarchical access scoping).
   *
   * Implemented as a single query (no per-user round-trip) so the listing
   * stays O(1) in DB calls regardless of the team size. Optional search and
   * departmentId filters are pushed into SQL to avoid in-memory filtering on
   * the full result set.
   */
  async getUsersForManager(
    actor: User,
    filters: { search?: string; departmentId?: number } = {},
    pagination?: { limit: number; offset: number }
  ): Promise<User[]> {
    try {
      if (actor.permissions?.includes('settings.manage')) return this.getAllUsers(filters, pagination);

      const params: (string | number)[] = [actor.id];
      let sql = `SELECT DISTINCT u.id, u.email, u.first_name, u.last_name,
                u.employee_id, u.phone, u.position, u.hourly_rate, u.is_active, u.last_login,
                u.created_at, u.updated_at,
                d.name AS department_name
         FROM users u
         JOIN user_departments ud ON u.id = ud.user_id
         JOIN departments d ON ud.department_id = d.id
         WHERE d.manager_id = ?`;

      if (filters.search) {
        sql += ` AND (u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ? OR u.employee_id LIKE ?)`;
        const term = `%${filters.search}%`;
        params.push(term, term, term, term);
      }

      if (filters.departmentId) {
        sql += ` AND ud.department_id = ?`;
        params.push(filters.departmentId);
      }

      sql += ` ORDER BY u.last_name ASC, u.first_name ASC, u.id ASC`;
      if (pagination) {
        sql += ` ${limitOffsetClause(pagination)}`;
      } else {
        sql += ` LIMIT 1000`;
      }

      const [userRows] = await this.pool.execute<RowDataPacket[]>(sql, params);

      return userRows.map((row: any) => ({
        id: row.id,
        email: row.email,
        firstName: row.first_name,
        lastName: row.last_name,
        employeeId: row.employee_id,
        phone: row.phone,
        position: row.position ?? undefined,
        hourlyRate: row.hourly_rate != null ? Number(row.hourly_rate) : undefined,
        isActive: Boolean(row.is_active),
        lastLogin: row.last_login,
        department: row.department_name ?? undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    } catch (error) {
      logger.error('Failed to get users for manager:', error);
      throw error;
    }
  }

  async countUsersForManager(
    actor: User,
    filters: { search?: string; departmentId?: number } = {}
  ): Promise<number> {
    if (actor.permissions?.includes('settings.manage')) return this.countUsers(filters);
    try {
      const params: (string | number)[] = [actor.id];
      let sql = `SELECT COUNT(DISTINCT u.id) AS total
         FROM users u
         JOIN user_departments ud ON u.id = ud.user_id
         JOIN departments d ON ud.department_id = d.id
         WHERE d.manager_id = ?`;

      if (filters.search) {
        sql += ` AND (u.first_name LIKE ? OR u.last_name LIKE ? OR u.email LIKE ? OR u.employee_id LIKE ?)`;
        const term = `%${filters.search}%`;
        params.push(term, term, term, term);
      }

      if (filters.departmentId) {
        sql += ` AND ud.department_id = ?`;
        params.push(filters.departmentId);
      }

      const [rows] = await this.pool.execute<RowDataPacket[]>(sql, params);
      return Number(rows[0]?.total ?? 0);
    } catch (error) {
      logger.error('Failed to count users for manager:', error);
      throw error;
    }
  }
}
