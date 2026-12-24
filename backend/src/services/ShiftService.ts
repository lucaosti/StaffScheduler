/**
 * Shift CRUD, required skills, template-driven generation, and assignments.
 *
 * `getShiftById` fetches required skills and assignments as two separate
 * queries rather than joining them onto the shift row: both are one-to-many,
 * so a join would fan the single shift row out across every skill/assignment
 * combination and need de-duplication in application code for a result that
 * two indexed round trips already give cleanly.
 *
 * Required skills go through `requiredSkills.ts`, which replaces the whole list
 * on update rather than diffing it: the set is small and the caller already
 * sends all of it.
 *
 * `createShiftsFromTemplate` fills a draft schedule from a template across a
 * date range and day-of-week filter, copying the template's skill requirements onto every
 * generated shift in one batched INSERT per shift rather than one row at a
 * time — the same "N inserts become one" shape used everywhere else in this
 * service for skill rows. It reads `shift_templates` directly rather than
 * through `ShiftTemplateService` (template CRUD, a separate class): expanding
 * a template into shifts is a shift-lifecycle operation, not a template one.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { commit, usingConnection, withTransaction } from '../utils/transaction';
import { ACTIVE_ASSIGNMENT, assertNotCut, limitOffsetClause, liveShift, UNPAGINATED_LIMIT } from '../utils/sql';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { DateUtils } from '../utils';
import { AuditLogService } from './AuditLogService';
import { unitCondition, visibleSchedule } from './access/AccessPolicy';
import { withShiftNotices } from './shiftNotices';
import { addRequiredSkills, readRequiredSkills, replaceRequiredSkills } from './requiredSkills';
import { assertNoRecords } from './assignmentRecords';
import { assertPlaceable, findUnplaceable, lockPersons } from './placement';
import { lockOpenShifts } from './archivedSchedules';
import { assertActiveDepartment, assertFitsSchedule } from './shiftPlacement';
import {
  Shift,
  CreateShiftRequest,
  UpdateShiftRequest,
  SqlParam,
} from '../types';
import { logger } from '../config/logger';
import { DAY_MS, dateToMs } from '../optimization/shiftTime';
import type { CreateShiftsFromTemplateRequest } from '../schemas';

const MAX_SHIFTS_PER_TEMPLATE_RUN = 366;

/**
 * ShiftService Class
 * 
 * Provides comprehensive shift management functionality including:
 * - Shift CRUD operations
 * - Shift assignment management
 * - Skill requirements handling
 * - Shift status tracking
 * - Integration with schedules
 */
export class ShiftService {
  private audit: AuditLogService;

  /**
   * Creates a new ShiftService instance
   * 
   * @param pool - MySQL connection pool for database operations
   */
  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
  }

  /**
   * Creates a new shift
   * 
   * @param shiftData - Shift creation data
   * @param actorId - Who creates it, for the audit log
   * @returns Promise resolving to the created shift
   */
  async createShift(shiftData: CreateShiftRequest, actorId?: number): Promise<Shift> {
    return usingConnection(this.pool, async (connection) => {
    
      try {
        await connection.beginTransaction();

        await assertFitsSchedule(connection, shiftData.scheduleId, shiftData);
        await assertActiveDepartment(connection, shiftData.departmentId);

        if (shiftData.templateId) await this.templateOf(connection, shiftData.templateId, shiftData.departmentId);

        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO shifts (
            schedule_id, department_id, template_id, date, start_time, end_time,
            min_staff, max_staff, notes, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            shiftData.scheduleId,
            shiftData.departmentId,
            shiftData.templateId || null,
            shiftData.date,
            shiftData.startTime,
            shiftData.endTime,
            shiftData.minStaff,
            shiftData.maxStaff,
            shiftData.notes || null,
            'open'
          ]
        );

        const shiftId = result.insertId;

        await addRequiredSkills(connection, 'shift', shiftId, shiftData.requiredSkills);

        await this.audit.write(
          {
            actorId: actorId ?? null,
            action: 'shift.create',
            entityType: 'shift',
            entityId: shiftId,
            description: `Shift created on ${shiftData.date}`,
            after: { ...shiftData },
            throwOnFailure: true,
          },
          connection
        );

        await connection.commit();

        logger.info(`Shift created successfully: ${shiftId}`);

        const newShift = await this.getShiftById(shiftId);
        if (!newShift) {
          throw new Error('Failed to retrieve created shift');
        }

        return newShift;
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to create shift:', error);
        throw error;
      }
    });
  }

  /**
   * Retrieves a shift by its unique identifier
   * 
   * Includes:
   * - Basic shift information
   * - Schedule and department details
   * - Required skills
   * - Current assignments
   * 
   * @param id - Shift ID
   * @returns Promise resolving to Shift object or null if not found
   */
  async getShiftById(id: number): Promise<Shift | null> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT 
          s.id, s.schedule_id, s.department_id, s.template_id, s.date,
          s.start_time, s.end_time, s.min_staff, s.max_staff, s.notes, s.status,
          s.created_at, s.updated_at,
          sch.name as schedule_name,
          d.name as department_name,
          st.name as template_name,
          COUNT(DISTINCT sa.id) as assigned_staff
        FROM shifts s
        LEFT JOIN schedules sch ON s.schedule_id = sch.id
        LEFT JOIN departments d ON s.department_id = d.id
        LEFT JOIN shift_templates st ON s.template_id = st.id
        LEFT JOIN shift_assignments sa ON s.id = sa.shift_id AND ${ACTIVE_ASSIGNMENT}
        WHERE s.id = ?
        GROUP BY s.id`,
        [id]
      );

      if (rows.length === 0) {
        return null;
      }

      const row = rows[0];

      const requiredSkills = await readRequiredSkills(this.pool, 'shift', [id]);

      const [assignmentRows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT 
          sa.id, sa.shift_id, sa.user_id, sa.status, sa.assigned_at, sa.confirmed_at, sa.notes,
          u.first_name, u.last_name, u.email
        FROM shift_assignments sa
        JOIN users u ON sa.user_id = u.id
        WHERE sa.shift_id = ?
        ORDER BY sa.assigned_at DESC`,
        [id]
      );

      const shift: Shift = {
        id: row.id,
        scheduleId: row.schedule_id,
        scheduleName: row.schedule_name,
        departmentId: row.department_id,
        departmentName: row.department_name,
        templateId: row.template_id,
        templateName: row.template_name ?? undefined,
        date: row.date,
        startTime: row.start_time,
        endTime: row.end_time,
        minStaff: row.min_staff,
        maxStaff: row.max_staff,
        assignedStaff: row.assigned_staff || 0,
        requiredSkills: requiredSkills.get(id) ?? [],
        assignments: assignmentRows.map((ar: any) => ({
          id: ar.id,
          shiftId: ar.shift_id,
          userId: ar.user_id,
          userName: `${ar.first_name} ${ar.last_name}`,
          userEmail: ar.email,
          status: ar.status,
          assignedAt: ar.assigned_at,
          confirmedAt: ar.confirmed_at,
          notes: ar.notes
        })),
        status: row.status,
        notes: row.notes,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };

      return shift;
    } catch (error) {
      logger.error('Failed to get shift by ID:', error);
      throw error;
    }
  }

  /**
   * Retrieves all shifts with optional filtering
   * 
   * @param filters - Optional filters for schedule, department, date range, and status
   * @returns Promise resolving to array of shifts
   */
  async getAllShifts(filters?: {
    scheduleId?: number;
    departmentId?: number;
    startDate?: string;
    endDate?: string;
    status?: string;
    orgUnitIds?: number[];
    draftUnitIds?: number[];
  }, pagination?: { limit: number; offset: number }): Promise<Shift[]> {
    try {
      let query = `
        SELECT 
          s.id, s.schedule_id, s.department_id, s.template_id, s.date,
          s.start_time, s.end_time, s.min_staff, s.max_staff, s.notes, s.status,
          s.created_at, s.updated_at,
          sch.name as schedule_name,
          d.name as department_name,
          st.name as template_name,
          COUNT(DISTINCT sa.id) as assigned_staff
        FROM shifts s
        LEFT JOIN schedules sch ON s.schedule_id = sch.id
        LEFT JOIN departments d ON s.department_id = d.id
        LEFT JOIN shift_templates st ON s.template_id = st.id
        LEFT JOIN shift_assignments sa ON s.id = sa.shift_id AND ${ACTIVE_ASSIGNMENT}
      `;

      const conditions: string[] = [];
      const params: SqlParam[] = [];

      if (filters?.scheduleId) {
        conditions.push('s.schedule_id = ?');
        params.push(filters.scheduleId);
      }

      if (filters?.departmentId) {
        conditions.push('s.department_id = ?');
        params.push(filters.departmentId);
      }

      if (filters?.startDate) {
        conditions.push('s.date >= ?');
        params.push(filters.startDate);
      }

      if (filters?.endDate) {
        conditions.push('s.date <= ?');
        params.push(filters.endDate);
      }

      if (filters?.status) {
        conditions.push('s.status = ?');
        params.push(filters.status);
      }

      // An empty scope matches nothing — never everything (see AccessPolicy).
      const scope = unitCondition('d.org_unit_id', filters?.orgUnitIds);
      if (scope) { conditions.push(scope.sql); params.push(...scope.params); }
      if (filters?.draftUnitIds) conditions.push(visibleSchedule(filters.draftUnitIds));

      if (conditions.length > 0) {
        query += ' WHERE ' + conditions.join(' AND ');
      }

      // `s.id` breaks ties between shifts in the same slot, so a page boundary
      // never repeats or skips a shift.
      query += ' GROUP BY s.id ORDER BY s.date ASC, s.start_time ASC, s.id ASC';
      query += ` ${pagination ? limitOffsetClause(pagination) : UNPAGINATED_LIMIT}`;

      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);
      if (!pagination) assertNotCut(rows, 'shifts');

      const shifts: Shift[] = rows.map((row: any) => ({
        id: row.id,
        scheduleId: row.schedule_id,
        scheduleName: row.schedule_name,
        departmentId: row.department_id,
        departmentName: row.department_name,
        templateId: row.template_id,
        templateName: row.template_name ?? undefined,
        date: row.date,
        startTime: row.start_time,
        endTime: row.end_time,
        minStaff: row.min_staff,
        maxStaff: row.max_staff,
        assignedStaff: row.assigned_staff || 0,
        status: row.status,
        notes: row.notes,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }));

      return shifts;
    } catch (error) {
      logger.error('Failed to get all shifts:', error);
      throw error;
    }
  }

  async countShifts(filters?: {
    scheduleId?: number;
    departmentId?: number;
    startDate?: string;
    endDate?: string;
    status?: string;
    orgUnitIds?: number[];
    draftUnitIds?: number[];
  }): Promise<number> {
    try {
      let query = `SELECT COUNT(DISTINCT s.id) AS total FROM shifts s LEFT JOIN departments d ON s.department_id = d.id`;
      const conditions: string[] = [];
      const params: SqlParam[] = [];

      if (filters?.scheduleId) { conditions.push('s.schedule_id = ?'); params.push(filters.scheduleId); }
      if (filters?.departmentId) { conditions.push('s.department_id = ?'); params.push(filters.departmentId); }
      if (filters?.startDate) { conditions.push('s.date >= ?'); params.push(filters.startDate); }
      if (filters?.endDate) { conditions.push('s.date <= ?'); params.push(filters.endDate); }
      if (filters?.status) { conditions.push('s.status = ?'); params.push(filters.status); }
      // An empty scope matches nothing — never everything (see AccessPolicy).
      const scope = unitCondition('d.org_unit_id', filters?.orgUnitIds);
      if (scope) { conditions.push(scope.sql); params.push(...scope.params); }
      if (filters?.draftUnitIds) conditions.push(visibleSchedule(filters.draftUnitIds));

      if (conditions.length > 0) query += ' WHERE ' + conditions.join(' AND ');

      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);
      return Number(rows[0]?.total ?? 0);
    } catch (error) {
      logger.error('Failed to count shifts:', error);
      throw error;
    }
  }

  /**
   * Updates an existing shift
   * 
   * @param id - Shift ID
   * @param shiftData - Partial shift data to update
   * @returns Promise resolving to updated shift
   */
  async updateShift(id: number, shiftData: UpdateShiftRequest, actorId?: number): Promise<Shift> {
    try {
      await withTransaction(this.pool, async (connection) => {
        const cancels = shiftData.status === 'cancelled';
        const assigned = await this.lockForMove(connection, id, shiftData);
        const shift = await this.readForAudit(connection, id);
        const placements = assigned.map((a) => ({ userId: a.user_id as number, shiftId: id }));
        const moving = assigned.map((a) => a.id as number);
        const before = await findUnplaceable(connection, placements, { moving });

        // Every fragment pushed below is a hardcoded string literal, never derived from
        // user-controlled input.  The UPDATE template is therefore not susceptible to
        // SQL injection through column-name interpolation.
        const updates: string[] = [];
        const values: SqlParam[] = [];

        if (shiftData.date !== undefined) {
          updates.push('date = ?');
          values.push(shiftData.date);
        }

        if (shiftData.startTime !== undefined) {
          updates.push('start_time = ?');
          values.push(shiftData.startTime);
        }

        if (shiftData.endTime !== undefined) {
          updates.push('end_time = ?');
          values.push(shiftData.endTime);
        }

        if (shiftData.minStaff !== undefined) {
          updates.push('min_staff = ?');
          values.push(shiftData.minStaff);
        }

        if (shiftData.maxStaff !== undefined) {
          updates.push('max_staff = ?');
          values.push(shiftData.maxStaff);
        }

        if (shiftData.status !== undefined) {
          updates.push('status = ?');
          values.push(shiftData.status);
        }

        if (shiftData.notes !== undefined) {
          updates.push('notes = ?');
          values.push(shiftData.notes);
        }

        if (updates.length > 0) {
          values.push(id);
          await withShiftNotices(this.pool, connection, [id], actorId, async () => {
            if (cancels) await this.releasePeople(connection, id);
            await connection.execute(
              `UPDATE shifts SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
              values
            );
          });
        }

        await replaceRequiredSkills(connection, 'shift', id, shiftData.requiredSkills);
        if (!cancels) await assertPlaceable(connection, placements, { moving, before });
        await this.audit.write(
          {
            actorId: actorId ?? null,
            action: 'shift.update',
            entityType: 'shift',
            entityId: id,
            description: `Shift on ${shift.date} updated`,
            before: shift,
            after: { ...shift, ...shiftData },
            throwOnFailure: true,
          },
          connection
        );
      });

      logger.info(`Shift updated successfully: ${id}`);

      const updatedShift = await this.getShiftById(id);
      if (!updatedShift) {
        throw new NotFoundError('Shift not found after update');
      }

      return updatedShift;
    } catch (error) {
      logger.error('Failed to update shift:', error);
      throw error;
    }
  }

  /** Takes everyone off a shift that is cancelled, unless somebody has already worked it. */
  private async releasePeople(connection: PoolConnection, id: number): Promise<void> {
    const [worked] = await connection.execute<RowDataPacket[]>(
      `SELECT 1 FROM shift_assignments sa
        WHERE sa.shift_id = ? AND ${ACTIVE_ASSIGNMENT}
          AND (sa.status = 'completed' OR EXISTS (SELECT 1 FROM attendance_records ar WHERE ar.shift_assignment_id = sa.id))
        LIMIT 1`,
      [id]
    );
    if (worked.length > 0) throw new ConflictError('Somebody has already worked this shift, so it cannot be cancelled');
    await connection.execute(
      `UPDATE shift_assignments SET status = 'cancelled' WHERE shift_id = ? AND status IN ('pending', 'confirmed')`,
      [id]
    );
  }

  /**
   * Locks a shift the edit may be made to and, when it moves the shift, the people
   * assigned to it, whose assignments it returns: the move must not leave them worse placed.
   */
  private async lockForMove(connection: PoolConnection, id: number, edit: UpdateShiftRequest): Promise<RowDataPacket[]> {
    await lockOpenShifts(connection, [id]);
    const [[stored]] = await connection.execute<RowDataPacket[]>(
      'SELECT schedule_id, date, start_time, end_time FROM shifts WHERE id = ? FOR UPDATE',
      [id]
    );
    if (!stored) throw new NotFoundError('Shift not found');
    await assertFitsSchedule(connection, stored.schedule_id, { date: edit.date });
    const moves =
      (edit.date !== undefined && edit.date !== DateUtils.toDateString(stored.date)) ||
      (edit.startTime !== undefined && edit.startTime.slice(0, 5) !== stored.start_time.slice(0, 5)) ||
      (edit.endTime !== undefined && edit.endTime.slice(0, 5) !== stored.end_time.slice(0, 5));
    if (!moves) return [];

    // A locking read: a plain one would fix the snapshot before the people are locked.
    const [assigned] = await connection.execute<RowDataPacket[]>(
      `SELECT id, user_id FROM shift_assignments
        WHERE shift_id = ? AND status IN ('pending', 'confirmed') FOR UPDATE`,
      [id]
    );
    if (assigned.length > 0) await lockPersons(connection, assigned.map((a) => a.user_id as number));
    return assigned;
  }

  /**
   * Deletes a shift
   * 
   * @param id - Shift ID to delete
   * @param actorId - Who deletes it, and so needs no notice
   * @returns Promise resolving to true if successful
   */
  async deleteShift(id: number, actorId?: number): Promise<boolean> {
    return usingConnection(this.pool, async (connection) => {
    
      try {
        await connection.beginTransaction();
        await lockOpenShifts(connection, [id]);
        await assertNoRecords(connection, 's.id', id);
        const shift = await this.readForAudit(connection, id);

        // Both tables' shift_id are already ON DELETE CASCADE against shifts(id)
        // (see the initial-schema migration), so these two deletes are redundant
        // in practice — kept explicit so this method's behavior does not depend
        // on the schema's cascade rules staying as they are.
        await withShiftNotices(this.pool, connection, [id], actorId, () =>
          connection.execute('DELETE FROM shift_assignments WHERE shift_id = ?', [id])
        );
        await connection.execute('DELETE FROM shift_skills WHERE shift_id = ?', [id]);

        const [result] = await connection.execute<ResultSetHeader>(
          'DELETE FROM shifts WHERE id = ?',
          [id]
        );

        if (result.affectedRows === 0) {
          throw new NotFoundError('Shift not found');
        }

        await this.audit.write(
          {
            actorId: actorId ?? null,
            action: 'shift.delete',
            entityType: 'shift',
            entityId: id,
            description: `Shift on ${shift.date} deleted with ${shift.assignments} assignment(s)`,
            before: shift,
            throwOnFailure: true,
          },
          connection
        );
        await commit(connection);

        logger.info(`Shift deleted successfully: ${id}`);
        return true;
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to delete shift:', error);
        throw error;
      }
    });
  }

  /** What the audit log keeps of a shift about to change. */
  private async readForAudit(connection: PoolConnection, id: number) {
    const [[row]] = await connection.execute<RowDataPacket[]>(
      `SELECT s.*, (SELECT COUNT(*) FROM shift_assignments sa WHERE sa.shift_id = s.id AND ${ACTIVE_ASSIGNMENT}) AS assignments
         FROM shifts s WHERE s.id = ?`,
      [id]
    );
    if (!row) throw new NotFoundError('Shift not found');
    return {
      scheduleId: row.schedule_id as number,
      departmentId: row.department_id as number,
      date: DateUtils.toDateString(row.date),
      startTime: row.start_time as string,
      endTime: row.end_time as string,
      minStaff: row.min_staff as number,
      maxStaff: row.max_staff as number,
      status: row.status as string,
      notes: row.notes as string | null,
      assignments: row.assignments as number,
    };
  }

  /** The active template a shift of this department may come from. */
  private async templateOf(connection: PoolConnection, id: number, departmentId: number): Promise<RowDataPacket> {
    const [rows] = await connection.execute<RowDataPacket[]>(
      'SELECT * FROM shift_templates WHERE id = ? AND is_active = 1 LIMIT 1',
      [id]
    );
    if (rows.length === 0) throw new NotFoundError('Shift template not found');
    if (rows[0].department_id !== departmentId) {
      throw new ValidationError("The template must belong to the schedule's department");
    }
    return rows[0];
  }

  /**
   * Fills a schedule from a template: one shift on each chosen weekday of the
   * range, all of them or none.
   *
   * Only a draft can be filled: a published schedule is what people were told.
   * A day that already has a shift of this template is skipped and reported, so
   * a repeated request adds nothing.
   */
  async createShiftsFromTemplate(
    scheduleId: number,
    { templateId, startDate, endDate, daysOfWeek }: CreateShiftsFromTemplateRequest,
    actorId: number
  ): Promise<{ shiftIds: number[]; skippedDates: string[] }> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();

        // The lock makes a concurrent run see this one's shifts and skip them.
        const [scheduleRows] = await connection.execute<RowDataPacket[]>(
          'SELECT department_id, status, start_date, end_date FROM schedules WHERE id = ? FOR UPDATE',
          [scheduleId]
        );
        if (scheduleRows.length === 0) throw new NotFoundError('Schedule not found');
        const schedule = scheduleRows[0];
        if (schedule.status !== 'draft') {
          throw new ConflictError('Shifts can be added from a template only while the schedule is a draft');
        }
        if (
          startDate < DateUtils.toDateString(schedule.start_date) ||
          endDate > DateUtils.toDateString(schedule.end_date)
        ) {
          throw new ValidationError("The dates must be within the schedule's period");
        }

        const template = await this.templateOf(connection, templateId, schedule.department_id);

        const dates: string[] = [];
        for (let dayMs = dateToMs(startDate); dayMs <= dateToMs(endDate); dayMs += DAY_MS) {
          const day = new Date(dayMs);
          if (daysOfWeek.includes(day.getUTCDay())) dates.push(day.toISOString().slice(0, 10));
        }
        if (dates.length > MAX_SHIFTS_PER_TEMPLATE_RUN) {
          throw new ValidationError(`At most ${MAX_SHIFTS_PER_TEMPLATE_RUN} shifts can be created at once`);
        }

        const requiredSkills = await readRequiredSkills(connection, 'template', [templateId]);
        const [takenRows] = await connection.execute<RowDataPacket[]>(
          'SELECT date FROM shifts WHERE schedule_id = ? AND template_id = ?',
          [scheduleId, templateId]
        );
        const taken = new Set(takenRows.map((row) => DateUtils.toDateString(row.date)));

        const shiftIds: number[] = [];
        for (const date of dates.filter((day) => !taken.has(day))) {
          const [result] = await connection.execute<ResultSetHeader>(
            `INSERT INTO shifts (
              schedule_id, department_id, template_id, date, start_time, end_time,
              min_staff, max_staff, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
            [
              scheduleId,
              template.department_id,
              templateId,
              date,
              template.start_time,
              template.end_time,
              template.min_staff,
              template.max_staff,
            ]
          );
          shiftIds.push(result.insertId);
          await addRequiredSkills(connection, 'shift', result.insertId, requiredSkills.get(templateId));
        }

        await connection.commit();
        logger.info(`Created ${shiftIds.length} shifts from template ${templateId}`);

        await this.audit.write({
          actorId,
          action: 'shift.created_from_template',
          entityType: 'schedule',
          entityId: scheduleId,
          description: `${shiftIds.length} shift(s) created from template ${template.name}`,
          after: { templateId, startDate, endDate, daysOfWeek, created: shiftIds.length },
        });

        return { shiftIds, skippedDates: dates.filter((day) => taken.has(day)) };
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to create shifts from template:', error);
        throw error;
      }
    });
  }

  /**
   * Gets unassigned shifts (shifts with staff below minimum)
   * 
   * @param scheduleId - Optional schedule ID to filter
   * @returns Promise resolving to array of shifts
   */
  async getUnassignedShifts(scheduleId?: number): Promise<Shift[]> {
    try {
      let query = `
        SELECT 
          s.id, s.schedule_id, s.department_id, s.date, s.start_time, s.end_time,
          s.min_staff, s.max_staff, s.status, s.created_at, s.updated_at,
          COUNT(DISTINCT sa.id) as assigned_staff,
          sch.name as schedule_name,
          d.name as department_name
        FROM shifts s
        LEFT JOIN schedules sch ON s.schedule_id = sch.id
        LEFT JOIN departments d ON s.department_id = d.id
        LEFT JOIN shift_assignments sa ON s.id = sa.shift_id AND ${ACTIVE_ASSIGNMENT}
      `;

      const params: SqlParam[] = [];

      query += ` WHERE ${liveShift()}`;
      if (scheduleId) {
        query += ' AND s.schedule_id = ?';
        params.push(scheduleId);
      }

      query += ' GROUP BY s.id HAVING assigned_staff < s.min_staff ORDER BY s.date ASC, s.start_time ASC';

      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);

      return rows.map((row: any) => ({
        id: row.id,
        scheduleId: row.schedule_id,
        scheduleName: row.schedule_name,
        departmentId: row.department_id,
        departmentName: row.department_name,
        date: row.date,
        startTime: row.start_time,
        endTime: row.end_time,
        minStaff: row.min_staff,
        maxStaff: row.max_staff,
        assignedStaff: row.assigned_staff || 0,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }));
    } catch (error) {
      logger.error('Failed to get unassigned shifts:', error);
      throw error;
    }
  }

  /**
   * Gets shifts by date range
   * 
   * @param startDate - Start date
   * @param endDate - End date
   * @param departmentId - Optional department filter
   * @returns Promise resolving to array of shifts
   */
  async getShiftsByDateRange(
    startDate: string,
    endDate: string,
    departmentId?: number
  ): Promise<Shift[]> {
    return this.getAllShifts({
      startDate,
      endDate,
      departmentId
    });
  }

  /**
   * Gets shift statistics
   * 
   * @param scheduleId - Optional schedule ID to filter
   * @returns Promise resolving to statistics object
   */
  async getShiftStatistics(scheduleId?: number): Promise<{
    total: number;
    assigned: number;
    unassigned: number;
    fullyStaffed: number;
    understaffed: number;
    overstaffed: number;
  }> {
    try {
      const params: SqlParam[] = [];
      let whereClause = ` WHERE ${liveShift()}`;

      if (scheduleId) {
        whereClause += ' AND s.schedule_id = ?';
        params.push(scheduleId);
      }

      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT 
          COUNT(*) as total,
          SUM(CASE WHEN assigned_staff >= min_staff THEN 1 ELSE 0 END) as fully_staffed,
          SUM(CASE WHEN assigned_staff < min_staff THEN 1 ELSE 0 END) as understaffed,
          SUM(CASE WHEN assigned_staff > max_staff THEN 1 ELSE 0 END) as overstaffed,
          SUM(CASE WHEN assigned_staff > 0 THEN 1 ELSE 0 END) as assigned
        FROM (
          SELECT 
            s.id, s.min_staff, s.max_staff,
            COUNT(DISTINCT sa.id) as assigned_staff
          FROM shifts s
          LEFT JOIN shift_assignments sa ON s.id = sa.shift_id AND ${ACTIVE_ASSIGNMENT}
          ${whereClause}
          GROUP BY s.id
        ) as shift_stats`,
        params
      );

      const stats = rows[0];

      return {
        total: stats.total || 0,
        assigned: stats.assigned || 0,
        unassigned: (stats.total || 0) - (stats.assigned || 0),
        fullyStaffed: stats.fully_staffed || 0,
        understaffed: stats.understaffed || 0,
        overstaffed: stats.overstaffed || 0
      };
    } catch (error) {
      logger.error('Failed to get shift statistics:', error);
      throw error;
    }
  }

  async getShiftsBySchedule(scheduleId: number): Promise<Shift[]> {
    return this.getAllShifts({ scheduleId });
  }

  async getShiftsByDepartment(departmentId: number, draftUnitIds?: number[]): Promise<Shift[]> {
    return this.getAllShifts({ departmentId, draftUnitIds });
  }
}
