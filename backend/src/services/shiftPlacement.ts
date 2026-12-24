/**
 * Where a shift may be: on a day and in the department of a schedule that is
 * not archived. The week view and the generation look nowhere else, so a shift
 * outside its schedule would be staffed wrongly or never seen.
 *
 * @author Luca Ostinelli
 */

import { PoolConnection } from 'mysql2/promise';
import { ValidationError } from '../errors';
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
