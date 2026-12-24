/**
 * Takes a person whose account ends off the shifts still ahead, so that those
 * show as short of people instead of counting someone who will not come.
 *
 * Only open assignments change. A shift that has started keeps its own, and so
 * does an archived schedule, which nothing may change.
 *
 * @author Luca Ostinelli
 */

import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { inClause } from '../utils/sql';
import { lockOpenShifts } from './archivedSchedules';
import { nextState } from './AssignmentStateMachine';

const FUTURE_ASSIGNMENTS = `
  FROM shift_assignments sa
  JOIN shifts s ON s.id = sa.shift_id
  JOIN schedules sc ON sc.id = s.schedule_id
 WHERE sa.user_id = ? AND sa.status IN ('pending', 'confirmed')
   AND s.status <> 'cancelled' AND sc.status <> 'archived'
   AND TIMESTAMP(s.date, s.start_time) > NOW()`;

/** How many shifts `cancelFutureAssignments` would free. */
export const countFutureShifts = async (pool: Pool, userId: number): Promise<number> => {
  const [[row]] = await pool.execute<RowDataPacket[]>(`SELECT COUNT(*) AS total ${FUTURE_ASSIGNMENTS}`, [userId]);
  return Number(row.total);
};

/**
 * Cancels the assignments and returns their ids. Call it before any write to
 * the account: whoever assigns a person locks the shift first, then the person.
 * An assignment made at the same instant can survive, because the other order would risk deadlocks.
 */
export const cancelFutureAssignments = async (conn: PoolConnection, userId: number): Promise<number[]> => {
  const [shifts] = await conn.execute<RowDataPacket[]>(`SELECT s.id ${FUTURE_ASSIGNMENTS}`, [userId]);
  if (shifts.length === 0) return [];
  const shiftIds = shifts.map((shift) => shift.id as number);
  await lockOpenShifts(conn, shiftIds);
  // Read again under the lock: one may have been confirmed or declined meanwhile.
  const [assignments] = await conn.execute<RowDataPacket[]>(
    `SELECT id, status FROM shift_assignments
      WHERE user_id = ? AND shift_id IN (${inClause(shiftIds)}) AND status IN ('pending', 'confirmed') FOR UPDATE`,
    [userId]
  );
  for (const { id, status } of assignments) {
    await conn.execute('UPDATE shift_assignments SET status = ? WHERE id = ? AND status = ?', [
      nextState(status, 'cancel'),
      id,
      status,
    ]);
  }
  return assignments.map((assignment) => assignment.id as number);
};
