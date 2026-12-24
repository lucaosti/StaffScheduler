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

/** Locks shifts, in id order. STRAIGHT_JOIN keeps that order, so two writers cannot wait for each other. */
export const lockOpenShifts = async (conn: PoolConnection, shiftIds: number[]): Promise<void> => {
  const [schedules] = await conn.execute<RowDataPacket[]>(
    `SELECT sc.status
       FROM shifts s
       STRAIGHT_JOIN schedules sc ON sc.id = s.schedule_id
      WHERE s.id IN (${inClause(shiftIds)})
      ORDER BY s.id
        FOR UPDATE OF s FOR SHARE OF sc`
  );
  schedules.forEach(assertOpen);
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
