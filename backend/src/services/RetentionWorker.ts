/**
 * Deletes records older than the period an administrator set for their type
 * (`privacy.*` settings). Every period is 0 by default, which keeps them.
 * Expired refresh tokens always go: nothing can use them, and every refresh of
 * a session adds one.
 *
 * Runs on every replica: deleting an already deleted row does nothing. The
 * audit trail has no period, because the database refuses to delete from it.
 *
 * @author Luca Ostinelli
 */

import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { logger } from '../config/logger';
import { inClause } from '../utils/sql';
import { withTransaction } from '../utils/transaction';
import { AuditLogService } from './AuditLogService';
import { createPollingWorker } from './PollingWorker';
import { RefreshTokenService } from './RefreshTokenService';
import { readNumbers } from './settingsRegistry';
import { CLOSED_DAY_SQL } from './TimesheetService';

const HOUR_MS = 3_600_000;
/** Rows of a table deleted in one run, so that a first run does not lock it for long. */
const BATCH = 5000;

/** Deletes the rows of `table` that match, `condition` taking the number of months. */
const deleteOld = async (pool: Pool, table: string, condition: string, months: number): Promise<number> => {
  const [result] = await pool.execute<ResultSetHeader>(`DELETE FROM ${table} WHERE ${condition} LIMIT ${BATCH}`, [months]);
  return result.affectedRows;
};

const OLDER = 'created_at < CURRENT_TIMESTAMP - INTERVAL ? MONTH';
const OUTBOXES = ['email_outbox', 'push_outbox', 'native_push_outbox', 'webhook_deliveries'];

const deleteNotifications = async (pool: Pool, months: number): Promise<number> => {
  let deleted = await deleteOld(pool, 'notifications', OLDER, months);
  for (const outbox of OUTBOXES) deleted += await deleteOld(pool, outbox, `status <> 'pending' AND ${OLDER}`, months);
  return deleted;
};

/** Only closed days, whose hours the period keeps: a short setting must not remove hours nobody closed. */
const deleteAttendance = (pool: Pool, months: number): Promise<number> =>
  deleteOld(
    pool,
    'attendance_records AS ar',
    `ar.status <> 'pending' AND ar.clock_in < CURRENT_TIMESTAMP - INTERVAL ? MONTH AND ${CLOSED_DAY_SQL}`,
    months
  );

/**
 * With the absence it created and its approvals, whose foreign keys refuse a
 * plain delete. The current year stays: the leave taken in it is counted from here.
 */
const deleteTimeOff = (pool: Pool, months: number): Promise<number> =>
  withTransaction(pool, async (conn) => {
    const [requests] = await conn.execute<RowDataPacket[]>(
      `SELECT id, unavailability_id FROM time_off_requests
        WHERE status <> 'pending' AND end_date < CURRENT_DATE - INTERVAL ? MONTH AND YEAR(end_date) < YEAR(CURRENT_DATE)
        LIMIT ${BATCH} FOR UPDATE SKIP LOCKED`,
      [months]
    );
    if (requests.length === 0) return 0;
    const ids = inClause(requests.map((r) => r.id));
    await conn.execute(
      `DELETE dr FROM decision_reassignments dr JOIN pending_approvals pa ON pa.id = dr.pending_approval_id
        WHERE pa.time_off_request_id IN (${ids})`
    );
    await conn.execute(`DELETE FROM pending_approvals WHERE time_off_request_id IN (${ids})`);
    await conn.execute(`DELETE FROM time_off_requests WHERE id IN (${ids})`);
    const absences = requests.flatMap((r) => r.unavailability_id ?? []);
    if (absences.length > 0) await conn.execute(`DELETE FROM user_unavailability WHERE id IN (${inClause(absences)})`);
    return requests.length;
  });

const RECORDS = [
  { setting: 'privacy.notifications_months', name: 'notifications', deleteOlder: deleteNotifications },
  { setting: 'privacy.attendance_months', name: 'attendance records', deleteOlder: deleteAttendance },
  { setting: 'privacy.time_off_months', name: 'time-off requests', deleteOlder: deleteTimeOff },
] as const;

/** Runs one check. Returns how many records with a period it deleted. Exported for tests. */
export async function deleteExpiredOnce(pool: Pool): Promise<number> {
  let total = 0;
  try {
    await new RefreshTokenService(pool).pruneExpired();
    const periods = await readNumbers(pool, 'privacy');
    for (const { setting, name, deleteOlder } of RECORDS) {
      const months = periods[setting];
      if (months === 0) continue;
      const deleted = await deleteOlder(pool, months);
      total += deleted;
      if (deleted > 0) {
        await new AuditLogService(pool).write({
          actorId: null,
          action: 'retention.delete',
          description: `Deleted ${deleted} ${name} older than ${months} months`,
        });
      }
    }
  } catch (err) {
    logger.error('Retention run failed', { error: err instanceof Error ? err.message : err });
  }
  return total;
}

const worker = createPollingWorker('Retention', deleteExpiredOnce);

/** Starts the hourly check. Call once at startup. */
export const startRetentionWorker = (pool: Pool): void => worker.start(pool, HOUR_MS);

/** Stop the worker on graceful shutdown. */
export const stopRetentionWorker = (): void => worker.stop();
