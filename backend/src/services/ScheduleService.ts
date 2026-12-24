/**
 * Schedule service — CRUD and the draft -> published -> archived lifecycle.
 *
 * WHY THE OPTIMIZATION-ADJACENT READS LIVE ELSEWHERE. The statistics, per-shift
 * breakdowns and by-user queries were split into
 * {@link ScheduleOptimizationOrchestrator}. They are read-only aggregates whose
 * consumers are the optimizer and the reporting UI, not the schedule lifecycle,
 * and they change for different reasons: a new coverage metric touches the
 * orchestrator, a new lifecycle state touches this file. Keeping them together
 * meant every change to either risked the other.
 *
 * WHY PUBLISHING IS MORE THAN A STATUS COLUMN. `publishSchedule` is the point
 * where a schedule stops being a proposal and becomes something people arrange
 * their lives around, which is why it is audited and why the transition is
 * guarded rather than a bare UPDATE. #449 is the follow-on: once published,
 * the assignments should be pinned so a later re-solve plans AROUND them
 * instead of reshuffling commitments people have already acted on.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import type { GenerationResult, ScheduleWithShifts } from '@staff-scheduler/shared';
import { usingConnection, withTransaction } from '../utils/transaction';
import { ACTIVE_ASSIGNMENT, assertNotCut, inClause, limitOffsetClause, liveShift, UNPAGINATED_LIMIT } from '../utils/sql';
import { ConflictError, NotFoundError } from '../errors';
import {
  Schedule,
  CreateScheduleRequest,
  UpdateScheduleRequest, SqlParam } from '../types';
import { logger } from '../config/logger';
import { DateUtils } from '../utils';
import { DAY_MS, dateToMs } from '../optimization/shiftTime';
import { AuditLogService } from './AuditLogService';
import { unitCondition, visibleSchedule } from './access/AccessPolicy';
import { assertNoRecords } from './assignmentRecords';
import { ScheduleOptimizationOrchestrator } from './ScheduleOptimizationOrchestrator';
import { NotificationService } from './NotificationService';
import { lockOpenShifts } from './archivedSchedules';
import { WebhookService } from './WebhookService';

export class ScheduleService {
  private audit: AuditLogService;
  private orchestrator: ScheduleOptimizationOrchestrator;
  private notifications: NotificationService;
  private webhooks: WebhookService;

  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
    this.orchestrator = new ScheduleOptimizationOrchestrator(pool);
    this.notifications = new NotificationService(pool);
    this.webhooks = new WebhookService(pool);
  }

  async createSchedule(scheduleData: CreateScheduleRequest): Promise<Schedule> {
    try {
      const scheduleId = await withTransaction(this.pool, async (connection) => {
        const id = await this.insertDraft(connection, scheduleData);
        const { createdBy, ...after } = scheduleData;
        await this.audit.write(
          {
            actorId: createdBy ?? null,
            action: 'schedule.create',
            entityType: 'schedule',
            entityId: id,
            description: `Schedule created: ${scheduleData.name}`,
            after,
            throwOnFailure: true,
          },
          connection
        );
        return id;
      });
      logger.info(`Schedule created successfully: ${scheduleId}`);

      const newSchedule = await this.getScheduleById(scheduleId);
      if (!newSchedule) throw new Error('Failed to retrieve created schedule');
      return newSchedule;
    } catch (error) {
      logger.error('Failed to create schedule:', error);
      throw error;
    }
  }

  /** Every rule a new schedule must satisfy, then the row itself. */
  private async insertDraft(connection: PoolConnection, scheduleData: CreateScheduleRequest): Promise<number> {
    if (!scheduleData.createdBy) throw new ConflictError('createdBy is required');

    const [deptRows] = await connection.execute<RowDataPacket[]>(
      'SELECT id FROM departments WHERE id = ? AND is_active = 1 LIMIT 1',
      [scheduleData.departmentId]
    );
    if (deptRows.length === 0) throw new NotFoundError('Department not found');

    await this.assertPeriodFree(connection, scheduleData);

    if (scheduleData.previousScheduleId) {
      await this.assertUsablePredecessor(connection, {
        predecessorId: scheduleData.previousScheduleId,
        departmentId: scheduleData.departmentId,
        startDate: scheduleData.startDate,
      });
    }

    const [result] = await connection.execute<ResultSetHeader>(
      `INSERT INTO schedules (name, description, department_id, start_date, end_date, status, created_by, notes, previous_schedule_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        scheduleData.name,
        null,
        scheduleData.departmentId,
        scheduleData.startDate,
        scheduleData.endDate,
        'draft',
        scheduleData.createdBy,
        scheduleData.notes || null,
        scheduleData.previousScheduleId ?? null
      ]
    );
    return result.insertId;
  }

  /** Refuses a period that is out of order, or that another live schedule of the department (not `selfId`) covers. */
  private async assertPeriodFree(
    connection: PoolConnection,
    period: { departmentId: number; startDate: string; endDate: string },
    selfId = 0
  ): Promise<void> {
    // Calendar days as `YYYY-MM-DD`, which compare correctly as strings.
    if (period.startDate > period.endDate) throw new ConflictError('End date must not be before start date');

    // FOR UPDATE acquires gap locks under InnoDB REPEATABLE READ, preventing
    // concurrent INSERTs in the same date window from racing past this check.
    const [overlapRows] = await connection.execute<RowDataPacket[]>(
      `SELECT id FROM schedules
      WHERE department_id = ?
      AND id <> ?
      AND status IN ('draft', 'published')
      AND start_date <= ? AND end_date >= ?
      LIMIT 1
      FOR UPDATE`,
      [period.departmentId, selfId, period.endDate, period.startDate]
    );
    if (overlapRows.length > 0) {
      throw new ConflictError('A schedule already exists for this department in the specified date range');
    }
  }

  async getScheduleById(id: number): Promise<Schedule | null> {
    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT
          s.id, s.name, s.department_id, s.start_date, s.end_date,
          s.status, s.published_at, s.notes, s.created_at, s.updated_at,
          s.previous_schedule_id,
          d.name as department_name,
          d.org_unit_id as department_org_unit_id,
          COUNT(DISTINCT sh.id) as total_shifts,
          COUNT(DISTINCT sa.id) as total_assignments
        FROM schedules s
        LEFT JOIN departments d ON s.department_id = d.id
        LEFT JOIN shifts sh ON s.id = sh.schedule_id AND ${liveShift('sh')}
        LEFT JOIN shift_assignments sa ON sh.id = sa.shift_id AND ${ACTIVE_ASSIGNMENT}
        WHERE s.id = ?
        GROUP BY s.id`,
        [id]
      );

      if (rows.length === 0) return null;

      const row = rows[0];
      const schedule: Schedule = {
        id: row.id,
        name: row.name,
        departmentId: row.department_id,
        departmentName: row.department_name,
        departmentOrgUnitId: row.department_org_unit_id ?? null,
        startDate: row.start_date,
        endDate: row.end_date,
        status: row.status,
        publishedAt: row.published_at,
        totalShifts: row.total_shifts || 0,
        totalAssignments: row.total_assignments || 0,
        notes: row.notes,
        previousScheduleId: row.previous_schedule_id ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
      return schedule;
    } catch (error) {
      logger.error('Failed to get schedule by ID:', error);
      throw error;
    }
  }

  async getAllSchedules(filters?: {
    departmentId?: number;
    status?: string;
    startDate?: string;
    endDate?: string;
    orgUnitIds?: number[];
    draftUnitIds?: number[];
  }, pagination?: { limit: number; offset: number }): Promise<Schedule[]> {
    try {
      let query = `
        SELECT
          s.id, s.name, s.department_id, s.start_date, s.end_date,
          s.status, s.published_at, s.notes, s.created_at, s.updated_at,
          s.previous_schedule_id,
          d.name as department_name,
          COUNT(DISTINCT sh.id) as total_shifts,
          COUNT(DISTINCT sa.id) as total_assignments
        FROM schedules s
        LEFT JOIN departments d ON s.department_id = d.id
        LEFT JOIN shifts sh ON s.id = sh.schedule_id AND ${liveShift('sh')}
        LEFT JOIN shift_assignments sa ON sh.id = sa.shift_id AND ${ACTIVE_ASSIGNMENT}
      `;

      const conditions: string[] = [];
      const params: SqlParam[] = [];

      if (filters?.departmentId) { conditions.push('s.department_id = ?'); params.push(filters.departmentId); }
      if (filters?.status) { conditions.push('s.status = ?'); params.push(filters.status); }
      if (filters?.startDate) { conditions.push('s.end_date >= ?'); params.push(filters.startDate); }
      if (filters?.endDate) { conditions.push('s.start_date <= ?'); params.push(filters.endDate); }
      // An empty scope matches nothing — never everything (see AccessPolicy).
      const scope = unitCondition('d.org_unit_id', filters?.orgUnitIds);
      if (scope) { conditions.push(scope.sql); params.push(...scope.params); }
      if (filters?.draftUnitIds) conditions.push(visibleSchedule(filters.draftUnitIds, 's.id'));

      if (conditions.length > 0) query += ' WHERE ' + conditions.join(' AND ');
      // `s.id` breaks start-date ties, so a page boundary never repeats or
      // skips a schedule.
      query += ' GROUP BY s.id ORDER BY s.start_date DESC, s.id DESC';
      query += ` ${pagination ? limitOffsetClause(pagination) : UNPAGINATED_LIMIT}`;

      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);
      if (!pagination) assertNotCut(rows, 'schedules');

      return rows.map((row: any) => ({
        id: row.id,
        name: row.name,
        departmentId: row.department_id,
        departmentName: row.department_name,
        startDate: row.start_date,
        endDate: row.end_date,
        status: row.status,
        publishedAt: row.published_at,
        totalShifts: row.total_shifts || 0,
        totalAssignments: row.total_assignments || 0,
        notes: row.notes,
        previousScheduleId: row.previous_schedule_id ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }));
    } catch (error) {
      logger.error('Failed to get all schedules:', error);
      throw error;
    }
  }

  async countSchedules(filters?: {
    departmentId?: number;
    status?: string;
    startDate?: string;
    endDate?: string;
    orgUnitIds?: number[];
    draftUnitIds?: number[];
  }): Promise<number> {
    try {
      let query = `SELECT COUNT(DISTINCT s.id) AS total FROM schedules s LEFT JOIN departments d ON s.department_id = d.id`;
      const conditions: string[] = [];
      const params: SqlParam[] = [];

      if (filters?.departmentId) { conditions.push('s.department_id = ?'); params.push(filters.departmentId); }
      if (filters?.status) { conditions.push('s.status = ?'); params.push(filters.status); }
      if (filters?.startDate) { conditions.push('s.end_date >= ?'); params.push(filters.startDate); }
      if (filters?.endDate) { conditions.push('s.start_date <= ?'); params.push(filters.endDate); }
      // An empty scope matches nothing — never everything (see AccessPolicy).
      const scope = unitCondition('d.org_unit_id', filters?.orgUnitIds);
      if (scope) { conditions.push(scope.sql); params.push(...scope.params); }
      if (filters?.draftUnitIds) conditions.push(visibleSchedule(filters.draftUnitIds, 's.id'));

      if (conditions.length > 0) query += ' WHERE ' + conditions.join(' AND ');

      const [rows] = await this.pool.execute<RowDataPacket[]>(query, params);
      return Number(rows[0]?.total ?? 0);
    } catch (error) {
      logger.error('Failed to count schedules:', error);
      throw error;
    }
  }

  /**
   * Copies a schedule and its shifts, without assignments, to a new period.
   * Shifts whose day does not exist in it, as the 31st of a month copied to a
   * shorter one, are left out and counted.
   */
  async duplicateSchedule(
    sourceId: number,
    copy: Pick<CreateScheduleRequest, 'name' | 'startDate' | 'endDate'>,
    createdBy: number
  ): Promise<Schedule & { skippedShifts: number }> {
    try {
      const { newScheduleId, skippedShifts } = await withTransaction(this.pool, async (connection) => {
        const [sourceRows] = await connection.execute<RowDataPacket[]>(
          'SELECT name, department_id, start_date FROM schedules WHERE id = ? LIMIT 1',
          [sourceId]
        );
        if (sourceRows.length === 0) throw new NotFoundError('Source schedule not found');

        const source = sourceRows[0];
        const newScheduleId = await this.insertDraft(connection, {
          ...copy,
          departmentId: source.department_id,
          createdBy,
          notes: `Cloned from ${source.name}`,
        });

        // Whole calendar days between the two period starts, computed on
        // "YYYY-MM-DD" strings anchored to UTC. The previous arithmetic
        // subtracted the driver's LOCAL-midnight Date from a UTC-midnight one
        // and rendered the result with `toISOString()`: west of UTC the
        // offset floored one day short, east of UTC the rendering rolled back
        // a day, so every cloned shift landed a day early on any server not
        // running in UTC — and a 23-hour DST day could do the same on its own.
        const dayOffset = Math.round(
          (dateToMs(copy.startDate) - dateToMs(DateUtils.toDateString(source.start_date))) / DAY_MS
        );

        const [shifts] = await connection.execute<RowDataPacket[]>(
          `SELECT * FROM shifts s WHERE schedule_id = ? AND ${liveShift()}`,
          [sourceId]
        );

        // Build old->new shift ID map and insert all shifts.
        const oldToNewShiftId = new Map<number, number>();
        for (const shift of shifts) {
          const shiftDate = new Date(
            dateToMs(DateUtils.toDateString(shift.date)) + dayOffset * DAY_MS
          )
            .toISOString()
            .slice(0, 10);
          if (shiftDate < copy.startDate || shiftDate > copy.endDate) continue;
          const [shiftResult] = await connection.execute<ResultSetHeader>(
            `INSERT INTO shifts (schedule_id, department_id, template_id, date, start_time, end_time, min_staff, max_staff, notes, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
            [newScheduleId, shift.department_id, shift.template_id, shiftDate, shift.start_time, shift.end_time, shift.min_staff, shift.max_staff, shift.notes]
          );
          oldToNewShiftId.set(shift.id as number, shiftResult.insertId);
        }

        // Bulk-fetch all skills for the original shifts, then bulk-insert for the clones.
        if (oldToNewShiftId.size > 0) {
          const oldIds = [...oldToNewShiftId.keys()];
          const placeholders = oldIds.map(() => '?').join(', ');
          const [allSkills] = await connection.execute<RowDataPacket[]>(
            `SELECT shift_id, skill_id, min_proficiency, min_qualified_level, min_qualified_staff
            FROM shift_skills WHERE shift_id IN (${placeholders})`,
            oldIds
          );
          if (allSkills.length > 0) {
            const skillValues = allSkills.map((s) => [
              oldToNewShiftId.get(s.shift_id as number),
              s.skill_id,
              s.min_proficiency,
              s.min_qualified_level,
              s.min_qualified_staff,
            ]);
            const skillPlaceholders = skillValues.map(() => '(?, ?, ?, ?, ?)').join(', ');
            await connection.execute(
              `INSERT INTO shift_skills (shift_id, skill_id, min_proficiency, min_qualified_level, min_qualified_staff)
              VALUES ${skillPlaceholders}`,
              skillValues.flat()
            );
          }
        }

        const skippedShifts = shifts.length - oldToNewShiftId.size;
        await this.audit.write(
          {
            actorId: createdBy,
            action: 'schedule.duplicate',
            entityType: 'schedule',
            entityId: newScheduleId,
            description: `Schedule ${source.name} duplicated as ${copy.name}`,
            after: { sourceId, ...copy, createdShifts: oldToNewShiftId.size, skippedShifts },
            throwOnFailure: true,
          },
          connection
        );
        return { newScheduleId, skippedShifts };
      });
      logger.info(`Schedule cloned: ${sourceId} -> ${newScheduleId}`);

      const cloned = await this.getScheduleById(newScheduleId);
      if (!cloned) throw new Error('Failed to retrieve cloned schedule');
      return { ...cloned, skippedShifts };
    } catch (error) {
      logger.error('Failed to clone schedule:', error);
      throw error;
    }
  }

  async updateSchedule(id: number, scheduleData: UpdateScheduleRequest, actorId?: number): Promise<Schedule> {
    try {
      await withTransaction(this.pool, async (connection) => {
        const [existingRows] = await connection.execute<RowDataPacket[]>(
          `SELECT status, department_id, name, start_date, end_date, notes, previous_schedule_id
             FROM schedules WHERE id = ? LIMIT 1 FOR UPDATE`,
          [id]
        );
        if (existingRows.length === 0) throw new NotFoundError('Schedule not found');

        const existing = existingRows[0];
        if (existing.status === 'archived') throw new ConflictError('Cannot modify archived schedule');

        const [startDate, endDate] = [existing.start_date, existing.end_date].map(DateUtils.toDateString);
        const period = {
          departmentId: existing.department_id as number,
          startDate: scheduleData.startDate ?? startDate,
          endDate: scheduleData.endDate ?? endDate,
        };
        // The edit form always sends both dates; an old schedule that breaks these rules can still be renamed.
        if (period.startDate !== startDate || period.endDate !== endDate) {
          await this.assertPeriodFree(connection, period, id);
          await this.assertHoldsItsShifts(connection, id, period);
        }

        const updates: string[] = [];
        const values: SqlParam[] = [];

        if (scheduleData.name !== undefined) { updates.push('name = ?'); values.push(scheduleData.name); }
        if (scheduleData.startDate !== undefined) { updates.push('start_date = ?'); values.push(scheduleData.startDate); }
        if (scheduleData.endDate !== undefined) { updates.push('end_date = ?'); values.push(scheduleData.endDate); }
        if (scheduleData.notes !== undefined) { updates.push('notes = ?'); values.push(scheduleData.notes); }
        if (scheduleData.previousScheduleId !== undefined) {
          // Explicit null is meaningful: it restores the default resolution
          // rather than saying there is no predecessor, so it must be told apart
          // from the field being absent.
          if (scheduleData.previousScheduleId !== null) {
            await this.assertUsablePredecessor(connection, {
              predecessorId: scheduleData.previousScheduleId,
              departmentId: period.departmentId,
              startDate: period.startDate,
              selfId: id,
            });
          }
          updates.push('previous_schedule_id = ?');
          values.push(scheduleData.previousScheduleId);
        }

        if (updates.length > 0) {
          values.push(id);
          await connection.execute(
            `UPDATE schedules SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            values
          );
        }

        const before = {
          name: existing.name,
          startDate,
          endDate,
          notes: existing.notes,
          previousScheduleId: existing.previous_schedule_id,
        };
        await this.audit.write(
          {
            actorId: actorId ?? null,
            action: 'schedule.update',
            entityType: 'schedule',
            entityId: id,
            description: `Schedule updated: ${existing.name}`,
            before,
            after: { ...before, ...scheduleData },
            throwOnFailure: true,
          },
          connection
        );
      });
      logger.info(`Schedule updated successfully: ${id}`);

      const updatedSchedule = await this.getScheduleById(id);
      if (!updatedSchedule) throw new NotFoundError('Schedule not found after update');
      return updatedSchedule;
    } catch (error) {
      logger.error('Failed to update schedule:', error);
      throw error;
    }
  }

  /** The other half of `assertFitsSchedule`: a schedule may not move away from its shifts. */
  private async assertHoldsItsShifts(
    connection: PoolConnection,
    id: number,
    { startDate, endDate }: { startDate: string; endDate: string }
  ): Promise<void> {
    const [[{ outside }]] = await connection.execute<RowDataPacket[]>(
      'SELECT COUNT(*) AS outside FROM shifts WHERE schedule_id = ? AND (date < ? OR date > ?)',
      [id, startDate, endDate]
    );
    if (outside > 0) {
      throw new ConflictError(`${outside} shift(s) are outside the new period; move or delete them first`);
    }
  }

  async deleteSchedule(id: number, actorId?: number): Promise<boolean> {
    try {
      // Read ahead of the transaction: a plain read inside it would fix its view before the locks are held.
      const [shifts] = await this.pool.execute<RowDataPacket[]>('SELECT id FROM shifts WHERE schedule_id = ?', [id]);
      await withTransaction(this.pool, async (connection) => {
        if (shifts.length > 0) await lockOpenShifts(connection, shifts.map((shift) => shift.id as number), 'UPDATE');
        const [scheduleRows] = await connection.execute<RowDataPacket[]>(
          'SELECT status, name, department_id, start_date, end_date FROM schedules WHERE id = ? LIMIT 1 FOR UPDATE',
          [id]
        );
        if (scheduleRows.length === 0) throw new NotFoundError('Schedule not found');

        const schedule = scheduleRows[0];
        if (schedule.status !== 'draft') {
          throw new ConflictError('Only draft schedules can be deleted. Archive published schedules instead.');
        }
        await assertNoRecords(connection, 's.schedule_id', id);

        await connection.execute(
          `DELETE sa FROM shift_assignments sa
          JOIN shifts sh ON sa.shift_id = sh.id
          WHERE sh.schedule_id = ?`,
          [id]
        );
        await connection.execute(
          `DELETE ss FROM shift_skills ss
          JOIN shifts sh ON ss.shift_id = sh.id
          WHERE sh.schedule_id = ?`,
          [id]
        );
        await connection.execute('DELETE FROM shifts WHERE schedule_id = ?', [id]);

        const [result] = await connection.execute<ResultSetHeader>(
          'DELETE FROM schedules WHERE id = ?',
          [id]
        );
        if (result.affectedRows === 0) throw new NotFoundError('Schedule not found');

        await this.audit.write(
          {
            actorId: actorId ?? null,
            action: 'schedule.delete',
            entityType: 'schedule',
            entityId: id,
            description: `Schedule deleted: ${schedule.name}`,
            before: {
              name: schedule.name,
              departmentId: schedule.department_id,
              startDate: DateUtils.toDateString(schedule.start_date),
              endDate: DateUtils.toDateString(schedule.end_date),
            },
            throwOnFailure: true,
          },
          connection
        );
      });
      logger.info(`Schedule deleted successfully: ${id}`);
      return true;
    } catch (error) {
      logger.error('Failed to delete schedule:', error);
      throw error;
    }
  }

  /**
   * Refuses a predecessor that cannot be one.
   *
   * The foreign key only proves the row exists. What makes a schedule a usable
   * predecessor is that it belongs to the same department — continuity is
   * about the same people — and that it does not start after this one, which
   * would make the sequence circular in meaning if not in data. A schedule
   * cannot precede itself.
   *
   * Overlap is deliberately allowed. An archived generation for the same
   * period is exactly the case the explicit column exists for: the manager is
   * saying "this is the one that happened".
   */
  private async assertUsablePredecessor(
    connection: PoolConnection,
    input: { predecessorId: number; departmentId: number; startDate: string; selfId?: number }
  ): Promise<void> {
    if (input.selfId !== undefined && input.predecessorId === input.selfId) {
      throw new ConflictError('A schedule cannot continue from itself');
    }
    const [rows] = await connection.execute<RowDataPacket[]>(
      'SELECT department_id, start_date FROM schedules WHERE id = ? LIMIT 1',
      [input.predecessorId]
    );
    if (rows.length === 0) throw new NotFoundError('Previous schedule not found');
    if ((rows[0].department_id as number) !== input.departmentId) {
      throw new ConflictError('The previous schedule must belong to the same department');
    }
    if (DateUtils.toDateString(rows[0].start_date) > input.startDate) {
      throw new ConflictError('The previous schedule cannot start after this one');
    }
  }

  /**
   * The schedules that could plausibly precede this one, newest first.
   *
   * Exists so the choice can be made from a list rather than by knowing an id.
   * Archived ones are included on purpose — an abandoned generation for the
   * period is precisely what a manager might be choosing between, and
   * excluding it would hide the case this feature was built for.
   *
   * The one that would be used if nothing is chosen is flagged rather than
   * left for the caller to re-derive, so the UI can show "current default"
   * without reimplementing the rule.
   */
  async getPredecessorCandidates(id: number, draftUnitIds?: number[]): Promise<Array<{
    id: number;
    name: string;
    startDate: string;
    endDate: string;
    status: string;
    isCurrent: boolean;
    isDefault: boolean;
  }>> {
    const [selfRows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT department_id, start_date, previous_schedule_id FROM schedules WHERE id = ? LIMIT 1',
      [id]
    );
    if (selfRows.length === 0) throw new NotFoundError('Schedule not found');
    const self = selfRows[0];

    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, name, start_date, end_date, status FROM schedules s
        WHERE department_id = ?
          AND id != ?
          AND start_date <= ?
          AND ${visibleSchedule(draftUnitIds, 's.id')}
        ORDER BY end_date DESC, id DESC`,
      [self.department_id, id, self.start_date]
    );

    // The default is the most recent PUBLISHED one ending before this starts —
    // the same rule the optimizer applies, stated in one place here and read
    // from the same ordering.
    const defaultId = rows.find(
      (r) => r.status === 'published' && DateUtils.toDateString(r.end_date) < DateUtils.toDateString(self.start_date)
    )?.id as number | undefined;

    return rows.map((r) => ({
      id: r.id as number,
      name: r.name as string,
      startDate: DateUtils.toDateString(r.start_date),
      endDate: DateUtils.toDateString(r.end_date),
      status: r.status as string,
      isCurrent: (self.previous_schedule_id as number | null) === r.id,
      isDefault: (self.previous_schedule_id as number | null) === null && r.id === defaultId,
    }));
  }

  async publishSchedule(id: number, actorId?: number | null, reason?: string): Promise<Schedule> {
    try {
      await withTransaction(this.pool, async (connection) => {
        const [published] = await connection.execute<ResultSetHeader>(
          `UPDATE schedules
          SET status = 'published', published_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = 'draft'`,
          [id]
        );
        if (published.affectedRows === 0) throw new ConflictError('Only a draft schedule can be published');

        // Read once the schedule is locked, so it holds every booking made
        // before; a later one waits and pins itself.
        const [shifts] = await connection.execute<RowDataPacket[]>(
          `SELECT sa.id AS assignment_id
             FROM shifts s
             LEFT JOIN shift_assignments sa ON sa.shift_id = s.id AND sa.status IN ('pending', 'confirmed')
            WHERE s.schedule_id = ? AND ${liveShift()}`,
          [id]
        );
        if (shifts.length === 0) throw new ConflictError('Cannot publish schedule with no shifts');
        const assignmentIds = shifts.flatMap((shift) => shift.assignment_id ?? []);
        if (assignmentIds.length === 0) return;

        // Publishing is what turns an assignment into a COMMITMENT: it is the
        // moment people are told, and from here a re-solve must plan around it
        // rather than reconsider it.
        //
        // This is the write the pin column was added for and never got — the
        // migration backfilled schedules that were already published, so the
        // machinery worked exactly once, for rows that existed before it. Every
        // schedule published afterwards handed the optimizer an empty pinned set,
        // leaving the disruption objective nothing to charge and the re-solve
        // diff permanently empty.
        //
        // In the same transaction as the status change, because "published" and
        // "committed" are one fact; a crash between them would leave a live
        // schedule the optimizer is free to reshuffle.
        //
        // Only `pending` and `confirmed`: a declined or cancelled assignment is
        // not something anyone is relying on, and pinning it would ask the
        // optimizer to preserve work nobody is doing.
        //
        // By id: a JOIN would lock the shifts too, against the order in placement.ts.
        await connection.execute(
          `UPDATE shift_assignments SET is_pinned = TRUE
            WHERE id IN (${inClause(assignmentIds)}) AND status IN ('pending', 'confirmed')`
        );
      });
      logger.info(`Schedule published successfully: ${id}`);

      const publishedSchedule = await this.getScheduleById(id);
      if (!publishedSchedule) throw new NotFoundError('Schedule not found after publishing');

      await this.audit.write({
        actorId: actorId ?? null,
        action: 'schedule.publish',
        entityType: 'schedule',
        entityId: id,
        description: `Schedule published: ${publishedSchedule.name}`,
        justification: reason ?? null,
        after: { id, status: 'published' },
      });

      // One notification per employee actually on the roster — this is the
      // signal that "the schedule is available", not just an audit entry.
      // In the simulation harness this same event is what an employee
      // thread waits on before checking its own assignments for errors.
      const [assignedRows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT DISTINCT sa.user_id
           FROM shift_assignments sa
           JOIN shifts s ON s.id = sa.shift_id
          WHERE s.schedule_id = ? AND ${ACTIVE_ASSIGNMENT}`,
        [id]
      );
      for (const row of assignedRows) {
        this.notifications.notifyAsync({
          userId: row.user_id as number,
          type: 'schedule.published',
          title: 'Schedule published',
          body: `"${publishedSchedule.name}" is now available — check your assigned shifts.`,
          link: '/my-shifts',
        });
      }

      // Best-effort, same as the notification loop above: a webhook
      // subscriber hears about the publish as one event, not once per
      // assigned employee.
      this.webhooks
        .dispatch('schedule.published', {
          scheduleId: id,
          name: publishedSchedule.name,
          publishedAt: publishedSchedule.publishedAt,
        })
        .catch((err) => logger.error('Webhook dispatch failed for schedule.published', { error: err }));

      return publishedSchedule;
    } catch (error) {
      logger.error('Failed to publish schedule:', error);
      throw error;
    }
  }

  async archiveSchedule(id: number, actorId?: number | null): Promise<Schedule> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();

        const [scheduleRows] = await connection.execute<RowDataPacket[]>(
          'SELECT status, end_date < CURDATE() AS is_over FROM schedules WHERE id = ? LIMIT 1 FOR UPDATE',
          [id]
        );
        if (scheduleRows.length === 0) throw new NotFoundError('Schedule not found');
        const previousStatus = scheduleRows[0].status as string;
        if (previousStatus !== 'draft' && previousStatus !== 'published') {
          throw new ConflictError(`Cannot archive schedule in '${previousStatus}' status`);
        }

        // The schedule comes before its assignments, the order every other writer takes them in.
        const [openRows] = await connection.execute<RowDataPacket[]>(
          `SELECT sa.id
             FROM shift_assignments sa
             JOIN shifts sh ON sa.shift_id = sh.id
            WHERE sh.schedule_id = ? AND sa.status IN ('pending', 'confirmed')
              FOR UPDATE OF sa`,
          [id]
        );
        if (openRows.length > 0 && !scheduleRows[0].is_over) {
          throw new ConflictError(
            `The schedule is not over and ${openRows.length} assignment(s) on it are still open; archive it after its last day`
          );
        }
        const settled =
          openRows.length > 0 ? await this.settleAssignments(connection, openRows.map((row) => row.id as number)) : {};

        // A plan nobody decided would otherwise wait for ever.
        await connection.execute(
          `UPDATE schedule_replan_proposals SET status = 'superseded', updated_at = CURRENT_TIMESTAMP
            WHERE schedule_id = ? AND status = 'pending'`,
          [id]
        );

        const [result] = await connection.execute<ResultSetHeader>(
          `UPDATE schedules
          SET status = 'archived', updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status = ?`,
          [id, previousStatus]
        );
        if (result.affectedRows === 0) throw new NotFoundError('Schedule not found');

        await connection.commit();
        logger.info(`Schedule archived successfully: ${id}`);

        const archivedSchedule = await this.getScheduleById(id);
        if (!archivedSchedule) throw new NotFoundError('Schedule not found after archiving');

        await this.audit.write({
          actorId: actorId ?? null,
          action: 'schedule.archive',
          entityType: 'schedule',
          entityId: id,
          description: `Schedule archived: ${archivedSchedule.name}`,
          before: { id, status: previousStatus },
          after: { id, status: 'archived', ...settled },
        });

        return archivedSchedule;
      } catch (error) {
        await connection.rollback();
        logger.error('Failed to archive schedule:', error);
        throw error;
      }
    });
  }

  /**
   * Closes the open assignments of a schedule that is over: confirmed work is
   * completed and unanswered invitations expire. Someone who clocked in did
   * work, whether or not they ever answered.
   */
  private async settleAssignments(
    connection: PoolConnection,
    assignmentIds: number[]
  ): Promise<{ completed: number; expired: number }> {
    const ids = inClause(assignmentIds);
    const [completed] = await connection.execute<ResultSetHeader>(
      `UPDATE shift_assignments sa SET sa.status = 'completed'
        WHERE sa.id IN (${ids})
          AND (sa.status = 'confirmed' OR EXISTS (
            SELECT 1 FROM attendance_records ar WHERE ar.shift_assignment_id = sa.id AND ar.status <> 'rejected'))`
    );
    const [expired] = await connection.execute<ResultSetHeader>(
      `UPDATE shift_assignments SET status = 'cancelled' WHERE id IN (${ids}) AND status = 'pending'`
    );
    return { completed: completed.affectedRows, expired: expired.affectedRows };
  }

  // ── Thin delegates — real logic lives in ScheduleOptimizationOrchestrator ──

  async getSchedulesByDateRange(startDate: string, endDate: string, departmentId?: number): Promise<Schedule[]> {
    return this.getAllSchedules({ startDate, endDate, departmentId });
  }

  async getSchedulesByDepartment(departmentId: number, draftUnitIds?: number[]): Promise<Schedule[]> {
    return this.getAllSchedules({ departmentId, draftUnitIds });
  }

  async getSchedulesByUser(userId: number, orgUnitIds?: number[], draftUnitIds?: number[]): Promise<Schedule[]> {
    return this.orchestrator.getSchedulesByUser(userId, orgUnitIds, draftUnitIds);
  }

  async getScheduleStatistics(id: number): Promise<{
    totalShifts: number;
    totalAssignments: number;
    fullyStaffedShifts: number;
    understaffedShifts: number;
    overstaffedShifts: number;
    emptyShifts: number;
    totalStaffNeeded: number;
    totalStaffAssigned: number;
    coveragePercentage: number;
  }> {
    return this.orchestrator.getScheduleStatistics(id);
  }

  async getScheduleShifts(scheduleId: number): Promise<ScheduleWithShifts['shifts']> {
    return this.orchestrator.getScheduleShifts(scheduleId);
  }

  async getScheduleWithShifts(scheduleId: number): Promise<ScheduleWithShifts | null> {
    return this.orchestrator.getScheduleWithShifts(scheduleId);
  }

  async generateOptimizedSchedule(
    scheduleId: number,
    createdBy: number
  ): Promise<GenerationResult> {
    return this.orchestrator.generateOptimizedSchedule(scheduleId, createdBy);
  }
}
