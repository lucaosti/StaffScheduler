/**
 * Tells people when a published shift of theirs is assigned, changed or
 * cancelled. This is the one place that decides who hears about it: whoever is
 * on a published schedule before or after the change, except the person who made
 * it. Drafts are silent, because publishing is what announces them.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { DateUtils } from '../utils';
import { inClause } from '../utils/sql';
import { NotificationService } from './NotificationService';

interface AssignedShift {
  userId: number;
  when: string;
}

/** The live assignments of `shiftIds` on published schedules, by shift and person. */
const publishedAssignments = async (
  conn: PoolConnection,
  shiftIds: number[]
): Promise<Map<string, AssignedShift>> => {
  const [rows] = await conn.execute<RowDataPacket[]>(
    `SELECT s.id, sa.user_id, s.date, s.start_time, s.end_time
       FROM shift_assignments sa
       JOIN shifts s ON s.id = sa.shift_id
       JOIN schedules sc ON sc.id = s.schedule_id
      WHERE s.id IN (${inClause(shiftIds)})
        AND sc.status = 'published'
        AND s.status <> 'cancelled'
        AND sa.status IN ('pending', 'confirmed')
      ORDER BY s.date, s.start_time`
  );
  return new Map(
    rows.map((r) => [
      `${r.id}:${r.user_id}`,
      {
        userId: r.user_id as number,
        when: `${DateUtils.toDateString(r.date)} ${String(r.start_time).slice(0, 5)}–${String(r.end_time).slice(0, 5)}`,
      },
    ])
  );
};

/**
 * Runs `change` and tells each person what it did to their shifts, in one
 * message. It works on the caller's transaction, so a change can never commit
 * without its notices, nor a notice outlive a rollback.
 *
 * @param shiftIds the shifts `change` may touch.
 */
export const withShiftNotices = async <T>(
  pool: Pool,
  conn: PoolConnection,
  shiftIds: number[],
  actorId: number | null | undefined,
  change: () => Promise<T>
): Promise<T> => {
  if (shiftIds.length === 0) return change();

  // The lock comes first so that `before` includes an assignment committed while waiting.
  await conn.execute(`SELECT id FROM shifts WHERE id IN (${inClause(shiftIds)}) ORDER BY id FOR UPDATE`);
  const before = await publishedAssignments(conn, shiftIds);
  const result = await change();
  const after = await publishedAssignments(conn, shiftIds);

  const lines = new Map<number, string[]>();
  const tell = (userId: number, line: string): void => {
    if (userId !== actorId) lines.set(userId, [...(lines.get(userId) ?? []), line]);
  };
  for (const [key, { userId, when }] of before) {
    const now = after.get(key);
    if (!now) tell(userId, `No longer assigned to you: ${when}`);
    else if (now.when !== when) tell(userId, `Moved: ${when} is now ${now.when}`);
  }
  for (const [key, { userId, when }] of after) {
    if (!before.has(key)) tell(userId, `Assigned to you: ${when}`);
  }

  const notifications = new NotificationService(pool);
  for (const [userId, changes] of lines) {
    await notifications.notifyWithin(conn, {
      userId,
      type: 'shift.changed',
      title: 'Your shifts have changed',
      body: `${changes.join('. ')}.`,
      link: '/my-shifts',
    });
  }
  return result;
};
