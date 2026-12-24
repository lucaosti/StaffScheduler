/**
 * Module Routes
 *
 * GET  /api/modules           — list all modules (admin)
 * GET  /api/modules/enabled   — codes of the modules that are on
 * PUT  /api/modules/:code     — enable / disable a module (admin)
 *
 * @author Luca Ostinelli
 */

import { Router, Request, Response } from 'express';
import { Pool } from 'mysql2/promise';
import { authenticate, requirePermission, getModuleService } from '../middleware/auth';
import { validateBody, validateParams } from '../middleware/validation';
import { moduleEnabledBody, codeParam } from '../schemas';

export const createModulesRouter = (_pool: Pool): Router => {
  const router = Router();
  const moduleService = getModuleService();

  router.get('/', authenticate, requirePermission('settings.manage'), async (_req: Request, res: Response) => {
    const modules = await moduleService.list();
    res.json({ success: true, data: modules });
  });

  router.get('/enabled', authenticate, async (_req: Request, res: Response) => {
    res.json({ success: true, data: await moduleService.listEnabled() });
  });

  router.put('/:code', authenticate, requirePermission('settings.manage'), validateParams(codeParam), validateBody(moduleEnabledBody), async (req: Request, res: Response) => {
    const { code } = res.locals.params;
    const { isEnabled, justification } = res.locals.body;
    const updated = await moduleService.setEnabled(code, isEnabled, req.user!.id, justification ?? null);
    res.json({ success: true, data: updated, message: `Module '${code}' ${isEnabled ? 'enabled' : 'disabled'}` });
  });

  return router;
};
