/**
 * Warns people before one of their skills expires (#1057), once per expiry date:
 * a renewal moves `valid_until`, and the new date gets its own notice.
 *
 * Every replica runs it: the rows are claimed with SKIP LOCKED and marked in the
 * transaction that writes the notice, so no one is warned twice.
 *
 * @author Luca Ostinelli
 */

import type { Pool, RowDataPacket } from 'mysql2/promise';
import { logger } from '../config/logger';
import { DateUtils } from '../utils';
import { withTransaction } from '../utils/transaction';
import { NotificationService } from './NotificationService';
import { createPollingWorker } from './PollingWorker';

/** Long enough to book and pass a renewal. */
const NOTICE_DAYS = 30;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const BATCH_SIZE = 500;

/** Runs one check. Returns how many people it warned. Exported for tests. */
export async function warnOfExpiringSkillsOnce(pool: Pool): Promise<number> {
  const notifications = new NotificationService(pool);
  try {
    return await withTransaction(pool, async (conn) => {
      const [rows] = await conn.execute<RowDataPacket[]>(
        `SELECT us.id, us.user_id, us.valid_until, sk.name
           FROM user_skills us
           JOIN users u ON u.id = us.user_id
           JOIN skills sk ON sk.id = us.skill_id
          WHERE u.is_active = 1
            AND us.valid_until BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ${NOTICE_DAYS} DAY)
            AND NOT (us.expiry_notified_for <=> us.valid_until)
          ORDER BY us.valid_until
          LIMIT ${BATCH_SIZE}
          FOR UPDATE OF us SKIP LOCKED`
      );
      for (const row of rows) {
        const lastDay = DateUtils.toDateString(row.valid_until);
        await notifications.notifyWithin(conn, {
          userId: row.user_id,
          type: 'skill.expiring',
          title: `Your skill "${row.name}" expires on ${lastDay}`,
          body: `After ${lastDay} you cannot be put on shifts that require it. Renew it and ask your manager to record the new date.`,
        });
        await conn.execute('UPDATE user_skills SET expiry_notified_for = valid_until WHERE id = ?', [row.id]);
      }
      return rows.length;
    });
  } catch (err) {
    logger.error('Skill expiry check failed', { error: err instanceof Error ? err.message : err });
    return 0;
  }
}

const worker = createPollingWorker('Skill expiry', warnOfExpiringSkillsOnce);

/** Starts the worker. Call once at startup. */
export function startSkillExpiryWorker(pool: Pool): void {
  worker.start(pool, CHECK_INTERVAL_MS);
}

/** Stop the worker on graceful shutdown. */
export function stopSkillExpiryWorker(): void {
  worker.stop();
}
