/**
 * Where a shift may be: on a day and in the department of a schedule that is
 * not archived. The week view and the generation look nowhere else, so a shift
 * outside its schedule would be staffed wrongly or never seen.
 *
 * @author Luca Ostinelli
 */

import { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { NotFoundError, ValidationError } from '../errors';
import { DateUtils } from '../utils';
import { lockOpenSchedule } from './archivedSchedules';

/** Checks the given fields only: an edit may leave the day alone, and never changes the department. */
export const assertFitsSchedule = async (
  conn: PoolConnection,
  scheduleId: number,
  { departmentId, date }: { departmentId?: number; date?: string }
): Promise<void> => {
  // Locked, so the schedule is not archived or moved before the shift is written.
  const schedule = await lockOpenSchedule(conn, scheduleId);
  if (departmentId !== undefined && departmentId !== schedule.department_id) {
    throw new ValidationError("The shift must belong to the schedule's department");
  }
  if (
    date !== undefined &&
    (date < DateUtils.toDateString(schedule.start_date) || date > DateUtils.toDateString(schedule.end_date))
  ) {
    throw new ValidationError("The date must be within the schedule's period");
  }
};

export const assertActiveDepartment = async (conn: PoolConnection, departmentId: number): Promise<void> => {
  const [rows] = await conn.execute<RowDataPacket[]>(
    'SELECT id FROM departments WHERE id = ? AND is_active = 1 LIMIT 1',
    [departmentId]
  );
  if (rows.length === 0) throw new NotFoundError('Department not found');
};
