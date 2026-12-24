/**
 * Assigning again someone whose assignment on the shift was cancelled.
 *
 * Cancelling keeps the row, and the table allows one row per shift and person,
 * so the new assignment has to take over the cancelled one. The three writers
 * (by hand, generation, re-plan) call this when their insert was ignored.
 *
 * @author Luca Ostinelli
 */

import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';

/**
 * Turns the cancelled rows among `people` into new assignments and
 * leaves every other row alone. `insertId` is the last row reopened.
 */
export const reopenCancelled = async (
  connection: PoolConnection,
  people: Array<{ shiftId: number; userId: number }>,
  assignedBy: number | null,
  notes: string | null = null,
  status: 'pending' | 'confirmed' = 'pending'
): Promise<ResultSetHeader> => {
  const [result] = await connection.execute<ResultSetHeader>(
    `UPDATE shift_assignments sa
        SET sa.id = LAST_INSERT_ID(sa.id),
            sa.status = ?,
            sa.assigned_at = CURRENT_TIMESTAMP,
            sa.assigned_by = ?,
            sa.confirmed_at = ${status === 'confirmed' ? 'CURRENT_TIMESTAMP' : 'NULL'},
            sa.notes = ?,
            sa.is_pinned = (SELECT sc.status = 'published'
                              FROM shifts s JOIN schedules sc ON sc.id = s.schedule_id
                             WHERE s.id = sa.shift_id)
      WHERE sa.status = 'cancelled'
        AND (sa.shift_id, sa.user_id) IN (${people.map(() => '(?, ?)').join(', ')})`,
    [status, assignedBy, notes, ...people.flatMap((p) => [p.shiftId, p.userId])]
  );
  return result;
};
