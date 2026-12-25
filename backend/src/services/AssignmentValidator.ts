/**
 * Read-only checks that decide whether a person can take a shift.
 *
 * What a swap is offered on; whether it goes through is decided by
 * `placement.ts`, with the people locked. This class performs no writes and
 * opens no transactions, so it can be exercised against a fixture database
 * without setting anything up to tear down. It answers questions; it never acts
 * on the answers.
 *
 * WHY CONFLICT DETECTION WORKS IN ABSOLUTE TIME. A shift is stored as a DATE
 * plus two TIME columns, so the obvious query — same date, compare wall-clock
 * times — is wrong for any shift crossing midnight, and wrong in both
 * directions:
 *
 *   - a 22:00–06:00 and a 23:00–07:00 shift on the same date genuinely
 *     overlap, but `start_time < '07:00' AND end_time > '23:00'` is false
 *     because `'22:00' < '07:00'` compares as strings on a clock that has
 *     already wrapped;
 *   - a 22:00–06:00 shift on the 1st overlaps a 02:00–08:00 shift on the 2nd,
 *     and a query filtered to `s.date = '2026-03-02'` never even looks at the
 *     row dated the 1st.
 *
 * Both misses are silent double-bookings — the system would accept an
 * assignment placing one person on two shifts at once, which is the first hard
 * constraint the optimizer enforces. Reconstructing the absolute interval on
 * both sides and testing `existing.start < candidate.end AND existing.end >
 * candidate.start` is the standard half-open overlap test and handles every
 * case uniformly.
 *
 * WHY THE DATE FILTER SPANS THREE DAYS RATHER THAN BEING DROPPED. The overlap
 * test alone is correct but would scan every assignment the user has ever had.
 * A shift cannot run longer than 24 hours, so only the day before, the day
 * itself and the day after can possibly overlap — and `s.date BETWEEN ? AND ?`
 * keeps the index on the date usable, which a computed-column comparison would not.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { DateUtils } from '../utils';
import { LACKS_POLICY_SKILL_SQL, LACKS_REQUIRED_SKILL_SQL } from './requiredSkills';
import { ABSENT_SQL, ACTIVE_ASSIGNMENT, inClause, overlapsShift, shiftAbsEnd } from '../utils/sql';

/** True when an absence, or a skill it or a policy requires, keeps the person aliased `u` off the shift aliased `s`. */
const KEPT_OFF_SQL = `(${ABSENT_SQL}
          OR ${LACKS_REQUIRED_SKILL_SQL}
          OR ${LACKS_POLICY_SKILL_SQL})`;

/**
 * True when who holds the assignment `given` can take the shift `taken` in exchange for it.
 * Asked as "nothing keeps them off": MySQL finds no plan for an EXISTS over the three negations.
 */
const canExchange = (given: string, taken: string): string => `
  NOT EXISTS (
    SELECT 1 FROM users u JOIN shifts s ON s.id = ${taken}.id
     WHERE u.id = ${given}.user_id AND ${KEPT_OFF_SQL})
  AND NOT EXISTS (
    SELECT 1 FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id
     WHERE sa.user_id = ${given}.user_id AND sa.id <> ${given}.id AND ${ACTIVE_ASSIGNMENT}
       AND ${overlapsShift(`${taken}.date`, `TIMESTAMP(${taken}.date, ${taken}.start_time)`, shiftAbsEnd(taken))})`;

export class AssignmentValidator {
  constructor(private pool: Pool) {}

  /**
   * Returns the user's assignments that overlap the given shift window.
   *
   * `date` is the shift's START date, accepted as a string or as the `Date`
   * mysql2 hands back for a DATE column; an `endTime` at or before
   * `startTime` means the shift runs into the following day.
   *
   * A plain read: a caller that writes on its answer locks the person first
   * and passes that connection as `db` (#829).
   */
  async checkConflicts(
    userId: number,
    date: string,
    startTime: string,
    endTime: string,
    db: Pool | PoolConnection = this.pool
  ): Promise<any[]> {
    const [candidateStart, candidateEnd] = DateUtils.shiftBounds(date, startTime, endTime);
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT
        sa.id, s.date as shift_date, s.start_time, s.end_time,
        d.name as department_name
      FROM shift_assignments sa
      JOIN shifts s ON sa.shift_id = s.id
      JOIN departments d ON s.department_id = d.id
      WHERE sa.user_id = ?
      AND ${ACTIVE_ASSIGNMENT}
      AND ${overlapsShift('?', '?', '?')}`,
      [userId, date, date, candidateStart, candidateEnd]
    );

    return rows.map((row: any) => ({
      assignmentId: row.id,
      shiftDate: row.shift_date,
      startTime: row.start_time,
      endTime: row.end_time,
      departmentName: row.department_name
    }));
  }

  /** Which of the assignments `theirs` can be exchanged with `own`, both people keeping the rest of their work. */
  async exchangeable(own: number, theirs: number[]): Promise<Set<number>> {
    if (theirs.length === 0) return new Set();
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT theirs.id
         FROM shift_assignments theirs
         JOIN shifts their_shift ON their_shift.id = theirs.shift_id
         JOIN shift_assignments own ON own.id = ?
         JOIN shifts own_shift ON own_shift.id = own.shift_id
        WHERE theirs.id IN (${inClause(theirs)})
          AND ${canExchange('own', 'their_shift')}
          AND ${canExchange('theirs', 'own_shift')}`,
      [own]
    );
    return new Set(rows.map((row) => row.id as number));
  }

  /** Whether a person may take over a shift. */
  async canTake(userId: number, shiftId: number): Promise<boolean> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1
         FROM users u
         JOIN shifts s ON s.id = ?
        WHERE u.id = ?
          AND NOT ${KEPT_OFF_SQL}`,
      [shiftId, userId]
    );
    return rows.length > 0;
  }
}
