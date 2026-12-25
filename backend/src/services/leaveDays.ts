/**
 * Days of leave, as the limit on average hours counts them (#1054).
 *
 * Only approved requests for whole days: declared unavailability is a wish not
 * to work, and an absence of some hours leaves the rest of the day to work.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { DAY_MS, dateToMs } from '../optimization/shiftTime';
import { inClause } from '../utils/sql';

/** The days each `user_id` has between the `start_date` and the `end_date` of their rows. */
export const daysByUser = (rows: RowDataPacket[]): Map<number, string[]> => {
  const byUser = new Map<number, string[]>();
  for (const row of rows) {
    const dates: string[] = [];
    for (let ms = dateToMs(row.start_date); ms <= dateToMs(row.end_date); ms += DAY_MS) {
      dates.push(new Date(ms).toISOString().slice(0, 10));
    }
    const userId = row.user_id as number;
    byUser.set(userId, [...(byUser.get(userId) ?? []), ...dates]);
  }
  return byUser;
};

/** The leave of `userIds` that touches the days from `reach` before `first` to `reach` after `last`. */
export const readLeaveDays = async (
  db: Pool | PoolConnection,
  userIds: number[],
  first: string,
  last: string,
  reach: number
): Promise<Map<number, string[]>> => {
  const [rows] = await db.execute<RowDataPacket[]>(
    `SELECT user_id, start_date, end_date
       FROM time_off_requests
      WHERE status = 'approved' AND start_time IS NULL AND user_id IN (${inClause(userIds)})
        AND end_date >= DATE_SUB(?, INTERVAL ${reach} DAY) AND start_date <= DATE_ADD(?, INTERVAL ${reach} DAY)`,
    [first, last]
  );
  return daysByUser(rows);
};
