/**
 * Days a person declares they cannot work.
 *
 * They need nobody's approval, because they never take a person off a shift: a
 * day with a shift or an on-call period on it is refused, and goes through time off or a swap instead.
 * The unit's manager is told, and whoever approves time off for the person can
 * see the declaration and remove it.
 *
 * A row of `user_unavailability` that a time-off request points to belongs to
 * that request (see TimeOffService) and is neither listed nor removed here.
 *
 * @author Luca Ostinelli
 */

import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Unavailability } from '@staff-scheduler/shared';
import { ConflictError, NotFoundError } from '../errors';
import { DateUtils } from '../utils';
import { withTransaction } from '../utils/transaction';
import { AuditLogService } from './AuditLogService';
import { NotificationService } from './NotificationService';
import { memberCondition } from './access/AccessPolicy';

type DeclareInput = Pick<Unavailability, 'startDate' | 'endDate'> & { reason?: string };

/** True for a `user_unavailability` row aliased `un` that the person declared. */
const DECLARED = 'NOT EXISTS (SELECT 1 FROM time_off_requests r WHERE r.unavailability_id = un.id)';

export class UnavailabilityService {
  private audit: AuditLogService;
  private notifications: NotificationService;

  constructor(private pool: Pool) {
    this.audit = new AuditLogService(pool);
    this.notifications = new NotificationService(pool);
  }

  /** Declarations that are not over: the person's own, and those of the people in `orgUnitIds` (undefined = everyone). */
  async list(userId: number, orgUnitIds: number[] | undefined): Promise<Unavailability[]> {
    const scope = memberCondition('un.user_id', orgUnitIds) ?? { sql: '1 = 1', params: [] };
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT un.id, un.user_id, CONCAT(u.first_name, ' ', u.last_name) AS user_name, un.start_date, un.end_date, un.reason
         FROM user_unavailability un
         JOIN users u ON u.id = un.user_id
        WHERE (un.user_id = ? OR ${scope.sql}) AND un.end_date >= CURDATE() AND ${DECLARED}
        ORDER BY un.start_date, un.id`,
      [userId, ...scope.params]
    );
    return rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      userName: row.user_name,
      startDate: DateUtils.toDateString(row.start_date),
      endDate: DateUtils.toDateString(row.end_date),
      reason: row.reason,
    }));
  }

  async declare(userId: number, { startDate, endDate, reason }: DeclareInput): Promise<Unavailability> {
    const { id, userName } = await withTransaction(this.pool, async (conn) => {
      // The lock makes two declarations of the same person see each other.
      const [[person]] = await conn.execute<RowDataPacket[]>(
        `SELECT CONCAT(u.first_name, ' ', u.last_name) AS name, ou.manager_user_id
           FROM users u
           LEFT JOIN user_org_units uo ON uo.user_id = u.id AND uo.is_primary = 1
           LEFT JOIN org_units ou ON ou.id = uo.org_unit_id
          WHERE u.id = ?
            FOR UPDATE OF u`,
        [userId]
      );
      const [overlapping] = await conn.execute<RowDataPacket[]>(
        'SELECT 1 FROM user_unavailability WHERE user_id = ? AND start_date <= ? AND end_date >= ? LIMIT 1',
        [userId, endDate, startDate]
      );
      if (overlapping.length > 0) throw new ConflictError('You are already unavailable on some of these days');
      const [planned] = await conn.execute<RowDataPacket[]>(
        `SELECT 1 FROM shift_assignments sa
           JOIN shifts s ON s.id = sa.shift_id
          WHERE sa.user_id = ? AND sa.status IN ('pending', 'confirmed') AND s.date BETWEEN ? AND ?
         UNION ALL
         SELECT 1 FROM on_call_assignments a
           JOIN on_call_periods p ON p.id = a.period_id
          WHERE a.user_id = ? AND p.date BETWEEN ? AND ?
          LIMIT 1`,
        [userId, startDate, endDate, userId, startDate, endDate]
      );
      if (planned.length > 0) {
        throw new ConflictError('You already have a shift or are on call on some of these days: ask for time off instead');
      }

      const [result] = await conn.execute<ResultSetHeader>(
        'INSERT INTO user_unavailability (user_id, start_date, end_date, reason) VALUES (?, ?, ?, ?)',
        [userId, startDate, endDate, reason ?? null]
      );
      if (person.manager_user_id && person.manager_user_id !== userId) {
        await this.notifications.notifyWithin(conn, {
          userId: person.manager_user_id,
          type: 'unavailability.declared',
          title: 'Days a person cannot work',
          body: `${person.name} cannot work from ${startDate} to ${endDate}${reason ? `: ${reason}` : ''}.`,
          link: '/time-off',
        });
      }
      return { id: result.insertId, userName: person.name as string };
    });
    await this.audit.write({
      actorId: userId,
      action: 'unavailability.declare',
      entityType: 'user_unavailability',
      entityId: id,
      description: `Unavailability declared from ${startDate} to ${endDate}`,
      justification: reason ?? null,
      after: { startDate, endDate },
    });
    return { id, userId, userName, startDate, endDate, reason: reason ?? null };
  }

  /** Makes the days workable again; the person is told when it was not them. */
  async remove(id: number, actorId: number): Promise<void> {
    const [[declared]] = await this.pool.execute<RowDataPacket[]>(
      'SELECT user_id, start_date, end_date FROM user_unavailability WHERE id = ?',
      [id]
    );
    await withTransaction(this.pool, async (conn) => {
      const [result] = await conn.execute<ResultSetHeader>(
        `DELETE un FROM user_unavailability un WHERE un.id = ? AND ${DECLARED}`,
        [id]
      );
      if (result.affectedRows === 0) throw new NotFoundError('Unavailability not found');
      if (declared.user_id === actorId) return;
      await this.notifications.notifyWithin(conn, {
        userId: declared.user_id,
        type: 'unavailability.removed',
        title: 'Days you cannot work were removed',
        body: `You can be planned again from ${DateUtils.toDateString(declared.start_date)} to ${DateUtils.toDateString(declared.end_date)}.`,
        link: '/time-off',
      });
    });
    await this.audit.write({
      actorId,
      action: 'unavailability.remove',
      entityType: 'user_unavailability',
      entityId: id,
      description: 'Declared unavailability removed',
    });
  }
}
