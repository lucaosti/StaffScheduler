/**
 * Timesheets per person and the closing of attendance periods (#1030).
 *
 * A period belongs to one org unit and covers its people. Closing it stores
 * their hours, and `AttendanceService` then refuses to correct or add records
 * of those days. Reopening deletes the stored hours, and is refused once a
 * retention period has deleted records they were counted from.
 *
 * WHY CLOSING LOCKS THE PEOPLE. A correction reads the closed periods and a
 * closing reads the records, so without a common lock both could pass their
 * checks and the correction would change hours already closed. Both lock the
 * person and their records before reading anything else: whichever comes second
 * waits, then sees what the first one did.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { assertNotCut, UNPAGINATED_LIMIT } from '../utils/sql';
import { DateUtils } from '../utils';
import { withTransaction } from '../utils/transaction';
import { Punch, WorkedHours, workedHours } from '../utils/workedHours';
import { AuditLogService } from './AuditLogService';
import { unitCondition } from './access/AccessPolicy';

/** Weekly hours beyond which work is overtime for a person without a contract. */
const DEFAULT_WEEKLY_HOURS = 40;
const HOUR_MS = 3_600_000;

/**
 * Whether the day of the attendance record `ar` is closed for its person. The
 * lines say so, not the unit: they hold who was in it at closing.
 */
export const CLOSED_DAY_SQL = `EXISTS (
  SELECT 1 FROM attendance_period_lines l
    JOIN attendance_periods p ON p.id = l.period_id
   WHERE l.user_id = ar.user_id AND DATE(ar.clock_in) BETWEEN p.start_date AND p.end_date)`;

interface PeriodInput {
  orgUnitId: number;
  startDate: string;
  endDate: string;
}

interface AttendancePeriod extends PeriodInput {
  id: number;
  orgUnitName: string;
  closedBy: number | null;
  closedAt: string;
}

export interface TimesheetLine extends WorkedHours {
  userId: number;
  fullName: string;
  /** The total without the overtime. */
  ordinaryHours: number;
}

interface Timesheet {
  /** The closed period these hours are stored in, or null while it is open. */
  closedPeriodId: number | null;
  /** Records still open or waiting for approval, whose hours are not counted. */
  pendingRecords: number;
  lines: TimesheetLine[];
}

const PERIOD_SQL = `SELECT p.*, ou.name AS org_unit_name
   FROM attendance_periods p
   JOIN org_units ou ON ou.id = p.org_unit_id`;

const mapPeriod = (row: RowDataPacket): AttendancePeriod => ({
  id: row.id as number,
  orgUnitId: row.org_unit_id as number,
  orgUnitName: row.org_unit_name as string,
  startDate: DateUtils.toDateString(row.start_date),
  endDate: DateUtils.toDateString(row.end_date),
  closedBy: (row.closed_by as number | null) ?? null,
  closedAt: row.closed_at as string,
});

const toLine = (userId: number, fullName: string, hours: WorkedHours): TimesheetLine => ({
  userId,
  fullName,
  ordinaryHours: Number((hours.totalHours - hours.overtimeHours).toFixed(2)),
  ...hours,
});

export class TimesheetService {
  private audit: AuditLogService;
  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
  }

  async getTimesheet({ orgUnitId, startDate, endDate }: PeriodInput): Promise<Timesheet> {
    const [closed] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id FROM attendance_periods WHERE org_unit_id = ? AND start_date = ? AND end_date = ?`,
      [orgUnitId, startDate, endDate]
    );
    if (closed.length > 0) {
      const closedPeriodId = closed[0].id as number;
      return { closedPeriodId, pendingRecords: 0, lines: await this.getLines(closedPeriodId) };
    }
    return { closedPeriodId: null, ...(await this.calculate(this.pool, { orgUnitId, startDate, endDate })) };
  }

  /**
   * The hours of everyone in the unit, from approved records. A record belongs
   * to the day it starts. Days already closed for a person in another unit are
   * not counted again, but still fill their week.
   */
  private async calculate(
    db: Pick<Pool, 'execute'>,
    { orgUnitId, startDate, endDate }: PeriodInput
  ): Promise<Pick<Timesheet, 'pendingRecords' | 'lines'>> {
    // From the Monday of the first week: its earlier days count towards overtime.
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT u.id AS user_id, CONCAT(u.first_name, ' ', u.last_name) AS full_name,
              ar.clock_in, ar.clock_out, ar.status,
              YEARWEEK(ar.clock_in, 1) AS week,
              DATE(ar.clock_in) >= ? AS in_period,
              COALESCE(c.max_hours_per_week, ${DEFAULT_WEEKLY_HOURS}) AS weekly_limit,
              ${CLOSED_DAY_SQL} AS already_closed
         FROM user_org_units uou
         JOIN users u ON u.id = uou.user_id
         LEFT JOIN attendance_records ar
           ON ar.user_id = u.id
          AND ar.status <> 'rejected'
          AND DATE(ar.clock_in) BETWEEN DATE_SUB(?, INTERVAL WEEKDAY(?) DAY) AND ?
         LEFT JOIN user_employment_contracts uec
           ON uec.user_id = u.id
          AND DATE(ar.clock_in) BETWEEN uec.effective_from AND COALESCE(uec.effective_to, '9999-12-31')
         LEFT JOIN employment_contracts c ON c.id = uec.contract_id
        WHERE uou.org_unit_id = ?
        ORDER BY u.last_name, u.first_name, u.id, ar.clock_in`,
      [startDate, startDate, startDate, endDate, orgUnitId]
    );

    const people = new Map<number, { fullName: string; punches: Punch[] }>();
    let pendingRecords = 0;
    for (const row of rows) {
      const person = people.get(row.user_id) ?? { fullName: row.full_name as string, punches: [] };
      people.set(row.user_id, person);
      const inPeriod = Boolean(row.in_period);
      if (row.status === 'pending' && inPeriod) pendingRecords += 1;
      if (row.status !== 'approved') continue;
      person.punches.push({
        clockIn: new Date(row.clock_in),
        clockOut: new Date(row.clock_out),
        week: String(row.week),
        weeklyLimit: Number(row.weekly_limit),
        counted: inPeriod && !row.already_closed,
      });
    }
    return {
      pendingRecords,
      lines: [...people].map(([userId, { fullName, punches }]) => toLine(userId, fullName, workedHours(punches))),
    };
  }

  async listPeriods(orgUnitIds?: number[]): Promise<AttendancePeriod[]> {
    const units = unitCondition('p.org_unit_id', orgUnitIds);
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${PERIOD_SQL}${units ? ` WHERE ${units.sql}` : ''} ORDER BY p.start_date DESC, p.id DESC ${UNPAGINATED_LIMIT}`,
      units?.params ?? []
    );
    assertNotCut(rows, 'closed periods');
    return rows.map(mapPeriod);
  }

  async getPeriod(id: number): Promise<AttendancePeriod> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(`${PERIOD_SQL} WHERE p.id = ?`, [id]);
    if (rows.length === 0) throw new NotFoundError('Attendance period not found');
    return mapPeriod(rows[0]);
  }

  /** The hours stored for a closed period. */
  async getLines(periodId: number): Promise<TimesheetLine[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT l.*, CONCAT(u.first_name, ' ', u.last_name) AS full_name
         FROM attendance_period_lines l
         JOIN users u ON u.id = l.user_id
        WHERE l.period_id = ?
        ORDER BY u.last_name, u.first_name, u.id`,
      [periodId]
    );
    return rows.map((row) =>
      toLine(row.user_id, row.full_name, {
        totalHours: Number(row.total_hours),
        overtimeHours: Number(row.overtime_hours),
        nightHours: Number(row.night_hours),
        sundayHours: Number(row.sunday_hours),
      })
    );
  }

  async close(input: PeriodInput, actorId: number): Promise<AttendancePeriod> {
    const { orgUnitId, startDate, endDate } = input;
    if (endDate >= DateUtils.toDateString(new Date())) {
      throw new ValidationError('A period can be closed only after its last day');
    }

    const id = await withTransaction(this.pool, async (conn) => {
      const [unit] = await conn.execute<RowDataPacket[]>(`SELECT id FROM org_units WHERE id = ? FOR UPDATE`, [orgUnitId]);
      if (unit.length === 0) throw new NotFoundError('Org unit not found');
      // See the header. Every record, because a correction can move one into the period,
      // and every person, because one without records can get one.
      // The memberships are locked too: reading them unlocked would take the snapshot
      // before the wait, and hide a correction committed during it.
      await conn.execute(
        `SELECT ar.id FROM user_org_units uou
           JOIN users u ON u.id = uou.user_id
           LEFT JOIN attendance_records ar ON ar.user_id = u.id
          WHERE uou.org_unit_id = ? FOR UPDATE`,
        [orgUnitId]
      );

      const [overlapping] = await conn.execute<RowDataPacket[]>(
        `SELECT id FROM attendance_periods WHERE org_unit_id = ? AND start_date <= ? AND end_date >= ? LIMIT 1`,
        [orgUnitId, endDate, startDate]
      );
      if (overlapping.length > 0) throw new ConflictError('This unit already has a closed period in these days');

      const { pendingRecords, lines } = await this.calculate(conn, input);
      if (pendingRecords > 0) {
        throw new ConflictError(`Approve or reject the ${pendingRecords} pending attendance records of this period first`);
      }
      if (lines.length === 0) throw new ConflictError('This unit has no people');

      const [period] = await conn.execute<ResultSetHeader>(
        `INSERT INTO attendance_periods (org_unit_id, start_date, end_date, closed_by) VALUES (?, ?, ?, ?)`,
        [orgUnitId, startDate, endDate, actorId]
      );
      await conn.query(
        `INSERT INTO attendance_period_lines
           (period_id, user_id, total_hours, overtime_hours, night_hours, sunday_hours) VALUES ?`,
        [lines.map((l) => [period.insertId, l.userId, l.totalHours, l.overtimeHours, l.nightHours, l.sundayHours])]
      );
      await this.audit.write(
        {
          actorId,
          action: 'attendance.period_close',
          entityType: 'attendance_period',
          entityId: period.insertId,
          description: 'Attendance period closed',
          after: { ...input },
          throwOnFailure: true,
        },
        conn
      );
      return period.insertId;
    });
    return this.getPeriod(id);
  }

  /**
   * Refuses when the approved records left add up to less than the hours stored
   * for a person: a retention period deleted some, and closing again would lose them.
   */
  private async assertRecordsLeft(conn: PoolConnection, period: AttendancePeriod, lines: TimesheetLine[]): Promise<void> {
    const [records] = await conn.execute<RowDataPacket[]>(
      `SELECT ar.user_id, ar.clock_in, ar.clock_out
         FROM attendance_period_lines l
         JOIN attendance_records ar ON ar.user_id = l.user_id
        WHERE l.period_id = ? AND ar.status = 'approved' AND DATE(ar.clock_in) BETWEEN ? AND ?`,
      [period.id, period.startDate, period.endDate]
    );
    const left = new Map<number, number>();
    for (const { user_id: userId, clock_in: from, clock_out: to } of records) {
      left.set(userId, (left.get(userId) ?? 0) + (new Date(to).getTime() - new Date(from).getTime()) / HOUR_MS);
    }
    // The stored hours are rounded to a hundredth.
    if (lines.some(({ userId, totalHours }) => totalHours - (left.get(userId) ?? 0) > 0.01)) {
      throw new ConflictError(
        'This period cannot be reopened: some of its attendance records were deleted, so closing it again would lose hours'
      );
    }
  }

  /**
   * Reopens a period whose records are all still there. Its hours stay in the
   * audit entry, as they may have been exported.
   */
  async reopen(id: number, actorId: number): Promise<void> {
    const period = await this.getPeriod(id);
    const lines = await this.getLines(id);
    await withTransaction(this.pool, async (conn) => {
      // Locked first: a retention run reads the period, so it cannot delete records after the check.
      const [locked] = await conn.execute<RowDataPacket[]>('SELECT id FROM attendance_periods WHERE id = ? FOR UPDATE', [id]);
      if (locked.length === 0) throw new NotFoundError('Attendance period not found');
      await this.assertRecordsLeft(conn, period, lines);
      await conn.execute(`DELETE FROM attendance_periods WHERE id = ?`, [id]);
      await this.audit.write(
        {
          actorId,
          action: 'attendance.period_reopen',
          entityType: 'attendance_period',
          entityId: id,
          description: 'Attendance period reopened',
          before: { ...period, lines },
          throwOnFailure: true,
        },
        conn
      );
    });
  }
}
