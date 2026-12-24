/**
 * An archived schedule is a record of who worked, so nothing may change it.
 *
 * Every write to a shift or an assignment takes one of these locks before it
 * writes. The schedule row is locked too because archiving locks it: a change
 * either commits before the schedule is archived or is refused.
 *
 * @author Luca Ostinelli
 */

import { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ConflictError, NotFoundError } from '../errors';
import { inClause } from '../utils/sql';

const assertOpen = (schedule: RowDataPacket): void => {
  if (schedule.status === 'archived') throw new ConflictError('An archived schedule cannot be changed');
};

/**
 * Locks shifts, then their schedules, each by id, so that two writers cannot
 * wait for each other. Two statements: joined, one schedule would be locked
 * before the next shift. `UPDATE` keeps the schedules for the caller alone: a
 * shared lock cannot safely be raised later.
 */
export const lockOpenShifts = async (
  conn: PoolConnection,
  shiftIds: number[],
  schedules: 'SHARE' | 'UPDATE' = 'SHARE'
): Promise<void> => {
  const [shifts] = await conn.execute<RowDataPacket[]>(
    `SELECT schedule_id FROM shifts WHERE id IN (${inClause(shiftIds)}) ORDER BY id FOR UPDATE`
  );
  if (shifts.length === 0) return;
  const scheduleIds = [...new Set(shifts.map((shift) => shift.schedule_id as number))];
  const [rows] = await conn.execute<RowDataPacket[]>(
    `SELECT status FROM schedules WHERE id IN (${inClause(scheduleIds)}) ORDER BY id FOR ${schedules}`
  );
  rows.forEach(assertOpen);
};

/** For a write that adds to the schedule. Returns the row it locked. */
export const lockOpenSchedule = async (conn: PoolConnection, scheduleId: number): Promise<RowDataPacket> => {
  const [[schedule]] = await conn.execute<RowDataPacket[]>(
    'SELECT department_id, status, start_date, end_date FROM schedules WHERE id = ? FOR SHARE',
    [scheduleId]
  );
  if (!schedule) throw new NotFoundError('Schedule not found');
  assertOpen(schedule);
  return schedule;
};
