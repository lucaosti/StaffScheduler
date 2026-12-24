/**
 * Assignment service — the public API for putting a person on a shift.
 *
 * WHY THIS IS SPLIT. `AssignmentService` had grown to hold conflict checking,
 * status-transition SQL and cross-cutting concerns in the same file, which made
 * every one of them harder to test in isolation. The split is drawn along ONE
 * line, and it is worth stating because the file names alone do not reveal it:
 *
 *   - `findUnplaceable` (placement.ts) decides whether a person fits a shift,
 *     for a booking here as for every other writer that places people (#1225).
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

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { commit, usingConnection, withTransaction } from '../utils/transaction';
import type { AvailableEmployee } from '@staff-scheduler/shared';
import { assertNotCut, limitOffsetClause, liveShift, SHORT_OF_PEOPLE_SQL, UNPAGINATED_LIMIT } from '../utils/sql';
import { LACKS_POLICY_SKILL_SQL, LACKS_REQUIRED_SKILL_SQL } from './requiredSkills';
import { ShiftAssignment, CreateAssignmentRequest } from '../types';
import { AssignmentRuleViolationError, ConflictError, NotFoundError } from '../errors';
import { logger } from '../config/logger';
import { recordComplianceViolations, type ComplianceViolation } from './ComplianceEngine';
import { PolicyValidator } from './PolicyValidator';
import { AssignmentOrchestrator } from './AssignmentOrchestrator';
import { lockOpenShifts } from './archivedSchedules';
import { noticeTaken, withShiftNotices } from './shiftNotices';
import { AuditLogService } from './AuditLogService';
import { reopenCancelled } from './reopenCancelled';
import { WebhookService } from './WebhookService';
import { unitCondition, visibleSchedule } from './access/AccessPolicy';
import { assertNoRecords } from './assignmentRecords';
import { findUnplaceable, lockPersons, type Refusal } from './placement';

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
  /** Only people who could not be given the shift now, for want of a skill; worked shifts stay out. */
  lacksSkill?: 'true';
}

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
  if (filters?.lacksSkill) {
    conditions.push(`sa.status IN ('pending', 'confirmed') AND (${LACKS_REQUIRED_SKILL_SQL} OR ${LACKS_POLICY_SKILL_SQL})`);
  }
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

/** A refused booking as the errors its clients read, by code. */
const bookingError = ({ message, violations }: Refusal): Error => {
  const [first] = violations;
  if (first.code === 'SHIFT_GONE') return new NotFoundError('Shift not found');
  if (first.code === 'NOT_ACTIVE') return new NotFoundError('User not found or inactive');
  if (first.code === 'SKILL_POLICY') {
    return new AssignmentRuleViolationError(`Policy violation: ${message}`, 'POLICY_SKILL_REQUIRED', violations);
  }
  if (!('details' in first)) return new ConflictError(message);
  return new AssignmentRuleViolationError(`Compliance violation: ${first.message}`, `COMPLIANCE_${first.code}`, violations);
};

export class AssignmentService {
  private policyValidator: PolicyValidator;
  private orchestrator: AssignmentOrchestrator;
  private audit: AuditLogService;
  private webhooks: WebhookService;

  constructor(private pool: Pool) {
    this.policyValidator = new PolicyValidator(pool);
    this.orchestrator = new AssignmentOrchestrator(pool);
    this.audit = new AuditLogService(pool);
    this.webhooks = new WebhookService(pool);
  }

  /**
   * `taking`: the person takes an open shift for themselves. It must still be
   * published and short of people, and it is confirmed and told to the manager
   * in the same transaction, so neither a race nor a crash can leave it half done.
   */
  async createAssignment(assignmentData: CreateAssignmentRequest, taking = false): Promise<ShiftAssignment> {
    const status = taking ? 'confirmed' : 'pending';
    let refused: ComplianceViolation[] = [];
    try {
      const assignmentId = await withTransaction(this.pool, async (connection) => {
        // The locks keep what the check reads true until the commit (#829); their
        // order and why they come before any read: placement.ts. Every read uses
        // this connection: a second one may never come when the waiting bookings
        // hold them all.
        await lockOpenShifts(connection, [assignmentData.shiftId]);
        await lockPersons(connection, [assignmentData.userId]);
        // Before anything else is asked, so whoever comes second for the last place hears that it is gone.
        if (taking) {
          const [short] = await connection.execute<RowDataPacket[]>(
            `SELECT 1 FROM shifts s JOIN schedules sc ON sc.id = s.schedule_id
              WHERE s.id = ? AND sc.status = 'published' AND ${liveShift()} AND ${SHORT_OF_PEOPLE_SQL}`,
            [assignmentData.shiftId]
          );
          if (short.length === 0) throw new ConflictError('This shift no longer needs people');
        }
        const [refusal] = await findUnplaceable(connection, [
          { userId: assignmentData.userId, shiftId: assignmentData.shiftId },
        ]);
        if (refusal) {
          // Working-time rules come last, so when one is first they are all there is.
          if ('details' in refusal.violations[0]) refused = refusal.violations as ComplianceViolation[];
          throw bookingError(refusal);
        }

        // Only a lock on manual assignments can still refuse here: the check above holds the skill policies.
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
        // matches and only an existing row can keep this one out.
        const written = await withShiftNotices(this.pool, connection, [assignmentData.shiftId], assignmentData.actorId, async () => {
          const [created] = await connection.execute<ResultSetHeader>(
            `INSERT IGNORE INTO shift_assignments (shift_id, user_id, status, confirmed_at, notes, is_pinned)
             SELECT ?, ?, ?, ${taking ? 'CURRENT_TIMESTAMP' : 'NULL'}, ?, sc.status = 'published'
               FROM shifts s
               JOIN schedules sc ON sc.id = s.schedule_id
              WHERE s.id = ?`,
            [
              assignmentData.shiftId,
              assignmentData.userId,
              status,
              assignmentData.notes || null,
              assignmentData.shiftId,
            ]
          );
          return created.affectedRows === 0
            ? reopenCancelled(connection, [assignmentData], assignmentData.actorId ?? null, assignmentData.notes || null, status)
            : created;
        });
        if (written.affectedRows === 0) throw new ConflictError('User has already completed this shift');
        if (taking) {
          await noticeTaken(this.pool, connection, (await this.getAssignmentById(written.insertId, connection))!, assignmentData.userId);
        }

        return written.insertId;
      });
      logger.info(`Assignment created successfully: ${assignmentId}`);

      const newAssignment = await this.getAssignmentById(assignmentId);
      if (!newAssignment) throw new NotFoundError('The shift was deleted while it was being booked');
      await this.audit.write({
        actorId: assignmentData.actorId ?? null,
        action: 'assignment.create',
        entityType: 'shift_assignment',
        entityId: assignmentId,
        description: `Assignment created: user ${assignmentData.userId} on shift ${assignmentData.shiftId}`,
        justification: assignmentData.reason ?? null,
        after: { shiftId: assignmentData.shiftId, userId: assignmentData.userId, status },
      });
      if (taking) this.announceConfirmed(newAssignment);
      return newAssignment;
    } catch (error) {
      if (refused.length > 0) await recordComplianceViolations(this.pool, assignmentData.userId, refused);
      logger.error('Failed to create assignment:', error);
      throw error;
    }
  }

  async getAssignmentById(id: number, db: Pool | PoolConnection = this.pool): Promise<ShiftAssignment | null> {
    try {
      const [rows] = await db.execute<RowDataPacket[]>(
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
   * more than the unpaginated limit must either narrow the filters or use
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
        query += ` ${UNPAGINATED_LIMIT}`;
      }

      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);

      if (!pagination) assertNotCut(rows, 'assignments');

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
         JOIN users u ON sa.user_id = u.id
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
        if (snapshot) await lockOpenShifts(connection, [snapshot.shiftId]);
        await assertNoRecords(connection, 'sa.id', id);
        const [result] = await withShiftNotices(this.pool, connection, snapshot ? [snapshot.shiftId] : [], actorId, () =>
          connection.execute<ResultSetHeader>('DELETE FROM shift_assignments WHERE id = ?', [id])
        );
        if (result.affectedRows === 0) throw new NotFoundError('Assignment not found');
        await commit(connection);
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

  async updateAssignment(id: number, updateData: { notes?: string; actorId?: number; reason?: string }): Promise<ShiftAssignment> {
    try {
      const existing = await this.getAssignmentById(id);
      if (!existing) throw new NotFoundError('Assignment not found');

      if (updateData.notes === undefined) return existing;

      const { notes } = updateData;
      await withTransaction(this.pool, async (conn) => {
        await lockOpenShifts(conn, [existing.shiftId]);
        await conn.execute('UPDATE shift_assignments SET notes = ? WHERE id = ?', [notes, id]);
      });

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
        before: { notes: existing.notes },
        after: { notes: updated.notes },
      });
      return updated;
    } catch (error) {
      logger.error('Error updating assignment:', error);
      throw error;
    }
  }

  async getAssignmentsByUser(userId: number, filters?: AssignmentFilters): Promise<ShiftAssignment[]> {
    return this.getAllAssignments({ ...filters, userId });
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
    this.announceConfirmed(result);
    return result;
  }

  private announceConfirmed({ id, shiftId, userId }: ShiftAssignment): void {
    this.webhooks
      .dispatch('assignment.confirmed', { assignmentId: id, shiftId, userId })
      .catch((err) => logger.warn('Webhook dispatch failed for assignment.confirmed', { error: err }));
  }

  async cancelAssignment(id: number, actorId?: number, reason?: string): Promise<ShiftAssignment> {
    const snapshot = await this.getAssignmentById(id);
    const result = await this.orchestrator.cancelAssignment(id, actorId);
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
    const result = await this.orchestrator.declineAssignment(id, actorId);
    await this.audit.write({
      actorId: actorId ?? null,
      action: 'assignment.decline',
      entityType: 'shift_assignment',
      entityId: id,
      description: `Assignment declined by user`,
      after: { status: 'cancelled' },
    });
    return result;
  }

  async completeAssignment(id: number, actorId?: number): Promise<ShiftAssignment> {
    const existing = await this.getAssignmentById(id);
    if (existing?.status === 'completed') return existing;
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

  async getAvailableEmployeesForShift(shiftId: number): Promise<AvailableEmployee[]> {
    return this.orchestrator.getAvailableEmployeesForShift(shiftId);
  }
}
