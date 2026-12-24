/**
 * Tells people when a published shift of theirs is assigned, changed or
 * cancelled. This is the one place that decides who hears about it: whoever is
 * on a published schedule before or after the change, except the person who made
 * it. Drafts are silent, because publishing is what announces them.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ShiftAssignment } from '../types';
import { DateUtils } from '../utils';
import { inClause } from '../utils/sql';
import { lockOpenShifts } from './archivedSchedules';
import { NotificationService } from './NotificationService';

const describeTime = (date: string | Date, start: string, end: string): string =>
  `${DateUtils.toDateString(date)} ${start.slice(0, 5)}–${end.slice(0, 5)}`;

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
        AND sa.status IN ('pending', 'confirmed')
      ORDER BY s.date, s.start_time`
  );
  return new Map(
    rows.map((r) => [
      `${r.id}:${r.user_id}`,
      {
        userId: r.user_id as number,
        when: describeTime(r.date, r.start_time, r.end_time),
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
  await lockOpenShifts(conn, shiftIds);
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

/**
 * Tells who plans a published shift what somebody did with it, unless they did
 * it themselves: the department's manager or, without one, the schedule's author.
 */
const noticePlanner = async (
  pool: Pool,
  conn: PoolConnection,
  { shiftId, userName, shiftDate, startTime, endTime }: ShiftAssignment,
  actorId: number | null | undefined,
  notice: { type: string; title: string }
): Promise<void> => {
  const [[published]] = await conn.execute<RowDataPacket[]>(
    `SELECT COALESCE(d.manager_id, sc.created_by) AS planner_id
       FROM shifts s
       JOIN schedules sc ON sc.id = s.schedule_id
       JOIN departments d ON d.id = s.department_id
      WHERE s.id = ? AND sc.status = 'published'`,
    [shiftId]
  );
  if (!published?.planner_id || published.planner_id === actorId) return;
  await new NotificationService(pool).notifyWithin(conn, {
    userId: published.planner_id,
    ...notice,
    body: `${userName}, ${describeTime(shiftDate!, startTime!, endTime!)}.`,
    link: `/shifts?staff=${shiftId}`,
  });
};

export const noticeDeclined = (
  pool: Pool,
  conn: PoolConnection,
  assignment: ShiftAssignment,
  actorId: number | null | undefined
): Promise<void> =>
  noticePlanner(pool, conn, assignment, actorId, { type: 'assignment.declined', title: 'A shift was declined' });

export const noticeTaken = (
  pool: Pool,
  conn: PoolConnection,
  assignment: ShiftAssignment,
  actorId: number
): Promise<void> =>
  noticePlanner(pool, conn, assignment, actorId, { type: 'assignment.taken', title: 'An open shift was taken' });
