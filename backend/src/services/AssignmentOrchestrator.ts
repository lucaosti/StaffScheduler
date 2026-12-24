/**
 * Assignment lifecycle SQL and read-only aggregates over `shift_assignments`.
 *
 * Extracted from `AssignmentService` — see that file for why the seam is drawn
 * here. The short version: this class owns the status transitions and the
 * reporting queries, and is deliberately ACTOR-UNAWARE. Its methods take an id;
 * nothing here knows or asks who is acting, and nothing here writes an audit
 * row. `AssignmentService` supplies both.
 *
 * Every status change goes through `transition`: `AssignmentStateMachine` says
 * whether it is legal, and the UPDATE repeats the status it was read in, so a
 * concurrent change makes it match no row and answer 409 instead of being
 * overwritten.
 *
 * Declining and cancelling reach the same status. They are separate because the
 * intent differs: a refusal of confirmed work is something the manager must hear.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { usingConnection, withTransaction } from '../utils/transaction';
import { ShiftAssignment } from '../types';
import type { AvailableEmployee } from '@staff-scheduler/shared';
import { ConflictError, NotFoundError } from '../errors';
import { logger } from '../config/logger';
import { EmployeeLoanService } from './EmployeeLoanService';
import { AssignmentAction, nextState } from './AssignmentStateMachine';
import { noticeDeclined, withShiftNotices } from './shiftNotices';
import { ACTIVE_ASSIGNMENT, inClause, SHIFT_OVERLAP_SQL } from '../utils/sql';
import { LACKS_POLICY_SKILL_SQL } from './requiredSkills';
import { DateUtils } from '../utils';

export class AssignmentOrchestrator {
  private loans: EmployeeLoanService;

  constructor(private pool: Pool) {
    this.loans = new EmployeeLoanService(pool);
  }

  private async fetchById(id: number): Promise<ShiftAssignment | null> {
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
  }

  /**
   * Applies `action` to the assignment. `around` receives the write and may add
   * work to its transaction.
   */
  private async transition(
    id: number,
    action: AssignmentAction,
    around: (conn: PoolConnection, before: ShiftAssignment, write: () => Promise<void>) => Promise<void> = (
      _conn,
      _before,
      write
    ) => write()
  ): Promise<ShiftAssignment> {
    const before = await this.fetchById(id);
    if (!before) throw new NotFoundError('Assignment not found');
    const status = nextState(before.status, action);

    await withTransaction(this.pool, (conn) =>
      around(conn, before, async () => {
        const [result] = await conn.execute<ResultSetHeader>(
          `UPDATE shift_assignments
              SET status = ?${status === 'confirmed' ? ', confirmed_at = CURRENT_TIMESTAMP' : ''}
            WHERE id = ? AND status = ?`,
          [status, id, before.status]
        );
        if (result.affectedRows === 0) throw new ConflictError(`The assignment is no longer ${before.status}`);
      })
    );
    logger.info(`Assignment ${id} is now ${status}`);

    const after = await this.fetchById(id);
    if (!after) throw new NotFoundError('Assignment not found');
    return after;
  }

  confirmAssignment(id: number): Promise<ShiftAssignment> {
    return this.transition(id, 'confirm');
  }

  cancelAssignment(id: number, actorId?: number): Promise<ShiftAssignment> {
    return this.transition(id, 'cancel', (conn, before, write) =>
      withShiftNotices(this.pool, conn, [before.shiftId], actorId, write)
    );
  }

  declineAssignment(id: number, actorId?: number): Promise<ShiftAssignment> {
    return this.transition(id, 'cancel', async (conn, before, write) => {
      await withShiftNotices(this.pool, conn, [before.shiftId], actorId, write);
      if (before.status === 'confirmed') await noticeDeclined(this.pool, conn, before, actorId);
    });
  }

  completeAssignment(id: number): Promise<ShiftAssignment> {
    return this.transition(id, 'complete');
  }

  async getAssignmentStatistics(scheduleId: number): Promise<{
    totalAssignments: number;
    pendingAssignments: number;
    confirmedAssignments: number;
    cancelledAssignments: number;
    uniqueEmployees: number;
    averageAssignmentsPerEmployee: number;
  }> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT
          COUNT(*) as total,
          COUNT(DISTINCT user_id) as unique_employees,
          SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
          SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) as confirmed,
          SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) as cancelled
        FROM shift_assignments sa
        JOIN shifts s ON sa.shift_id = s.id
        WHERE s.schedule_id = ?`,
        [scheduleId]
      );
      const stats = rows[0];
      const total = stats.total || 0;
      const uniqueEmployees = stats.unique_employees || 0;
      return {
        totalAssignments: total,
        pendingAssignments: stats.pending || 0,
        confirmedAssignments: stats.confirmed || 0,
        cancelledAssignments: stats.cancelled || 0,
        uniqueEmployees,
        averageAssignmentsPerEmployee: uniqueEmployees > 0 ? Math.round((total / uniqueEmployees) * 10) / 10 : 0
      };
    } catch (error) {
      logger.error('Failed to get assignment statistics:', error);
      throw error;
    }
  }

  async getAssignmentsByDepartment(departmentId: number, status?: string): Promise<ShiftAssignment[]> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT
          sa.id, sa.shift_id AS shiftId, sa.user_id AS userId,
          sa.status, sa.assigned_by AS assignedBy, sa.notes,
          sa.created_at AS createdAt, sa.updated_at AS updatedAt,
          s.date AS shiftDate, s.start_time AS startTime, s.end_time AS endTime,
          s.department_id AS departmentId,
          u.first_name AS userFirstName, u.last_name AS userLastName
        FROM shift_assignments sa
        INNER JOIN shifts s ON sa.shift_id = s.id
        INNER JOIN users u ON sa.user_id = u.id
        WHERE s.department_id = ?
        ${status ? 'AND sa.status = ?' : ''}
        ORDER BY s.date DESC, s.start_time`,
        status ? [departmentId, status] : [departmentId]
      );
      return rows as ShiftAssignment[];
    } catch (error) {
      logger.error('Error getting assignments by department:', error);
      throw error;
    }
  }

  /**
   * Who `createAssignment` would accept on this shift as far as conflicts,
   * unavailability and skills go. Working-time limits and policies are checked
   * per person when the assignment is made.
   */
  async getAvailableEmployeesForShift(shiftId: number): Promise<AvailableEmployee[]> {
    return usingConnection(this.pool, async (connection) => {
      try {
        const [shiftRows] = await connection.execute<RowDataPacket[]>(
          `SELECT s.id, s.date, s.start_time, s.end_time, s.department_id, d.org_unit_id
             FROM shifts s
             JOIN departments d ON d.id = s.department_id
            WHERE s.id = ?`,
          [shiftId]
        );
        if (shiftRows.length === 0) throw new NotFoundError('Shift not found');
        const shift = shiftRows[0];
        const shiftDate = DateUtils.toDateString(shift.date as string | Date);
        const [shiftStart, shiftEnd] = DateUtils.shiftBounds(shiftDate, shift.start_time, shift.end_time);

        // Department members, PLUS anyone on an approved loan into the
        // department's org unit for this shift's date — see EmployeeLoanService.
        // A department with no `org_unit_id` bridge has no loan pool to add.
        const orgUnitId = shift.org_unit_id as number | null;
        const loanedInUserIds = orgUnitId
          ? await this.loans.listLoanedInUserIds(orgUnitId, shiftDate, shiftDate)
          : [];
        const loanedInCondition =
          loanedInUserIds.length > 0
            ? `(ud.department_id IS NOT NULL OR u.id IN (${inClause(loanedInUserIds)}))`
            : `ud.department_id IS NOT NULL`;

        const [userRows] = await connection.execute<RowDataPacket[]>(
          `SELECT DISTINCT u.id AS userId, u.first_name AS firstName, u.last_name AS lastName, u.email
          FROM users u
          JOIN shifts s ON s.id = ?
          LEFT JOIN user_departments ud ON u.id = ud.user_id AND ud.department_id = ?
          WHERE u.is_active = 1
          AND ${loanedInCondition}
          AND NOT EXISTS (
            SELECT 1 FROM shift_assignments sa
            INNER JOIN shifts s ON sa.shift_id = s.id
            WHERE sa.user_id = u.id
            AND ${ACTIVE_ASSIGNMENT}
            AND ${SHIFT_OVERLAP_SQL}
          )
          AND NOT EXISTS (
            SELECT 1 FROM user_unavailability un
            WHERE un.user_id = u.id AND ? BETWEEN un.start_date AND un.end_date
          )
          AND NOT EXISTS (
            SELECT 1 FROM shift_skills ss
            WHERE ss.shift_id = ? AND NOT EXISTS (
              SELECT 1 FROM user_skills us WHERE us.user_id = u.id AND us.skill_id = ss.skill_id
            )
          )
          AND NOT ${LACKS_POLICY_SKILL_SQL}
          ORDER BY u.last_name, u.first_name`,
          [shiftId, shift.department_id, shiftDate, shiftDate, shiftEnd, shiftStart, shiftDate, shiftId]
        );
        return userRows as AvailableEmployee[];
      } catch (error) {
        logger.error('Error getting available employees for shift:', error);
        throw error;
      }
    });
  }
}
