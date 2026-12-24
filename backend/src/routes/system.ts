/**
 * System info route.
 *
 * Public endpoint (no authentication) returning runtime metadata that the
 * frontend uses to decide chrome-level UI choices, e.g. the demo banner.
 *
 * `mode` comes from `system_settings(category='runtime', key='mode')` and
 * defaults to `production` when the row is missing. `passwordResetAvailable`
 * tells the login page whether a reset email can be sent at all.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import { Router } from 'express';
import { logger } from '../config/logger';
import { isEmailConfigured } from '../services/MailerService';

type RuntimeMode = 'production' | 'demo' | 'development';

export const createSystemRouter = (pool: Pool): Router => {
  const router = Router();

  router.get('/info', async (_req, res) => {
    let mode: RuntimeMode = 'production';
    try {
      const [rows] = await pool.execute<RowDataPacket[]>(
        `SELECT value FROM system_settings WHERE category = 'runtime' AND \`key\` = 'mode' LIMIT 1`
      );
      mode = (rows[0]?.value as RuntimeMode) || 'production';
    } catch (error) {
      // Never let this endpoint take the app down — fall back to production mode.
      logger.error('Failed to read system info', error);
    }

    res.json({
      success: true,
      data: { mode, passwordResetAvailable: isEmailConfigured() },
    });
  });

  return router;
};
