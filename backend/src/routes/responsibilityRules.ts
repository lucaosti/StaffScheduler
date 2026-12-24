/**
 * Responsibility rules routes.
 *
 * Manages the multidimensional responsibility matrix that maps
 * (subject group × permission code) → responsible org unit.
 *
 * GET    /api/responsibility-rules           list (responsibility.read)
 * POST   /api/responsibility-rules           create (responsibility.manage)
 * GET    /api/responsibility-rules/options   what a rule can name (responsibility.read)
 * GET    /api/responsibility-rules/resolve   resolve responsible users (responsibility.read)
 * GET    /api/responsibility-rules/:id       get one (responsibility.read)
 * PUT    /api/responsibility-rules/:id       update (responsibility.manage)
 * DELETE /api/responsibility-rules/:id       delete (responsibility.manage)
 *
 * @author Luca Ostinelli
 */

import { Router, Request, Response } from 'express';
import { Pool } from 'mysql2/promise';
import { authenticate, requirePermission, requireModuleForUser } from '../middleware/auth';
import { validateBody, validateParams, validateQuery } from '../middleware/validation';
import {
  idParam,
  responsibilityRuleCreateBody as createRuleBody,
  responsibilityRuleUpdateBody as updateRuleBody,
  responsibilityRuleBulkBody as bulkBody,
  responsibilityRuleListQuery,
  responsibilityRuleResolveQuery,
} from '../schemas';
import { ResponsibilityRuleService } from '../services/ResponsibilityRuleService';
import { User } from '../types';

export const createResponsibilityRulesRouter = (pool: Pool): Router => {
  const router = Router();
  const svc = new ResponsibilityRuleService(pool);

  router.use(authenticate, requireModuleForUser('governance'));

  // List rules
  router.get('/', requirePermission('responsibility.read'), validateQuery(responsibilityRuleListQuery), async (_req: Request, res: Response) => {
    const rules = await svc.list(res.locals.query);
    res.json({ success: true, data: rules });
  });

  // The permission codes, departments and roles a rule can name
  router.get('/options', requirePermission('responsibility.read'), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await svc.getOptions() });
  });

  // Resolve responsible users for a given subject + permission
  router.get('/resolve', requirePermission('responsibility.read'), validateQuery(responsibilityRuleResolveQuery), async (_req: Request, res: Response) => {
    const { permissionCode, orgUnitId, departmentIds, roleIds } = res.locals.query;
    const userIds = await svc.resolveResponsibleUsers({
      permissionCode,
      orgUnitId: orgUnitId ?? null,
      departmentIds: departmentIds ?? [],
      roleIds: roleIds ?? [],
    });

    res.json({ success: true, data: { userIds } });
  });

  // GET /matrix — pivot view: rules grouped by (subject, permission)
  router.get('/matrix', requirePermission('responsibility.read'), async (_req: Request, res: Response) => {
    const matrix = await svc.getMatrix();
    res.json({ success: true, data: { matrix } });
  });

  // GET /my-responsibilities — rules for which the current user is a responsible party
  router.get('/my-responsibilities', authenticate, async (req: Request, res: Response) => {
    const actor = req.user as User;
    const rules = await svc.getMyResponsibilities(actor.id);
    res.json({ success: true, data: rules });
  });

  // POST /bulk — create N rules in one transaction
  router.post('/bulk', requirePermission('responsibility.manage'), validateBody(bulkBody), async (req: Request, res: Response) => {
    const actor = req.user as User;
    const body = res.locals.body;
    const rules = await svc.bulkCreate(
      {
        subjectType: body.subjectType,
        subjectIds: body.subjectIds ?? [],
        permissionCodes: body.permissionCodes,
        responsibleOrgUnitId: body.responsibleOrgUnitId,
        delegatedToRoleId: body.delegatedToRoleId ?? null,
        description: body.description ?? null,
      },
      actor.id
    );
    res.status(201).json({ success: true, data: rules, message: `${rules.length} responsibility rules created` });
  });

  // Get by ID
  router.get('/:id', requirePermission('responsibility.read'), validateParams(idParam), async (_req: Request, res: Response) => {
    const rule = await svc.getById(res.locals.params.id);
    if (!rule) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Responsibility rule not found' } });
    }
    res.json({ success: true, data: rule });
  });

  // Create
  router.post('/', requirePermission('responsibility.manage'), validateBody(createRuleBody), async (req: Request, res: Response) => {
    const actor = req.user as User;
    const rule = await svc.create(res.locals.body, actor.id);
    res.status(201).json({ success: true, data: rule, message: 'Responsibility rule created' });
  });

  // GET /:id/conflicts — detect overlapping rules for the same subject+permission
  router.get('/:id/conflicts', requirePermission('responsibility.read'), validateParams(idParam), async (_req: Request, res: Response) => {
    const conflicts = await svc.getConflicts(res.locals.params.id);
    res.json({ success: true, data: { conflicts, hasConflicts: conflicts.length > 0 } });
  });

  // Update
  router.put('/:id', requirePermission('responsibility.manage'), validateParams(idParam), validateBody(updateRuleBody), async (req: Request, res: Response) => {
    const actor = req.user as User;
    const rule = await svc.update(res.locals.params.id, res.locals.body, actor.id);
    res.json({ success: true, data: rule, message: 'Responsibility rule updated' });
  });

  // Delete
  router.delete('/:id', requirePermission('responsibility.manage'), validateParams(idParam), async (req: Request, res: Response) => {
    const actor = req.user as User;
    await svc.delete(res.locals.params.id, actor.id);
    res.json({ success: true, message: 'Responsibility rule deleted' });
  });

  return router;
};
