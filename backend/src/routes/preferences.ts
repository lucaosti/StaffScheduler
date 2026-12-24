/**
 * User preferences routes (F07).
 *
 *   GET  /api/preferences/me          read own
 *   PUT  /api/preferences/me          upsert own
 *   GET  /api/preferences/me/limits   working-time limits that apply to the caller today
 *   GET  /api/preferences/me/shifts   weekdays and times of day the caller prefers or avoids
 *   PUT  /api/preferences/me/shifts   replace them
 *   GET  /api/preferences/:userId     read another, with the limits that apply today (manager)
 *   PUT  /api/preferences/:userId     upsert another (manager)
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission } from '../middleware/auth';
import { validateParams, validateBody } from '../middleware/validation';
import { userIdParam, upsertPreferencesBody, upsertOwnPreferencesBody, shiftPreferencesBody } from '../schemas';
import { PreferencesService } from '../services/PreferencesService';
import { WorkingTimeLimitsService } from '../services/WorkingTimeLimitsService';
import { DateUtils } from '../utils';
import { accessScope } from '../middleware/accessScope';

export const createPreferencesRouter = (pool: Pool): Router => {
  const router = Router();
  const service = new PreferencesService(pool);
  // Another person's preferences are theirs: held to the caller's scope (#813 review).
  const scope = accessScope(pool);

  router.use(authenticate);

  router.get('/me', async (req: Request, res: Response) => {
    const data = await service.getByUserId(req.user!.id);
    res.json({ success: true, data });
  });

  // Contract, preference, policy and settings resolved, as every schedule check does.
  router.get('/me/limits', async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const today = DateUtils.toLocalDateString(new Date());
    const { limits } = await new WorkingTimeLimitsService(pool).resolve([userId], today, today);
    res.json({ success: true, data: limits.get(userId) });
  });

  router.get('/me/shifts', async (req: Request, res: Response) => {
    const data = await service.getShiftPreferences(req.user!.id);
    res.json({ success: true, data });
  });

  router.put('/me/shifts', validateBody(shiftPreferencesBody), async (req: Request, res: Response) => {
    await service.replaceShiftPreferences(req.user!.id, res.locals.body);
    res.json({ success: true, data: res.locals.body });
  });

  // Self-service, so no permission gate — and therefore a NARROWER body than
  // the manager route below. The working-time limits are hard constraints the
  // optimizer enforces; accepting them here let any employee raise their own
  // legal maximums. See upsertOwnPreferencesBody.
  router.put('/me', validateBody(upsertOwnPreferencesBody), async (_req: Request, res: Response) => {
    const data = await service.upsert(_req.user!.id, res.locals.body);
    res.json({ success: true, data });
  });

  router.get('/:userId', requirePermission('preferences.manage'), validateParams(userIdParam), scope.reach('preferences.manage', 'user', 'params.userId'), async (_req: Request, res: Response) => {
    const userId = res.locals.params.userId;
    const data = await service.getWithLimits(userId);
    res.json({ success: true, data });
  });

  router.put('/:userId', requirePermission('preferences.manage'), validateParams(userIdParam), validateBody(upsertPreferencesBody), scope.reach('preferences.manage', 'user', 'params.userId'), async (_req: Request, res: Response) => {
    const userId = res.locals.params.userId;
    const data = await service.upsert(userId, res.locals.body);
    res.json({ success: true, data });
  });

  return router;
};
