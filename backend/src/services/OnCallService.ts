/**
 * On-call service (F21).
 *
 * On-call periods are modelled alongside shifts. A regular shift means
 * active duty; an on-call period means "be reachable, come in if paged".
 * Each period needs `min_staff..max_staff` users available; assignments
 * are tracked separately so a user can be on-call for one window while
 * actively working a different shift in another, as long as the F19
 * compliance engine accepts the combined load.
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { usingConnection } from '../utils/transaction';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { logger } from '../config/logger';
import { DateUtils } from '../utils';
import { unitCondition } from './access/AccessPolicy';
import { NotificationService } from './NotificationService';

/** `assigned` once `minStaff` people are on the period. */
type OnCallStatus = 'open' | 'assigned';

interface OnCallPeriod {
  id: number;
  scheduleId: number | null;
  departmentId: number;
  departmentName?: string;
  date: string;
  startTime: string;
  endTime: string;
  minStaff: number;
  maxStaff: number;
  notes: string | null;
  status: OnCallStatus;
  assignedCount: number;
  createdAt: string;
  updatedAt: string;
}

interface CreateOnCallPeriodInput {
  scheduleId?: number | null;
  departmentId: number;
  date: string;
  startTime: string;
  endTime: string;
  minStaff?: number;
  maxStaff?: number;
  notes?: string;
}

interface UpdateOnCallPeriodInput {
  date?: string;
  startTime?: string;
  endTime?: string;
  minStaff?: number;
  maxStaff?: number;
  notes?: string | null;
}

interface OnCallAssignment {
  id: number;
  periodId: number;
  userId: number;
  assignedAt: string;
  assignedBy: number | null;
  notes: string | null;
}

const mapPeriod = (row: RowDataPacket): OnCallPeriod => ({
  id: row.id as number,
  scheduleId: (row.schedule_id as number | null) ?? null,
  departmentId: row.department_id as number,
  departmentName: (row.department_name as string | undefined) ?? undefined,
  date:
    typeof row.date === 'string' ? row.date : DateUtils.fromMySQLDate(row.date as Date),
  startTime: row.start_time as string,
  endTime: row.end_time as string,
  minStaff: row.min_staff as number,
  maxStaff: row.max_staff as number,
  notes: (row.notes as string | null) ?? null,
  status: row.assigned_count >= row.min_staff ? 'assigned' : 'open',
  assignedCount: row.assigned_count as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

const mapAssignment = (row: RowDataPacket): OnCallAssignment => ({
  id: row.id as number,
  periodId: row.period_id as number,
  userId: row.user_id as number,
  assignedAt: row.assigned_at as string,
  assignedBy: (row.assigned_by as number | null) ?? null,
  notes: (row.notes as string | null) ?? null,
});

/** Periods with their department and head count. The caller adds its conditions and `GROUP BY p.id`. */
const PERIOD_SELECT_SQL = `
  SELECT p.*, d.name AS department_name, COUNT(a.id) AS assigned_count
    FROM on_call_periods p
    LEFT JOIN departments d ON p.department_id = d.id
    LEFT JOIN on_call_assignments a ON a.period_id = p.id`;

export class OnCallService {
  private notifications: NotificationService;

  constructor(private pool: Pool) {
    this.notifications = new NotificationService(pool);
  }

  /**
   * Validates time inputs and creates a new on-call period. The
   * `min_staff <= max_staff` check is enforced here rather than at the DB
   * level so the error message is friendly.
   */
  async createPeriod(input: CreateOnCallPeriodInput): Promise<OnCallPeriod> {
    const minStaff = input.minStaff ?? 1;
    const maxStaff = input.maxStaff ?? Math.max(2, minStaff);
    if (minStaff < 1) throw new ConflictError('minStaff must be >= 1');
    if (maxStaff < minStaff) throw new ConflictError('maxStaff must be >= minStaff');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new ValidationError('Invalid date');
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(input.startTime)) throw new ValidationError('Invalid startTime');
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(input.endTime)) throw new ValidationError('Invalid endTime');

    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO on_call_periods
            (schedule_id, department_id, date, start_time, end_time,
             min_staff, max_staff, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.scheduleId ?? null,
        input.departmentId,
        input.date,
        input.startTime,
        input.endTime,
        minStaff,
        maxStaff,
        input.notes ?? null,
      ]
    );
    const created = await this.getPeriodById(res.insertId);
    if (!created) throw new Error('Failed to retrieve created on-call period');
    logger.info(`On-call period created: id=${created.id}`);
    return created;
  }

  async getPeriodById(id: number): Promise<OnCallPeriod | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${PERIOD_SELECT_SQL} WHERE p.id = ? GROUP BY p.id`,
      [id]
    );
    return rows.length === 0 ? null : mapPeriod(rows[0]);
  }

  async listPeriods(filters: {
    /** The caller's org-unit scope (AccessPolicy.scopeFilter); absent = unrestricted. */
    orgUnitIds?: number[];
    departmentId?: number;
    status?: OnCallStatus;
    rangeStart?: string;
    rangeEnd?: string;
  } = {}): Promise<OnCallPeriod[]> {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filters.departmentId !== undefined) {
      conditions.push('p.department_id = ?');
      params.push(filters.departmentId);
    }
    if (filters.rangeStart) {
      conditions.push('p.date >= ?');
      params.push(filters.rangeStart);
    }
    if (filters.rangeEnd) {
      conditions.push('p.date <= ?');
      params.push(filters.rangeEnd);
    }
    const scope = unitCondition('d.org_unit_id', filters.orgUnitIds);
    if (scope) {
      conditions.push(scope.sql);
      params.push(...scope.params);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const having = filters.status
      ? `HAVING assigned_count ${filters.status === 'assigned' ? '>=' : '<'} p.min_staff`
      : '';
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${PERIOD_SELECT_SQL}${where}
        GROUP BY p.id ${having}
        ORDER BY p.date ASC, p.start_time ASC
        LIMIT 500`,
      params
    );
    return rows.map(mapPeriod);
  }

  async updatePeriod(id: number, input: UpdateOnCallPeriodInput): Promise<OnCallPeriod> {
    const updates: string[] = [];
    const values: Array<string | number | null> = [];
    if (input.date !== undefined) { updates.push('date = ?'); values.push(input.date); }
    if (input.startTime !== undefined) { updates.push('start_time = ?'); values.push(input.startTime); }
    if (input.endTime !== undefined) { updates.push('end_time = ?'); values.push(input.endTime); }
    if (input.minStaff !== undefined) { updates.push('min_staff = ?'); values.push(input.minStaff); }
    if (input.maxStaff !== undefined) { updates.push('max_staff = ?'); values.push(input.maxStaff); }
    if (input.notes !== undefined) { updates.push('notes = ?'); values.push(input.notes); }

    if (updates.length === 0) {
      const existing = await this.getPeriodById(id);
      if (!existing) throw new NotFoundError('On-call period not found');
      return existing;
    }
    values.push(id);
    const [res] = await this.pool.execute<ResultSetHeader>(
      `UPDATE on_call_periods SET ${updates.join(', ')} WHERE id = ?`,
      values
    );
    if (res.affectedRows === 0) throw new NotFoundError('On-call period not found');
    const updated = await this.getPeriodById(id);
    if (!updated) throw new NotFoundError('On-call period not found after update');
    return updated;
  }

  async deletePeriod(id: number): Promise<boolean> {
    const [res] = await this.pool.execute<ResultSetHeader>(
      `DELETE FROM on_call_periods WHERE id = ?`,
      [id]
    );
    if (res.affectedRows === 0) throw new NotFoundError('On-call period not found');
    return true;
  }

  async assign(
    periodId: number,
    userId: number,
    assignedBy: number,
    notes: string | null = null
  ): Promise<OnCallAssignment> {
    return usingConnection(this.pool, async (conn) => {
      try {
        await conn.beginTransaction();

        const [periodRows] = await conn.execute<RowDataPacket[]>(
          `SELECT id, max_staff, date, start_time, end_time,
                  (SELECT status FROM schedules WHERE id = on_call_periods.schedule_id) AS schedule_status,
                  (SELECT COUNT(*) FROM on_call_assignments
                    WHERE period_id = on_call_periods.id) AS assigned_count
             FROM on_call_periods WHERE id = ? FOR UPDATE`,
          [periodId]
        );
        if (periodRows.length === 0) throw new NotFoundError('On-call period not found');
        const period = periodRows[0];
        if ((period.assigned_count as number) >= (period.max_staff as number)) {
          throw new ConflictError('On-call period is already at max capacity');
        }

        // Read before the write: the upsert reports the same affectedRows for a new row and an unchanged one.
        const [alreadyAssigned] = await conn.execute<RowDataPacket[]>(
          `SELECT id FROM on_call_assignments WHERE period_id = ? AND user_id = ? FOR UPDATE`,
          [periodId, userId]
        );

        const [insRes] = await conn.execute<ResultSetHeader>(
          `INSERT INTO on_call_assignments (period_id, user_id, assigned_by, notes)
           VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE notes = VALUES(notes)`,
          [periodId, userId, assignedBy, notes]
        );

        if (alreadyAssigned.length === 0 && userId !== assignedBy && period.schedule_status !== 'draft') {
          const hours = `${String(period.start_time).slice(0, 5)}–${String(period.end_time).slice(0, 5)}`;
          await this.notifications.notifyWithin(conn, {
            userId,
            type: 'on_call.assigned',
            title: 'You are on call',
            body: `Assigned to you: on call ${DateUtils.toDateString(period.date)} ${hours}.`,
            link: '/on-call',
          });
        }

        await conn.commit();

        const [out] = await this.pool.execute<RowDataPacket[]>(
          `SELECT * FROM on_call_assignments WHERE id = ? OR (period_id = ? AND user_id = ?)
            ORDER BY id DESC LIMIT 1`,
          [insRes.insertId, periodId, userId]
        );
        logger.info(`On-call assignment: period=${periodId} user=${userId}`);
        return mapAssignment(out[0]);
      } catch (err) {
        await conn.rollback();
        throw err;
      }
    });
  }

  async unassign(periodId: number, userId: number): Promise<boolean> {
    const [res] = await this.pool.execute<ResultSetHeader>(
      `DELETE FROM on_call_assignments WHERE period_id = ? AND user_id = ?`,
      [periodId, userId]
    );
    return res.affectedRows > 0;
  }

  async listAssignments(periodId: number): Promise<OnCallAssignment[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT * FROM on_call_assignments WHERE period_id = ? ORDER BY assigned_at`,
      [periodId]
    );
    return rows.map(mapAssignment);
  }

  async listForUser(
    userId: number,
    options: { rangeStart?: string; rangeEnd?: string } = {}
  ): Promise<OnCallPeriod[]> {
    const conditions = ['p.id IN (SELECT period_id FROM on_call_assignments WHERE user_id = ?)'];
    const params: Array<string | number> = [userId];
    if (options.rangeStart) {
      conditions.push('p.date >= ?');
      params.push(options.rangeStart);
    }
    if (options.rangeEnd) {
      conditions.push('p.date <= ?');
      params.push(options.rangeEnd);
    }
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${PERIOD_SELECT_SQL} WHERE ${conditions.join(' AND ')}
        GROUP BY p.id
        ORDER BY p.date ASC, p.start_time ASC
        LIMIT 500`,
      params
    );
    return rows.map(mapPeriod);
  }
}
