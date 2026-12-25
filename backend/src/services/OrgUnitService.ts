/**
 * Organizational unit hierarchy + membership.
 *
 * The org tree (`org_units`) is the backbone for policy scoping and
 * approvals. A user can belong to multiple units via `user_org_units` but
 * exactly one membership is `is_primary = TRUE` (enforced here).
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { withTransaction } from '../utils/transaction';
import { personNameSql } from '../utils/sql';
import { ConflictError, NotFoundError } from '../errors';
import { logger } from '../config/logger';
import { AuditLogService } from './AuditLogService';
import { EmployeeLoanService } from './EmployeeLoanService';

interface OrgUnit {
  id: number;
  name: string;
  description: string | null;
  parentId: number | null;
  managerUserId: number | null;
  managerName: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

interface OrgUnitNode extends OrgUnit {
  children: OrgUnitNode[];
}

interface UserOrgUnit {
  id: number;
  userId: number;
  userName: string;
  orgUnitId: number;
  isPrimary: boolean;
  assignedAt: string;
}

interface OrgUnitMemberDetail {
  userId: number;
  firstName: string;
  lastName: string;
  email: string;
  position: string | null;
  isPrimary: boolean;
  /**
   * True when this person is not a `user_org_units` member of the unit but is
   * here on an approved loan active today (see EmployeeLoanService). Never
   * true together with `isPrimary`, which only ever describes real
   * membership.
   */
  onLoan: boolean;
}

interface ManagerRef {
  id: number;
  firstName: string;
  lastName: string;
  email: string;
}

export interface ManagerChainLink {
  unitId: number;
  unitName: string;
  manager: ManagerRef | null;
}

interface CreateOrgUnitInput {
  name: string;
  description?: string;
  parentId?: number | null;
  managerUserId?: number | null;
}

interface UpdateOrgUnitInput {
  name?: string;
  description?: string | null;
  parentId?: number | null;
  managerUserId?: number | null;
  isActive?: boolean;
}

const UNIT_COLUMNS = `org_units.*, ${personNameSql('org_units.manager_user_id')} AS manager_name`;
const MEMBERSHIP_COLUMNS = `user_org_units.*, ${personNameSql('user_org_units.user_id')} AS user_name`;

// Module-level 60-second TTL cache for the org unit tree.
let _treeCache: { data: OrgUnitNode[]; expiresAt: number } | null = null;

const mapUnit = (row: RowDataPacket): OrgUnit => ({
  id: row.id as number,
  name: row.name as string,
  description: (row.description as string | null) ?? null,
  parentId: (row.parent_id as number | null) ?? null,
  managerUserId: (row.manager_user_id as number | null) ?? null,
  managerName: (row.manager_name as string | null) ?? null,
  isActive: Boolean(row.is_active),
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

const mapMembership = (row: RowDataPacket): UserOrgUnit => ({
  id: row.id as number,
  userId: row.user_id as number,
  userName: row.user_name as string,
  orgUnitId: row.org_unit_id as number,
  isPrimary: Boolean(row.is_primary),
  assignedAt: row.assigned_at as string,
});

export class OrgUnitService {
  private audit: AuditLogService;
  private loans: EmployeeLoanService;
  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
    this.loans = new EmployeeLoanService(pool);
  }

  async list(): Promise<OrgUnit[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${UNIT_COLUMNS} FROM org_units ORDER BY parent_id IS NULL DESC, name ASC`
    );
    return rows.map(mapUnit);
  }

  async getById(id: number): Promise<OrgUnit | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${UNIT_COLUMNS} FROM org_units WHERE id = ? LIMIT 1`,
      [id]
    );
    return rows.length === 0 ? null : mapUnit(rows[0]);
  }

  /** Returns the org tree as a forest of nodes (multiple roots are allowed). Cached for 60 s. */
  async tree(): Promise<OrgUnitNode[]> {
    if (_treeCache !== null && Date.now() < _treeCache.expiresAt) {
      return _treeCache.data;
    }
    const all = await this.list();
    const byId = new Map<number, OrgUnitNode>();
    all.forEach((u) => byId.set(u.id, { ...u, children: [] }));
    const roots: OrgUnitNode[] = [];
    byId.forEach((node) => {
      if (node.parentId !== null && byId.has(node.parentId)) {
        byId.get(node.parentId)!.children.push(node);
      } else {
        roots.push(node);
      }
    });
    _treeCache = { data: roots, expiresAt: Date.now() + 60_000 };
    return roots;
  }

  async create(input: CreateOrgUnitInput): Promise<OrgUnit> {
    if (!input.name?.trim()) throw new ConflictError('name is required');
    if (input.parentId !== undefined && input.parentId !== null) {
      const parent = await this.getById(input.parentId);
      if (!parent) throw new NotFoundError('parent org unit not found');
    }
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO org_units (name, description, parent_id, manager_user_id)
       VALUES (?, ?, ?, ?)`,
      [
        input.name.trim(),
        input.description ?? null,
        input.parentId ?? null,
        input.managerUserId ?? null,
      ]
    );
    const created = await this.getById(res.insertId);
    if (!created) throw new Error('Failed to create org unit');
    _treeCache = null;
    logger.info(`Org unit created: id=${created.id} name="${created.name}"`);
    return created;
  }

  async update(id: number, patch: UpdateOrgUnitInput, actorId?: number | null): Promise<OrgUnit> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Org unit not found');
    if (patch.parentId !== undefined && patch.parentId !== null) {
      if (patch.parentId === id) throw new ConflictError('parent_id cannot equal id');
      // Prevent simple cycles by walking up the proposed parent.
      let cur: number | null = patch.parentId;
      const seen = new Set<number>([id]);
      while (cur !== null) {
        const curId: number = cur;
        if (seen.has(curId)) throw new ConflictError('cycle detected in parent chain');
        seen.add(curId);
        const result = await this.pool.execute<RowDataPacket[]>(
          `SELECT parent_id FROM org_units WHERE id = ? LIMIT 1`,
          [curId]
        );
        const parentRows: RowDataPacket[] = result[0];
        if (parentRows.length === 0) throw new NotFoundError('parent org unit not found');
        cur = (parentRows[0].parent_id as number | null) ?? null;
      }
    }
    const merged: OrgUnit = {
      ...existing,
      name: patch.name ?? existing.name,
      description: patch.description !== undefined ? patch.description : existing.description,
      parentId: patch.parentId !== undefined ? patch.parentId : existing.parentId,
      managerUserId:
        patch.managerUserId !== undefined ? patch.managerUserId : existing.managerUserId,
      isActive: patch.isActive ?? existing.isActive,
    };
    await this.pool.execute(
      `UPDATE org_units
          SET name = ?, description = ?, parent_id = ?, manager_user_id = ?, is_active = ?
        WHERE id = ?`,
      [
        merged.name,
        merged.description,
        merged.parentId,
        merged.managerUserId,
        merged.isActive ? 1 : 0,
        id,
      ]
    );
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to refresh org unit');
    _treeCache = null;

    // `before`/`after` carry the RESOLVED state, not the raw patch: the
    // request may touch only one field (e.g. just managerUserId — an
    // appointment), and a patch-shaped audit entry would leave "what was the
    // manager before this?" unanswerable from the trail, which is exactly the
    // question a headship change needs answered.
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'org_unit.update',
      entityType: 'org_unit',
      entityId: id,
      description: `Org unit ${id} updated`,
      before: {
        name: existing.name,
        description: existing.description,
        parentId: existing.parentId,
        managerUserId: existing.managerUserId,
        isActive: existing.isActive,
      },
      after: {
        name: merged.name,
        description: merged.description,
        parentId: merged.parentId,
        managerUserId: merged.managerUserId,
        isActive: merged.isActive,
      },
    });
    return refreshed;
  }

  async remove(id: number): Promise<void> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Org unit not found');
    const [[{ in_use: inUse }]] = await this.pool.execute<RowDataPacket[]>(
      `SELECT EXISTS (SELECT 1 FROM org_units WHERE parent_id = ?)
           OR EXISTS (SELECT 1 FROM user_org_units WHERE org_unit_id = ?)
           OR EXISTS (SELECT 1 FROM employee_loans WHERE ? IN (from_org_unit_id, to_org_unit_id))
           OR EXISTS (SELECT 1 FROM responsibility_rules WHERE responsible_org_unit_id = ?) AS in_use`,
      [id, id, id, id]
    );
    if (inUse) {
      throw new ConflictError(
        'This org unit has sub-units, members, loans or responsibility rules, so it cannot be deleted. Deactivate it instead.'
      );
    }
    await this.pool.execute(`DELETE FROM org_units WHERE id = ?`, [id]);
    _treeCache = null;
  }

  // -------- Memberships --------

  async listMembers(orgUnitId: number): Promise<UserOrgUnit[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${MEMBERSHIP_COLUMNS} FROM user_org_units WHERE org_unit_id = ? ORDER BY is_primary DESC, user_id ASC`,
      [orgUnitId]
    );
    return rows.map(mapMembership);
  }

  async listForUser(userId: number): Promise<UserOrgUnit[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${MEMBERSHIP_COLUMNS} FROM user_org_units WHERE user_id = ? ORDER BY is_primary DESC`,
      [userId]
    );
    return rows.map(mapMembership);
  }

  async getPrimaryUnitForUser(userId: number): Promise<OrgUnit | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${UNIT_COLUMNS}
         FROM org_units
         JOIN user_org_units uou ON uou.org_unit_id = org_units.id
        WHERE uou.user_id = ? AND uou.is_primary = 1
        LIMIT 1`,
      [userId]
    );
    return rows.length === 0 ? null : mapUnit(rows[0]);
  }

  /**
   * Members of a unit, with display-ready user details (name/email/position).
   *
   * Includes anyone on an approved loan into this unit active today,
   * appended after real members and flagged `onLoan` — a manager borrowing a
   * person for two weeks wants to see them on the roster, not just have them
   * pass eligibility checks invisibly. A membership row always wins over a
   * loan for the same user, since real membership is the more specific fact.
   */
  async listMembersDetailed(orgUnitId: number): Promise<OrgUnitMemberDetail[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT u.id AS user_id, u.first_name, u.last_name, u.email, u.position, uou.is_primary
         FROM user_org_units uou
         JOIN users u ON u.id = uou.user_id
        WHERE uou.org_unit_id = ?
        ORDER BY uou.is_primary DESC, u.last_name ASC, u.first_name ASC`,
      [orgUnitId]
    );
    const members: OrgUnitMemberDetail[] = rows.map((r: any) => ({
      userId: r.user_id,
      firstName: r.first_name,
      lastName: r.last_name,
      email: r.email,
      position: r.position ?? null,
      isPrimary: Boolean(r.is_primary),
      onLoan: false,
    }));

    const memberIds = new Set(members.map((m) => m.userId));
    const activeLoans = await this.loans.listLoansInto(orgUnitId);
    const loanedUserIds = [...new Set(activeLoans.map((l) => l.userId))].filter(
      (id) => !memberIds.has(id)
    );
    if (loanedUserIds.length > 0) {
      const placeholders = loanedUserIds.map(() => '?').join(', ');
      const [loanedRows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT id AS user_id, first_name, last_name, email, position
           FROM users WHERE id IN (${placeholders})
          ORDER BY last_name ASC, first_name ASC`,
        loanedUserIds
      );
      for (const r of loanedRows as any[]) {
        members.push({
          userId: r.user_id,
          firstName: r.first_name,
          lastName: r.last_name,
          email: r.email,
          position: r.position ?? null,
          isPrimary: false,
          onLoan: true,
        });
      }
    }

    return members;
  }

  /**
   * The chain of superiors for a user: starting from their primary org unit,
   * walks up `parent_id` to the root, resolving each unit's `manager_user_id`
   * to a name. Index 0 is the user's own unit's manager (their most direct
   * superior); the last entry is the top of the tree (e.g. general manager).
   * A unit with no manager assigned yields `manager: null` for that link —
   * the chain still continues past it to the next ancestor.
   */
  async getManagerChain(userId: number): Promise<ManagerChainLink[]> {
    const primary = await this.getPrimaryUnitForUser(userId);
    if (!primary) return [];

    const chain: ManagerChainLink[] = [];
    let current: OrgUnit | null = primary;
    const seen = new Set<number>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      let manager: ManagerRef | null = null;
      if (current.managerUserId !== null) {
        const [rows] = await this.pool.execute<RowDataPacket[]>(
          `SELECT id, first_name, last_name, email FROM users WHERE id = ? LIMIT 1`,
          [current.managerUserId]
        );
        if (rows.length > 0) {
          manager = {
            id: rows[0].id as number,
            firstName: rows[0].first_name as string,
            lastName: rows[0].last_name as string,
            email: rows[0].email as string,
          };
        }
      }
      chain.push({ unitId: current.id, unitName: current.name, manager });
      current = current.parentId !== null ? await this.getById(current.parentId) : null;
    }
    return chain;
  }

  /**
   * Serializes membership changes for one person (#964).
   *
   * Placing someone ran `UPDATE … SET is_primary = 0 WHERE user_id = ?` and
   * then an INSERT. The UPDATE is a range scan, so it took next-key and gap
   * locks — including, for someone with no membership yet, the gap at the end
   * of the index that every other newcomer shares — and the INSERT then
   * needed an insert-intention lock in a gap another transaction held: a
   * deadlock InnoDB resolved by failing one request with 500 (61 of 130
   * placements at concurrency 16).
   *
   * Two changes remove the cycle rather than retry around it:
   *
   *   - the person's `users` row is locked first, so every membership change
   *     for one person queues on that single lock before touching
   *     `user_org_units`. The `users` row rather than the membership rows
   *     because those may not exist yet, and a lock on rows that do not
   *     exist is a gap lock — the very thing that deadlocked;
   *   - the demotion locks only the rows it changes, by primary key (see
   *     demotePrimaries), so no transaction holds a range lock another one's
   *     INSERT could need.
   *
   * What remains is the backstop: `withTransaction` re-runs a transaction
   * that still loses a lock conflict.
   */
  private async lockPersonMemberships(conn: PoolConnection, userId: number): Promise<void> {
    await conn.execute(`SELECT id FROM users WHERE id = ? FOR UPDATE`, [userId]);
  }

  /**
   * Clears the person's current primary flag, locking exact rows only.
   *
   * The SELECT is a plain consistent read, which takes no locks at all; it is
   * safe because the caller already holds the person's `users` row lock —
   * every writer of this person's memberships queues on it — and because it
   * is the transaction's first consistent read, taken after that lock was
   * granted, so it sees everything the previous holder committed. The UPDATE
   * then names rows by primary key, which locks those records and no gap.
   */
  private async demotePrimaries(conn: PoolConnection, userId: number): Promise<void> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT id FROM user_org_units WHERE user_id = ? AND is_primary = 1`,
      [userId]
    );
    if (rows.length === 0) return;
    await conn.execute(
      `UPDATE user_org_units SET is_primary = 0 WHERE id IN (${rows.map(() => '?').join(', ')})`,
      rows.map((r) => r.id)
    );
  }

  /** Adds a membership (idempotent on the unique key). */
  async addMember(
    userId: number,
    orgUnitId: number,
    isPrimary = false,
    actorId?: number
  ): Promise<UserOrgUnit> {
    await withTransaction(this.pool, async (conn) => {
      await this.lockPersonMemberships(conn, userId);
      if (isPrimary) await this.demotePrimaries(conn, userId);
      await conn.execute(
        `INSERT INTO user_org_units (user_id, org_unit_id, is_primary)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE is_primary = VALUES(is_primary)`,
        [userId, orgUnitId, isPrimary ? 1 : 0]
      );
    });
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${MEMBERSHIP_COLUMNS} FROM user_org_units WHERE user_id = ? AND org_unit_id = ? LIMIT 1`,
      [userId, orgUnitId]
    );
    if (rows.length === 0) throw new NotFoundError('Membership not found after insert');
    const membership = mapMembership(rows[0]);
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'org_unit.member_add',
      entityType: 'user_org_unit',
      entityId: orgUnitId,
      description: `User ${userId} added to org unit ${orgUnitId}${isPrimary ? ' (primary)' : ''}`,
      after: { userId, orgUnitId, isPrimary },
    });
    return membership;
  }

  async setPrimary(userId: number, orgUnitId: number, actorId?: number): Promise<void> {
    // Same lock order as addMember, so a placement and a primary change for
    // one person queue on each other instead of deadlocking.
    await withTransaction(this.pool, async (conn) => {
      await this.lockPersonMemberships(conn, userId);
      await this.demotePrimaries(conn, userId);
      const [res] = await conn.execute<ResultSetHeader>(
        `UPDATE user_org_units SET is_primary = 1
          WHERE user_id = ? AND org_unit_id = ?`,
        [userId, orgUnitId]
      );
      if (res.affectedRows === 0) throw new NotFoundError('Membership not found');
    });
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'org_unit.primary_set',
      entityType: 'user_org_unit',
      entityId: orgUnitId,
      description: `Primary org unit set for user ${userId} → org unit ${orgUnitId}`,
      after: { userId, orgUnitId, isPrimary: true },
    });
  }

  async removeMember(userId: number, orgUnitId: number, actorId?: number): Promise<void> {
    await this.pool.execute(
      `DELETE FROM user_org_units WHERE user_id = ? AND org_unit_id = ?`,
      [userId, orgUnitId]
    );
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'org_unit.member_remove',
      entityType: 'user_org_unit',
      entityId: orgUnitId,
      description: `User ${userId} removed from org unit ${orgUnitId}`,
      before: { userId, orgUnitId },
    });
  }
}
