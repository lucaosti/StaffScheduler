/**
 * What outlives an assignment: its swap requests, with their approvals, and
 * its attendance. An assignment without them is only a plan and can be deleted.
 *
 * @author Luca Ostinelli
 */

import { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ConflictError } from '../errors';

/** True for a `shift_assignments` row aliased `sa` that a record refers to. */
export const HAS_RECORDS_SQL = `(
  EXISTS (SELECT 1 FROM shift_swap_requests r
           WHERE r.requester_assignment_id = sa.id OR r.target_assignment_id = sa.id)
  OR EXISTS (SELECT 1 FROM attendance_records ar WHERE ar.shift_assignment_id = sa.id)
)`;

/** Refuses to delete an assignment, or a shift or schedule holding one, that a record refers to. */
export const assertNoRecords = async (
  conn: PoolConnection,
  column: 'sa.id' | 's.id' | 's.schedule_id',
  id: number
): Promise<void> => {
  const [rows] = await conn.execute<RowDataPacket[]>(
    `SELECT 1 FROM shift_assignments sa
       JOIN shifts s ON s.id = sa.shift_id
      WHERE ${column} = ? AND ${HAS_RECORDS_SQL}
      LIMIT 1`,
    [id]
  );
  if (rows.length > 0) {
    throw new ConflictError('Swap requests or attendance refer to this work, so it cannot be deleted. Cancel the assignments instead.');
  }
};
