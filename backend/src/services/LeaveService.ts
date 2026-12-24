/**
 * Vacation leave: the public holidays of each org unit, how many days a person
 * has a year, and what a period uses of them. The balance informs a decision;
 * it never blocks one.
 *
 * @author Luca Ostinelli
 */

import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { LeaveYear } from '@staff-scheduler/shared';
import { NotFoundError } from '../errors';
import { DAY_MS, dateToMs } from '../optimization/shiftTime';
import { DateUtils } from '../utils';
import { inClause } from '../utils/sql';

export interface LeavePeriod {
  userId: number;
  startDate: string;
  endDate: string;
  /** It takes a part of its one day. */
  partOfDay: boolean;
}

interface PublicHoliday {
  id: number;
  orgUnitId: number;
  orgUnitName: string;
  date: string;
  name: string;
}

interface LeaveEntitlement {
  year: number;
  days: number;
}

const yearOf = (date: string): number => Number(date.slice(0, 4));

/**
 * The days of leave a period uses in one year. Every requested day counts but
 * the person's public holidays: nothing records which weekdays someone works.
 */
const daysUsed = (period: LeavePeriod, year: number, holidays: string[]): number => {
  const from = yearOf(period.startDate) < year ? `${year}-01-01` : period.startDate;
  const to = yearOf(period.endDate) > year ? `${year}-12-31` : period.endDate;
  if (to < from) return 0;
  const days = (dateToMs(to) - dateToMs(from)) / DAY_MS + 1 - holidays.filter((d) => d >= from && d <= to).length;
  return period.partOfDay ? days / 2 : days;
};

export class LeaveService {
  constructor(private pool: Pool) {}

  /** For each period, the years it touches: what the person has, has taken, and would use. */
  async usage(periods: LeavePeriod[]): Promise<LeaveYear[][]> {
    if (periods.length === 0) return [];
    const users = inClause([...new Set(periods.map((p) => p.userId))]);
    const first = `${Math.min(...periods.map((p) => yearOf(p.startDate)))}-01-01`;
    const last = `${Math.max(...periods.map((p) => yearOf(p.endDate)))}-12-31`;

    const [taken] = await this.pool.execute<RowDataPacket[]>(
      `SELECT user_id, start_date, end_date, start_time FROM time_off_requests
        WHERE user_id IN (${users}) AND type = 'vacation' AND status = 'approved'
          AND start_date <= ? AND end_date >= ?`,
      [last, first]
    );
    const [holidays] = await this.pool.execute<RowDataPacket[]>(
      `WITH RECURSIVE membership (user_id, unit_id) AS (
         SELECT user_id, org_unit_id FROM user_org_units WHERE is_primary = TRUE AND user_id IN (${users})
         UNION
         SELECT m.user_id, ou.parent_id FROM membership m JOIN org_units ou ON ou.id = m.unit_id
          WHERE ou.parent_id IS NOT NULL
       )
       SELECT DISTINCT m.user_id, h.date
         FROM membership m JOIN public_holidays h ON h.org_unit_id = m.unit_id
        WHERE h.date BETWEEN ? AND ?`,
      [first, last]
    );
    const [entitlements] = await this.pool.execute<RowDataPacket[]>(
      `SELECT user_id, year, days FROM leave_entitlements WHERE user_id IN (${users}) ORDER BY year DESC`
    );

    return periods.map((period) => {
      const own = (row: RowDataPacket): boolean => row.user_id === period.userId;
      const free = holidays.filter(own).map((h) => DateUtils.toDateString(h.date));
      const approved = taken.filter(own).map((r) => ({
        userId: period.userId,
        startDate: DateUtils.toDateString(r.start_date),
        endDate: DateUtils.toDateString(r.end_date),
        partOfDay: r.start_time !== null,
      }));
      const years: LeaveYear[] = [];
      for (let year = yearOf(period.startDate); year <= yearOf(period.endDate); year++) {
        const entitlement = entitlements.find((e) => own(e) && e.year <= year);
        years.push({
          year,
          entitlement: entitlement ? Number(entitlement.days) : null,
          taken: approved.reduce((sum, r) => sum + daysUsed(r, year, free), 0),
          requested: daysUsed(period, year, free),
        });
      }
      return years;
    });
  }

  async entitlements(userId: number): Promise<LeaveEntitlement[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT year, days FROM leave_entitlements WHERE user_id = ? ORDER BY year DESC',
      [userId]
    );
    return rows.map((r) => ({ year: r.year as number, days: Number(r.days) }));
  }

  async setEntitlement(userId: number, { year, days }: LeaveEntitlement): Promise<void> {
    await this.pool.execute(
      `INSERT INTO leave_entitlements (user_id, year, days) VALUES (?, ?, ?) AS new
       ON DUPLICATE KEY UPDATE days = new.days`,
      [userId, year, days]
    );
  }

  /** The holidays of a unit: its own and those of the units above it. */
  async holidays(orgUnitId: number): Promise<PublicHoliday[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `WITH RECURSIVE ancestry (id) AS (
         SELECT id FROM org_units WHERE id = ?
         UNION
         SELECT ou.parent_id FROM ancestry a JOIN org_units ou ON ou.id = a.id WHERE ou.parent_id IS NOT NULL
       )
       SELECT h.id, h.org_unit_id, ou.name AS org_unit_name, h.date, h.name
         FROM ancestry a
         JOIN public_holidays h ON h.org_unit_id = a.id
         JOIN org_units ou ON ou.id = h.org_unit_id
        ORDER BY h.date DESC`,
      [orgUnitId]
    );
    return rows.map((r) => ({
      id: r.id as number,
      orgUnitId: r.org_unit_id as number,
      orgUnitName: r.org_unit_name as string,
      date: DateUtils.toDateString(r.date),
      name: r.name as string,
    }));
  }

  async addHoliday(orgUnitId: number, date: string, name: string): Promise<number> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      'INSERT INTO public_holidays (org_unit_id, date, name) VALUES (?, ?, ?)',
      [orgUnitId, date, name]
    );
    return result.insertId;
  }

  async removeHoliday(id: number): Promise<void> {
    const [result] = await this.pool.execute<ResultSetHeader>('DELETE FROM public_holidays WHERE id = ?', [id]);
    if (result.affectedRows === 0) throw new NotFoundError('Public holiday not found');
  }
}
