/**
 * On-call service (F21).
 *
 * On-call periods are modelled alongside shifts. A regular shift means
 * active duty; an on-call period means "be reachable, come in if paged".
 * Each period needs `min_staff..max_staff` users available; assignments
 * are tracked separately so a user can be on-call for one window while
 * actively working a different shift in another. Nobody is put on call while
 * they are absent or during their own shift. On-call hours are not working
 * time: no working-time limit counts them (#1058).
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { withTransaction } from '../utils/transaction';
import { ABSENT_SQL, assertNotCut, inClause, UNAVAILABLE_FOR_SHIFT_SQL, UNPAGINATED_LIMIT } from '../utils/sql';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { logger } from '../config/logger';
import type { SqlParam } from '../types';
import { DateUtils } from '../utils';
import { unitCondition } from './access/AccessPolicy';
import { AssignmentValidator } from './AssignmentValidator';
import { NotificationService } from './NotificationService';
import { lockPersons } from './placement';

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
  userName: string;
  assignedAt: string;
  assignedBy: number | null;
  notes: string | null;
}

interface Times {
  date: string;
  startTime: string;
  endTime: string;
}

interface Notice {
  type: string;
  title: string;
  body: string;
}

const timesOf = (row: RowDataPacket): Times => ({
  date: DateUtils.toDateString(row.date),
  startTime: row.start_time,
  endTime: row.end_time,
});

const boundsOf = ({ date, startTime, endTime }: Times) => DateUtils.shiftBounds(date, startTime, endTime);

const hoursOf = ({ startTime, endTime }: Pick<Times, 'startTime' | 'endTime'>): string =>
  `${startTime.slice(0, 5)}–${endTime.slice(0, 5)}`;

const describePeriod = (times: Times): string => `on call ${times.date} ${hoursOf(times)}`;

const changeNotice = (body: string): Notice => ({
  type: 'on_call.changed',
  title: 'Your on-call periods have changed',
  body,
});

const assertStaffRange = (minStaff: number, maxStaff: number): void => {
  if (minStaff < 1) throw new ConflictError('minStaff must be >= 1');
  if (maxStaff < minStaff) throw new ConflictError('maxStaff must be >= minStaff');
};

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
  userName: row.user_name as string,
  assignedAt: row.assigned_at as string,
  assignedBy: (row.assigned_by as number | null) ?? null,
  notes: (row.notes as string | null) ?? null,
});

/** The duties of one person that have not started. */
const DUTIES_AHEAD_SQL = `a.user_id = ? AND TIMESTAMP(s.date, s.start_time) > NOW()`;

/** Periods with their department and head count. The caller adds its conditions and `GROUP BY p.id`. */
const PERIOD_SELECT_SQL = `
  SELECT p.*, d.name AS department_name, COUNT(a.id) AS assigned_count
    FROM on_call_periods p
    LEFT JOIN departments d ON p.department_id = d.id
    LEFT JOIN on_call_assignments a ON a.period_id = p.id`;

export class OnCallService {
  private notifications: NotificationService;
  private validator: AssignmentValidator;

  constructor(private pool: Pool) {
    this.validator = new AssignmentValidator(pool);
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
    assertStaffRange(minStaff, maxStaff);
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
        ${UNPAGINATED_LIMIT}`,
      params
    );
    assertNotCut(rows, 'on-call periods');
    return rows.map(mapPeriod);
  }

  /** Moving a period is refused when one of its people is not free at the new time. */
  async updatePeriod(id: number, input: UpdateOnCallPeriodInput, actorId: number): Promise<OnCallPeriod> {
    await withTransaction(this.pool, async (conn) => {
      const period = await this.lockPeriod(conn, id);
      const before = timesOf(period);
      const after = {
        date: input.date ?? before.date,
        startTime: input.startTime ?? before.startTime,
        endTime: input.endTime ?? before.endTime,
      };
      const minStaff = input.minStaff ?? (period.min_staff as number);
      const maxStaff = input.maxStaff ?? (period.max_staff as number);
      assertStaffRange(minStaff, maxStaff);
      const moved = String(boundsOf(after)) !== String(boundsOf(before));
      const onPeriod = moved ? await this.peopleOn(conn, id) : [];
      const people = onPeriod.length > 0 ? await lockPersons(conn, onPeriod) : [];

      await conn.execute(
        `UPDATE on_call_periods
            SET date = ?, start_time = ?, end_time = ?, min_staff = ?, max_staff = ?, notes = ?
          WHERE id = ?`,
        [
          after.date,
          after.startTime,
          after.endTime,
          minStaff,
          maxStaff,
          input.notes === undefined ? period.notes : input.notes,
          id,
        ]
      );
      await this.assertFree(conn, people, id, after);
      await this.tell(
        conn,
        period,
        people,
        actorId,
        changeNotice(`Moved: ${describePeriod(before)} is now ${describePeriod(after)}.`)
      );
    });
    const updated = await this.getPeriodById(id);
    if (!updated) throw new NotFoundError('On-call period not found after update');
    return updated;
  }

  async deletePeriod(id: number, actorId: number): Promise<void> {
    await withTransaction(this.pool, async (conn) => {
      const period = await this.lockPeriod(conn, id);
      const people = await this.peopleOn(conn, id);
      await conn.execute(`DELETE FROM on_call_periods WHERE id = ?`, [id]);
      await this.tell(conn, period, people, actorId, changeNotice(`No longer assigned to you: ${describePeriod(timesOf(period))}.`));
    });
  }

  private async lockPeriod(conn: PoolConnection, id: number): Promise<RowDataPacket> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT * FROM on_call_periods WHERE id = ? FOR UPDATE`,
      [id]
    );
    if (rows.length === 0) throw new NotFoundError('On-call period not found');
    return rows[0];
  }

  private async peopleOn(conn: PoolConnection, periodId: number): Promise<number[]> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT user_id FROM on_call_assignments WHERE period_id = ? ORDER BY user_id FOR UPDATE`,
      [periodId]
    );
    return rows.map((row) => row.user_id as number);
  }

  /**
   * Refuses to have people on the period, as it is saved now, while they are absent or
   * work a shift. The caller has locked them, so no shift is booked for them between
   * this and the commit.
   */
  private async assertFree(
    conn: PoolConnection,
    userIds: number[],
    periodId: number,
    { date, startTime, endTime }: Times
  ): Promise<void> {
    for (const id of userIds) {
      const [[{ name, absent }]] = await conn.execute<RowDataPacket[]>(
        `SELECT CONCAT(u.first_name, ' ', u.last_name) AS name, ${ABSENT_SQL} AS absent
           FROM users u
           JOIN on_call_periods s ON s.id = ?
          WHERE u.id = ?`,
        [periodId, id]
      );
      if (absent) throw new ConflictError(`${name} is absent on ${date}`);
      const [shift] = await this.validator.checkConflicts(id, date, startTime, endTime, conn);
      if (shift) {
        throw new ConflictError(
          `${name} works a shift at that time: ${DateUtils.toDateString(shift.shiftDate)} ${hoursOf(shift)}`
        );
      }
    }
  }

  async assign(
    periodId: number,
    userId: number,
    assignedBy: number,
    notes: string | null = null
  ): Promise<OnCallAssignment> {
    await withTransaction(this.pool, async (conn) => {
      const period = await this.lockPeriod(conn, periodId);
      const assigned = await this.peopleOn(conn, periodId);
      const people = await lockPersons(conn, [userId]);
      if (people.length === 0) throw new NotFoundError('User not found or inactive');
      if (assigned.length >= period.max_staff) {
        throw new ConflictError('On-call period is already at max capacity');
      }
      const times = timesOf(period);
      await this.assertFree(conn, people, periodId, times);

      await conn.execute(
        `INSERT INTO on_call_assignments (period_id, user_id, assigned_by, notes)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE notes = VALUES(notes)`,
        [periodId, userId, assignedBy, notes]
      );

      if (assigned.includes(userId)) return;
      await this.tell(conn, period, [userId], assignedBy, {
        type: 'on_call.assigned',
        title: 'You are on call',
        body: `Assigned to you: ${describePeriod(times)}.`,
      });
    });
    logger.info(`On-call assignment: period=${periodId} user=${userId}`);
    const assignment = (await this.listAssignments(periodId)).find((a) => a.userId === userId);
    if (!assignment) throw new NotFoundError('On-call assignment not found after saving');
    return assignment;
  }

  /** Sends `notice` to `userIds`, except about a draft schedule or to the person who acted. */
  private async tell(
    conn: PoolConnection,
    period: RowDataPacket,
    userIds: number[],
    actorId: number,
    notice: Notice
  ): Promise<void> {
    if (period.schedule_id !== null) {
      const [drafts] = await conn.execute<RowDataPacket[]>(
        `SELECT 1 FROM schedules WHERE id = ? AND status = 'draft'`,
        [period.schedule_id]
      );
      if (drafts.length > 0) return;
    }
    for (const userId of userIds.filter((id) => id !== actorId)) {
      await this.notifications.notifyWithin(conn, { userId, ...notice, link: '/on-call' });
    }
  }

  async unassign(periodId: number, userId: number, actorId: number): Promise<boolean> {
    return withTransaction(this.pool, async (conn) => {
      const period = await this.lockPeriod(conn, periodId);
      const [res] = await conn.execute<ResultSetHeader>(
        `DELETE FROM on_call_assignments WHERE period_id = ? AND user_id = ?`,
        [periodId, userId]
      );
      if (res.affectedRows === 0) return false;
      await this.tell(conn, period, [userId], actorId, changeNotice(`No longer assigned to you: ${describePeriod(timesOf(period))}.`));
      return true;
    });
  }

  /**
   * Takes someone off call during an absence, in the transaction that
   * approves it. The manager of each department is told what to cover, or
   * `approverId` where there is none or the manager is the one absent.
   */
  async takeOffForAbsence(
    conn: PoolConnection,
    userId: number,
    unavailabilityId: number,
    approverId: number
  ): Promise<void> {
    const rows = await this.lockDuties(
      conn,
      `a.user_id = ? AND s.date >= CURDATE()
       AND EXISTS (SELECT 1 FROM user_unavailability un WHERE un.id = ? AND ${UNAVAILABLE_FOR_SHIFT_SQL})`,
      [userId, unavailabilityId]
    );
    if (rows.length === 0) return;
    await this.takeOff(conn, userId, rows, approverId, `${rows[0].user_name} is absent and no longer on call`);

    const lost = rows.filter((r) => r.schedule_status !== 'draft').map((r) => describePeriod(timesOf(r)));
    if (lost.length === 0 || userId === approverId) return;
    await this.notifications.notifyWithin(conn, {
      userId,
      ...changeNotice(`No longer assigned to you: ${lost.join(', ')}.`),
      link: '/on-call',
    });
  }

  /** How many periods `takeOffForEndedAccount` would free. */
  async countDutiesAhead(userId: number): Promise<number> {
    const [[row]] = await this.pool.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS total FROM on_call_assignments a JOIN on_call_periods s ON s.id = a.period_id
        WHERE ${DUTIES_AHEAD_SQL}`,
      [userId]
    );
    return Number(row.total);
  }

  /**
   * Takes someone whose account ends off the periods that have not started, and
   * returns the ids of those periods. The notice does not name the person: an
   * erasure must not write the name again. Call it before any write to the
   * account, because `assign` locks the assignments first, then the person.
   */
  async takeOffForEndedAccount(conn: PoolConnection, userId: number, actorId: number | null): Promise<number[]> {
    const rows = await this.lockDuties(conn, DUTIES_AHEAD_SQL, [userId]);
    if (rows.length > 0) await this.takeOff(conn, userId, rows, actorId, 'The account of someone on call has ended');
    return rows.map((row) => row.period_id as number);
  }

  private async lockDuties(conn: PoolConnection, condition: string, params: SqlParam[]): Promise<RowDataPacket[]> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT a.id, a.period_id, s.date, s.start_time, s.end_time, d.name AS department_name, d.manager_id,
              CONCAT(u.first_name, ' ', u.last_name) AS user_name, sc.status AS schedule_status
         FROM on_call_assignments a
         JOIN on_call_periods s ON s.id = a.period_id
         JOIN departments d ON d.id = s.department_id
         JOIN users u ON u.id = a.user_id
         LEFT JOIN schedules sc ON sc.id = s.schedule_id
        WHERE ${condition}
        ORDER BY s.date, s.start_time
          FOR UPDATE OF a`,
      params
    );
    return rows;
  }

  /** Removes `duties` and tells the manager of each department what to cover, or `actorId` without another manager. */
  private async takeOff(
    conn: PoolConnection,
    userId: number,
    duties: RowDataPacket[],
    actorId: number | null,
    reason: string
  ): Promise<void> {
    await conn.execute(`DELETE FROM on_call_assignments WHERE id IN (${inClause(duties.map((r) => r.id as number))})`);

    const toCover = new Map<number, string[]>();
    for (const row of duties) {
      const manager = row.manager_id && row.manager_id !== userId ? row.manager_id : actorId;
      if (manager === null) continue;
      const times = timesOf(row);
      const line = `${times.date} ${hoursOf(times)} ${row.department_name}`;
      toCover.set(manager, [...(toCover.get(manager) ?? []), line]);
    }
    for (const [manager, periods] of toCover) {
      await this.notifications.notifyWithin(conn, {
        userId: manager,
        type: 'on_call.uncovered',
        title: 'On-call periods to cover',
        body: `${reason}: ${periods.join('; ')}.`,
        link: '/on-call',
      });
    }
  }

  async listAssignments(periodId: number): Promise<OnCallAssignment[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT a.*, CONCAT(u.first_name, ' ', u.last_name) AS user_name
         FROM on_call_assignments a
         JOIN users u ON u.id = a.user_id
        WHERE a.period_id = ?
        ORDER BY a.assigned_at`,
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
        ${UNPAGINATED_LIMIT}`,
      params
    );
    assertNotCut(rows, 'on-call periods');
    return rows.map(mapPeriod);
  }
}
