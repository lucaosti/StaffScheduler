/**
 * Assignment service — the public API for putting a person on a shift.
 *
 * WHY THIS IS THREE CLASSES AND NOT ONE. `AssignmentService` had grown to hold
 * conflict checking, status-transition SQL and cross-cutting concerns in the
 * same file, which made every one of them harder to test in isolation. The
 * split is drawn along ONE line, and it is worth stating because the file names
 * alone do not reveal it:
 *
 *   - {@link AssignmentValidator} answers read-only questions — does this
 *     person already work an overlapping shift, are they available that day.
 *     No writes, no transactions, so it can be exercised against a fixture
 *     database without setting anything up to tear down.
 *   - {@link AssignmentOrchestrator} owns the status-lifecycle SQL (confirm,
 *     cancel, decline, complete) and the read-only aggregates over
 *     `shift_assignments`. It is deliberately ACTOR-UNAWARE: its methods take
 *     an id and nothing else.
 *   - this class is the only layer that knows WHO is acting, and therefore the
 *     only one that writes audit rows.
 *
 * That last point is the actual seam. The actor is a request-level fact, and
 * pushing it down into the transition SQL would mean every internal caller —
 * the optimizer, a bulk import, a test — inventing an actor to satisfy a
 * signature, which is how audit trails come to be full of synthetic entries
 * that attribute a machine decision to a person. Keeping the orchestrator
 * actor-free means an audit row exists exactly when a human action caused it.
 *
 * The delegating methods at the bottom are therefore not indirection for its
 * own sake: each wraps a transition with the audit write that transition
 * deserves, and the pairing is the point.
 *
 * WHY `bulkCreateAssignments` SWALLOWS PER-ROW FAILURES. It creates what it can
 * and logs the rest rather than aborting. Its callers are bulk paths where one
 * unassignable person must not discard the other forty-nine; the returned array
 * is the authoritative record of what was actually created, so a caller that
 * needs the failures compares lengths rather than catching.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { usingConnection, withTransaction } from '../utils/transaction';
import { limitOffsetClause } from '../utils/sql';
import { ShiftAssignment, CreateAssignmentRequest, SqlParam } from '../types';
import { AssignmentRuleViolationError, ConflictError, NotFoundError, ValidationError } from '../errors';
import { logger } from '../config/logger';
import {
  evaluateAssignmentCompliance,
  recordComplianceViolations,
  type ComplianceViolation,
} from './ComplianceEngine';
import { PolicyValidator } from './PolicyValidator';
import { AssignmentValidator } from './AssignmentValidator';
import { AssignmentOrchestrator } from './AssignmentOrchestrator';
import { AuditLogService } from './AuditLogService';
import { WebhookService } from './WebhookService';
import { DateUtils } from '../utils';
import { unitCondition, visibleSchedule } from './access/AccessPolicy';

/** Filters accepted by the assignment listing, mirrored by the route's query schema. */
export interface AssignmentFilters {
  /** The caller's org-unit scope (AccessPolicy.scopeFilter); absent = unrestricted. */
  orgUnitIds?: number[];
  /** Units whose drafts are included (AccessPolicy.draftUnits); absent = all. */
  draftUnitIds?: number[];
  shiftId?: number;
  userId?: number;
  scheduleId?: number;
  departmentId?: number;
  status?: string;
  startDate?: string;
  endDate?: string;
}

/**
 * Rows an unpaginated listing may return before it refuses. Chosen to be large
 * enough for any plausible single-department, single-period view and far below
 * the point where the four-way join becomes a memory problem.
 */
const MAX_UNPAGINATED_ROWS = 5000;

/**
 * Builds the shared WHERE clause for the list and count queries.
 *
 * Both must apply exactly the same predicates, or the pagination envelope
 * reports a total that does not match the rows returned. Deriving them from one
 * function makes that impossible rather than merely unlikely.
 */
const buildAssignmentFilters = (
  filters?: AssignmentFilters
): { where: string; params: (string | number)[] } => {
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters?.shiftId) { conditions.push('sa.shift_id = ?'); params.push(filters.shiftId); }
  if (filters?.userId) { conditions.push('sa.user_id = ?'); params.push(filters.userId); }
  if (filters?.scheduleId) { conditions.push('s.schedule_id = ?'); params.push(filters.scheduleId); }
  if (filters?.departmentId) { conditions.push('s.department_id = ?'); params.push(filters.departmentId); }
  if (filters?.status) { conditions.push('sa.status = ?'); params.push(filters.status); }
  if (filters?.startDate) { conditions.push('s.date >= ?'); params.push(filters.startDate); }
  if (filters?.endDate) { conditions.push('s.date <= ?'); params.push(filters.endDate); }
  // Org-unit scope through the shift's department; a subquery because the
  // count query does not join `departments`. An empty scope matches nothing.
  const scope = unitCondition('org_unit_id', filters?.orgUnitIds);
  if (scope) {
    conditions.push(`s.department_id IN (SELECT id FROM departments WHERE ${scope.sql})`);
    params.push(...scope.params);
  }
  if (filters?.draftUnitIds) conditions.push(visibleSchedule(filters.draftUnitIds));

  return { where: conditions.length > 0 ? ' WHERE ' + conditions.join(' AND ') : '', params };
};

export class AssignmentService {
  private policyValidator: PolicyValidator;
  private validator: AssignmentValidator;
  private orchestrator: AssignmentOrchestrator;
  private audit: AuditLogService;
  private webhooks: WebhookService;

  constructor(private pool: Pool) {
    this.policyValidator = new PolicyValidator(pool);
    this.validator = new AssignmentValidator(pool);
    this.orchestrator = new AssignmentOrchestrator(pool);
    this.audit = new AuditLogService(pool);
    this.webhooks = new WebhookService(pool);
  }

  /** See ScheduleService.resolveOrganization — same best-effort lookup, same reasoning. */
  private async resolveOrganization(actorId?: number | null): Promise<string | null> {
    if (!actorId) return null;
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT organization_name FROM users WHERE id = ? LIMIT 1`,
      [actorId]
    );
    return (rows[0]?.organization_name as string | null) ?? null;
  }

  async createAssignment(assignmentData: CreateAssignmentRequest): Promise<ShiftAssignment> {
    let refused: ComplianceViolation[] = [];
    try {
      const assignmentId = await withTransaction(this.pool, async (connection) => {
        // WHY TWO ROW LOCKS, TAKEN BEFORE ANY READ (#829).
        //
        // Every check below is "read the current state, then insert": the
        // shift's capacity, and the person's overlapping shifts, rest,
        // availability and working-time limits. Under concurrency such a check
        // is only sound if no other transaction can insert what it is looking
        // for between the read and the commit. Two locks make that so:
        //
        //   - the SHIFT row serializes every booking onto one shift, which is
        //     what makes the capacity check sound;
        //   - the PERSON's `users` row serializes every booking of one person,
        //     which is what makes the overlap and limit checks sound. Without
        //     it, K requests booking one person onto K overlapping shifts each
        //     read "no conflict" — none could see the others' uncommitted
        //     inserts — and all K committed (8–16 concurrent requests reproduced
        //     it every round in the load harness).
        //
        // Both are taken FIRST, shift then person, in every booking: a fixed
        // order, so two bookings cannot each hold the lock the other waits for.
        // And before any plain read, because under REPEATABLE READ the
        // transaction's snapshot is fixed by its first non-locking read — had
        // the capacity COUNT run before the person lock, a request that waited
        // on that lock would still check conflicts against the snapshot from
        // before the other booking committed. Once the lock is granted, every
        // read sees everything the previous holder committed.
        //
        // Every read runs on this connection: a second one from the pool may
        // never come, when the bookings waiting on these locks hold them all.
        //
        // Rejected: a unique constraint (it can express "not twice on one
        // shift", which exists, but not "no two overlapping shifts", a
        // relation between rows); a named lock (GET_LOCK is held per session,
        // not per transaction, so it outlives a rollback unless released by
        // hand on every path, and it is invisible to InnoDB's deadlock
        // detector); SERIALIZABLE isolation (it would turn the reads into
        // shared range locks and the concurrent bookings into deadlocks
        // rather than queueing them).
        const [shiftRows] = await connection.execute<RowDataPacket[]>(
          'SELECT * FROM shifts WHERE id = ? FOR UPDATE',
          [assignmentData.shiftId]
        );

        if (shiftRows.length === 0) throw new NotFoundError('Shift not found');

        const shift = shiftRows[0];

        const [userRows] = await connection.execute<RowDataPacket[]>(
          'SELECT id FROM users WHERE id = ? AND is_active = 1 FOR UPDATE',
          [assignmentData.userId]
        );

        if (userRows.length === 0) throw new NotFoundError('User not found or inactive');

        const [countRows] = await connection.execute<RowDataPacket[]>(
          `SELECT COUNT(*) AS current_assignments
             FROM shift_assignments
            WHERE shift_id = ? AND status IN ('pending', 'confirmed')`,
          [assignmentData.shiftId]
        );
        const currentAssignments = Number((countRows[0] as any).current_assignments);

        if (currentAssignments >= shift.max_staff) throw new ConflictError('Shift is already at maximum capacity');

        const conflicts = await this.validator.checkConflicts(
          assignmentData.userId,
          shift.date,
          shift.start_time,
          shift.end_time,
          connection
        );

        if (conflicts.length > 0) {
          throw new ConflictError(`User has conflicting assignment: ${conflicts[0].shiftDate} ${conflicts[0].startTime}-${conflicts[0].endTime}`);
        }

        const isAvailable = await this.validator.checkUserAvailability(
          assignmentData.userId,
          shift.date,
          connection
        );

        if (!isAvailable) throw new ConflictError('User is not available during this time');

        const [requiredSkills] = await connection.execute<RowDataPacket[]>(
          'SELECT skill_id FROM shift_skills WHERE shift_id = ?',
          [assignmentData.shiftId]
        );

        // If the shift requires skills, verify the user holds all of them.
        // execute() uses prepared statements that do not expand arrays, so
        // placeholders are built manually. When skillIds is empty the check
        // is skipped entirely — no skills required means no restriction.
        const skillIds = requiredSkills.map((rs: any) => rs.skill_id);
        if (skillIds.length > 0) {
          const placeholders = skillIds.map(() => '?').join(', ');
          const [userSkills] = await connection.execute<RowDataPacket[]>(
            `SELECT skill_id FROM user_skills WHERE user_id = ? AND skill_id IN (${placeholders})`,
            [assignmentData.userId, ...skillIds]
          );
          if ((userSkills as RowDataPacket[]).length < requiredSkills.length) {
            throw new ConflictError('User does not have all required skills for this shift');
          }
        }

        // Block the assignment if it would exceed configured compliance limits.
        const compliance = await evaluateAssignmentCompliance(connection, assignmentData.userId, {
          date:
            typeof shift.date === 'string' ? shift.date : DateUtils.fromMySQLDate(shift.date),
          startTime: shift.start_time,
          endTime: shift.end_time,
        });
        // Typed 409s carrying the rule (#830): a plain Error with an ad-hoc
        // `code` reached the client as 500 INTERNAL_ERROR with no rule named.
        if (!compliance.ok) {
          refused = compliance.violations;
          throw new AssignmentRuleViolationError(
            `Compliance violation: ${refused[0].message}`,
            `COMPLIANCE_${refused[0].code}`,
            refused
          );
        }

        const policyValidation = await this.policyValidator.validateAssignment(
          { userId: assignmentData.userId, shiftId: assignmentData.shiftId },
          connection
        );
        if (!policyValidation.ok) {
          const blocking = policyValidation.violations.filter((v) => !v.hasApprovedException);
          const head = blocking[0];
          throw new AssignmentRuleViolationError(
            `Policy violation: ${head?.message ?? 'Blocked by policy'}`,
            `POLICY_${head?.policyKey ?? 'VIOLATION'}`.toUpperCase(),
            policyValidation.violations
          );
        }

        // Pinned when, and only when, the schedule is already published.
        //
        // `is_pinned` means "someone has been told about this", and adding a
        // person to a live schedule is telling them. Leaving it false would let
        // the next re-solve move them freely, which is the same hole publishing
        // itself had — the column existed and nothing ever wrote it.
        //
        // Derived in the INSERT rather than read first and passed in: an extra
        // round-trip inside an open transaction buys nothing, and a schedule
        // published between the read and the write would produce an unpinned
        // commitment. `shifts.schedule_id` is NOT NULL, so the join always
        // matches and the row is always inserted.
        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO shift_assignments (shift_id, user_id, status, notes, is_pinned)
           SELECT ?, ?, 'pending', ?, sc.status = 'published'
             FROM shifts s
             JOIN schedules sc ON sc.id = s.schedule_id
            WHERE s.id = ?`,
          [
            assignmentData.shiftId,
            assignmentData.userId,
            assignmentData.notes || null,
            assignmentData.shiftId,
          ]
        );

        return result.insertId;
      });
      logger.info(`Assignment created successfully: ${assignmentId}`);

      const newAssignment = await this.getAssignmentById(assignmentId);
      if (!newAssignment) throw new Error('Failed to retrieve created assignment');
      await this.audit.write({
        actorId: assignmentData.actorId ?? null,
        action: 'assignment.create',
        entityType: 'shift_assignment',
        entityId: assignmentId,
        description: `Assignment created: user ${assignmentData.userId} on shift ${assignmentData.shiftId}`,
        justification: assignmentData.reason ?? null,
        after: { shiftId: assignmentData.shiftId, userId: assignmentData.userId, status: 'pending' },
      });
      return newAssignment;
    } catch (error) {
      if (refused.length > 0) await recordComplianceViolations(this.pool, assignmentData.userId, refused);
      logger.error('Failed to create assignment:', error);
      throw error;
    }
  }

  async getAssignmentById(id: number): Promise<ShiftAssignment | null> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT
          sa.id, sa.shift_id, sa.user_id, sa.status,
          sa.assigned_at, sa.confirmed_at, sa.notes,
          u.first_name, u.last_name, u.email,
          s.date, s.start_time, s.end_time, s.department_id,
          d.name as department_name
        FROM shift_assignments sa
        JOIN users u ON sa.user_id = u.id
        JOIN shifts s ON sa.shift_id = s.id
        JOIN departments d ON s.department_id = d.id
        WHERE sa.id = ?`,
        [id]
      );

      if (rows.length === 0) return null;

      const row = rows[0];
      return {
        id: row.id,
        shiftId: row.shift_id,
        userId: row.user_id,
        userName: `${row.first_name} ${row.last_name}`,
        userEmail: row.email,
        shiftDate: row.date,
        startTime: row.start_time,
        endTime: row.end_time,
        departmentId: row.department_id,
        departmentName: row.department_name,
        status: row.status,
        assignedAt: row.assigned_at,
        confirmedAt: row.confirmed_at,
        notes: row.notes
      };
    } catch (error) {
      logger.error('Failed to get assignment by ID:', error);
      throw error;
    }
  }

  /**
   * Lists assignments matching the given filters.
   *
   * WHY THERE IS A HARD CAP: `shift_assignments` is the fastest-growing table
   * in the system — it gains a row per person per shift, forever — and this
   * query joins it four ways. An unbounded `SELECT` here loads the entire
   * operational history into memory on a single request. Callers that need
   * more than `MAX_UNPAGINATED_ROWS` must either narrow the filters or use
   * `?page`/`?pageSize`.
   *
   * WHY IT REFUSES INSTEAD OF TRUNCATING: silently returning the first N rows
   * of a list the caller believes is complete is the failure mode that hides
   * missing assignments — the same reasoning applied to the audit export. An
   * explicit error is recoverable; a short list that looks whole is not.
   */
  async getAllAssignments(
    filters?: AssignmentFilters,
    pagination?: { limit: number; offset: number }
  ): Promise<ShiftAssignment[]> {
    try {
      let query = `
        SELECT
          sa.id, sa.shift_id, sa.user_id, sa.status,
          sa.assigned_at, sa.confirmed_at, sa.notes,
          u.first_name, u.last_name, u.email,
          s.date, s.start_time, s.end_time, s.department_id, s.schedule_id,
          d.name as department_name
        FROM shift_assignments sa
        JOIN users u ON sa.user_id = u.id
        JOIN shifts s ON sa.shift_id = s.id
        JOIN departments d ON s.department_id = d.id
      `;

      const { where, params } = buildAssignmentFilters(filters);
      query += where;
      // `sa.id` breaks ties between assignments on the same shift slot, so a
      // page boundary never repeats or skips a row.
      query += ' ORDER BY s.date ASC, s.start_time ASC, sa.id ASC';

      if (pagination) {
        query += ` ${limitOffsetClause(pagination)}`;
      } else {
        // Fetch one row beyond the cap so an overflow is detectable rather
        // than indistinguishable from an exactly-full page.
        query += ` LIMIT ${MAX_UNPAGINATED_ROWS + 1}`;
      }

      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);

      if (!pagination && rows.length > MAX_UNPAGINATED_ROWS) {
        throw new ValidationError(
          `Too many assignments match this query (more than ${MAX_UNPAGINATED_ROWS}). ` +
            'Narrow the filters or request a page with ?page and ?pageSize.'
        );
      }

      return rows.map((row: any) => ({
        id: row.id,
        shiftId: row.shift_id,
        userId: row.user_id,
        userName: `${row.first_name} ${row.last_name}`,
        userEmail: row.email,
        shiftDate: row.date,
        startTime: row.start_time,
        endTime: row.end_time,
        departmentId: row.department_id,
        departmentName: row.department_name,
        status: row.status,
        assignedAt: row.assigned_at,
        confirmedAt: row.confirmed_at,
        notes: row.notes
      }));
    } catch (error) {
      logger.error('Failed to get all assignments:', error);
      throw error;
    }
  }

  /** Total rows matching the same filters, for the pagination envelope. */
  async countAssignments(filters?: AssignmentFilters): Promise<number> {
    try {
      const { where, params } = buildAssignmentFilters(filters);
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT COUNT(*) AS total
         FROM shift_assignments sa
         JOIN shifts s ON sa.shift_id = s.id${where}`,
        params
      );
      return Number(rows[0]?.total ?? 0);
    } catch (error) {
      logger.error('Failed to count assignments:', error);
      throw error;
    }
  }

  async deleteAssignment(id: number, actorId?: number, reason?: string): Promise<boolean> {
    const snapshot = await this.getAssignmentById(id);
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        const [result] = await connection.execute<ResultSetHeader>(
          'DELETE FROM shift_assignments WHERE id = ?',
          [id]
        );
        if (result.affectedRows === 0) throw new NotFoundError('Assignment not found');
        await connection.commit();
        logger.info(`Assignment deleted successfully: ${id}`);
        await this.audit.write({
          actorId: actorId ?? null,
          action: 'assignment.delete',
          entityType: 'shift_assignment',
          entityId: id,
          description: `Assignment deleted`,
          justification: reason ?? null,
          before: snapshot ? { shiftId: snapshot.shiftId, userId: snapshot.userId, status: snapshot.status } : null,
        });
        return true;
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to delete assignment:', error);
        throw error;
      }
    });
  }

  async updateAssignment(id: number, updateData: { status?: string; notes?: string; actorId?: number; reason?: string }): Promise<ShiftAssignment> {
    try {
      const existing = await this.getAssignmentById(id);
      if (!existing) throw new NotFoundError('Assignment not found');

      const updates: string[] = [];
      const values: SqlParam[] = [];

      if (updateData.status) { updates.push('status = ?'); values.push(updateData.status); }
      if (updateData.notes !== undefined) { updates.push('notes = ?'); values.push(updateData.notes); }

      if (updates.length === 0) return existing;

      values.push(id);
      await this.pool.execute(
        `UPDATE shift_assignments SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        values
      );

      const updated = await this.getAssignmentById(id);
      if (!updated) throw new Error('Failed to retrieve updated assignment');
      logger.info(`Assignment ${id} updated successfully`);
      await this.audit.write({
        actorId: updateData.actorId ?? null,
        action: 'assignment.update',
        entityType: 'shift_assignment',
        entityId: id,
        description: `Assignment updated`,
        justification: updateData.reason ?? null,
        before: existing ? { status: existing.status, notes: existing.notes } : null,
        after: { status: updated.status, notes: updated.notes },
      });
      return updated;
    } catch (error) {
      logger.error('Error updating assignment:', error);
      throw error;
    }
  }

  async getAssignmentsByUser(userId: number, status?: string, draftUnitIds?: number[]): Promise<ShiftAssignment[]> {
    return this.getAllAssignments({ userId, status, draftUnitIds });
  }

  async getAssignmentsByShift(shiftId: number, status?: string): Promise<ShiftAssignment[]> {
    return this.getAllAssignments({ shiftId, status });
  }

  async bulkCreateAssignments(
    assignmentsOrShiftId: CreateAssignmentRequest[] | number,
    userIds?: number[]
  ): Promise<ShiftAssignment[]> {
    const created: ShiftAssignment[] = [];

    if (Array.isArray(assignmentsOrShiftId)) {
      for (const data of assignmentsOrShiftId) {
        try {
          created.push(await this.createAssignment(data));
        } catch (error) {
          logger.warn(`Failed to create assignment for shift ${data.shiftId}, user ${data.userId}:`, error);
        }
      }
      return created;
    }

    const shiftId = assignmentsOrShiftId;
    if (!userIds || userIds.length === 0) return created;

    for (const userId of userIds) {
      try {
        created.push(await this.createAssignment({ shiftId, userId }));
      } catch (error) {
        logger.warn(`Failed to assign user ${userId} to shift ${shiftId}:`, error);
      }
    }
    return created;
  }

  // ── Delegated to AssignmentValidator ──────────────────────────────────────

  async checkConflicts(userId: number, date: string | Date, startTime: string, endTime: string): Promise<any[]> {
    return this.validator.checkConflicts(userId, date, startTime, endTime);
  }

  async checkUserAvailability(userId: number, date: string): Promise<boolean> {
    return this.validator.checkUserAvailability(userId, date);
  }

  // ── Delegated to AssignmentOrchestrator ───────────────────────────────────

  async confirmAssignment(id: number, actorId?: number): Promise<ShiftAssignment> {
    const result = await this.orchestrator.confirmAssignment(id);
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'assignment.confirm',
      entityType: 'shift_assignment',
      entityId: id,
      description: `Assignment confirmed by user`,
      after: { status: 'confirmed' },
    });
    const organizationName = await this.resolveOrganization(actorId);
    if (organizationName) {
      this.webhooks
        .dispatch(organizationName, 'assignment.confirmed', {
          assignmentId: id,
          shiftId: result.shiftId,
          userId: result.userId,
        })
        .catch((err) => logger.warn('Webhook dispatch failed for assignment.confirmed', { error: err }));
    }
    return result;
  }

  async cancelAssignment(id: number, actorId?: number, reason?: string): Promise<ShiftAssignment> {
    const snapshot = await this.getAssignmentById(id);
    const result = await this.orchestrator.cancelAssignment(id);
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'assignment.cancel',
      entityType: 'shift_assignment',
      entityId: id,
      description: `Assignment cancelled`,
      justification: reason ?? null,
      before: snapshot ? { status: snapshot.status } : null,
      after: { status: 'cancelled' },
    });
    return result;
  }

  async declineAssignment(id: number, actorId?: number): Promise<ShiftAssignment> {
    const result = await this.orchestrator.declineAssignment(id);
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'assignment.decline',
      entityType: 'shift_assignment',
      entityId: id,
      description: `Assignment declined by user`,
      after: { status: 'declined' },
    });
    return result;
  }

  async completeAssignment(id: number, actorId?: number): Promise<ShiftAssignment> {
    const result = await this.orchestrator.completeAssignment(id);
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'assignment.complete',
      entityType: 'shift_assignment',
      entityId: id,
      description: `Assignment marked complete`,
      after: { status: 'completed' },
    });
    return result;
  }

  async getAssignmentStatistics(scheduleId: number): Promise<{
    totalAssignments: number;
    pendingAssignments: number;
    confirmedAssignments: number;
    cancelledAssignments: number;
    uniqueEmployees: number;
    averageAssignmentsPerEmployee: number;
  }> {
    return this.orchestrator.getAssignmentStatistics(scheduleId);
  }

  async getAssignmentsByDepartment(departmentId: number, status?: string): Promise<ShiftAssignment[]> {
    return this.orchestrator.getAssignmentsByDepartment(departmentId, status);
  }

  async getAvailableEmployeesForShift(shiftId: number): Promise<Array<{ userId: number; firstName: string; lastName: string; email: string }>> {
    return this.orchestrator.getAvailableEmployeesForShift(shiftId);
  }
}
