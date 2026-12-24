/**
 * Open shifts: work of a published schedule that is still short of people, which
 * someone of the same department may take for themselves.
 *
 * The list and the taking use `findUnplaceable`, the check of an assignment made
 * by a planner.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import type { OpenShifts } from '@staff-scheduler/shared';
import { NotFoundError } from '../errors';
import { ShiftAssignment } from '../types';
import { DateUtils } from '../utils';
import { liveShift, SHORT_OF_PEOPLE_SQL } from '../utils/sql';
import { AssignmentService } from './AssignmentService';
import { findUnplaceable } from './placement';
import { HORIZON_DAYS, MAX_CHECKED } from './SwapCandidateService';

/** The coming published shifts of the departments a person (one parameter) belongs to. */
const DEPARTMENT_SHIFTS = `FROM shifts s
         JOIN schedules sc ON sc.id = s.schedule_id AND sc.status = 'published'
         JOIN departments d ON d.id = s.department_id
         JOIN user_departments ud ON ud.department_id = d.id AND ud.user_id = ?
        WHERE ${liveShift()}
          AND TIMESTAMP(s.date, s.start_time) > NOW()`;

export class OpenShiftService {
  private assignments: AssignmentService;

  constructor(private pool: Pool) {
    this.assignments = new AssignmentService(pool);
  }

  /** The open shifts this person can work. */
  async listFor(userId: number): Promise<OpenShifts> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT s.id, s.date, s.start_time, s.end_time, d.name AS department_name
         ${DEPARTMENT_SHIFTS}
          AND s.date <= DATE_ADD(CURDATE(), INTERVAL ${HORIZON_DAYS} DAY)
          AND ${SHORT_OF_PEOPLE_SQL}
        ORDER BY s.date, s.start_time, s.id
        LIMIT ${MAX_CHECKED + 1}`,
      [userId]
    );

    const checked = rows.slice(0, MAX_CHECKED);
    const refusals = await findUnplaceable(this.pool, checked.map(({ id }) => ({ userId, shiftId: id })), { choices: true });
    const refused = new Set(refusals.map(({ shiftId }) => shiftId));
    const shifts = checked
      .filter(({ id }) => !refused.has(id))
      .map((row) => ({
        id: row.id,
        date: DateUtils.toDateString(row.date),
        startTime: row.start_time,
        endTime: row.end_time,
        departmentName: row.department_name,
      }));
    return { shifts, truncated: rows.length > MAX_CHECKED };
  }

  /** Puts the person on the shift, confirmed: taking it is their consent. */
  async take(shiftId: number, userId: number): Promise<ShiftAssignment> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(`SELECT 1 ${DEPARTMENT_SHIFTS} AND s.id = ?`, [userId, shiftId]);
    if (rows.length === 0) throw new NotFoundError('Open shift not found');
    return this.assignments.createAssignment({ shiftId, userId, actorId: userId }, true);
  }
}
