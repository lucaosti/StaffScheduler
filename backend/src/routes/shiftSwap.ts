/**
 * Shift swap routes (F01), plus the open shift board.
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { Router, Request, Response } from 'express';
import { User } from '../types';
import { authenticate, requirePermission, userHasPermission } from '../middleware/auth';
import { validateBody, validateParams, validateQuery } from '../middleware/validation';
import {
  createShiftSwapBody,
  createShiftSwapOfferBody,
  claimShiftSwapOfferBody,
  optionalNotesBody,
  respondToShiftSwapBody,
  idParam,
  shiftSwapListQuery,
  shiftSwapOpenListQuery,
} from '../schemas';
import { ShiftSwapService } from '../services/ShiftSwapService';
import { ShiftSwapOfferService } from '../services/ShiftSwapOfferService';
import { RbacService } from '../services/RbacService';
import { scopeFilter, scopeFor } from '../services/access/AccessPolicy';
import { accessScope } from '../middleware/accessScope';

const respondError = (res: Response, status: number, code: string, message: string): void => {
  res.status(status).json({ success: false, error: { code, message } });
};

export const createShiftSwapRouter = (pool: Pool): Router => {
  const router = Router();
  const service = new ShiftSwapService(pool);
  const offers = new ShiftSwapOfferService(pool, service);
  const rbac = new RbacService(pool);
  const scope = accessScope(pool);

  router.use(authenticate);

  router.post('/', validateBody(createShiftSwapBody), async (req: Request, res: Response) => {
    const created = await service.create({
      requesterUserId: req.user!.id,
      requesterAssignmentId: res.locals.body.requesterAssignmentId,
      targetAssignmentId: res.locals.body.targetAssignmentId,
      notes: res.locals.body.notes,
    });
    res.status(201).json({ success: true, data: created });
  });

  // ------------- Open shift board — declared before /:id so "open" is
  // never captured as a numeric :id. -------------

  router.post('/open', validateBody(createShiftSwapOfferBody), async (req: Request, res: Response) => {
    const created = await offers.createOpenOffer(
      req.user!.id,
      res.locals.body.assignmentId,
      (res.locals.body.notes as string | null | undefined) ?? null
    );
    res.status(201).json({ success: true, data: created });
  });

  // The units whose offers a person may see and claim: their own, narrowed by
  // a scoped role where one applies.
  const boardUnits = async (user: User): Promise<number[]> => {
    const scoped = scopeFor(user, 'schedule.read');
    const own = await rbac.getUserOrgUnitSubtreeIds(user.id);
    return scoped === null ? own : own.filter((unit) => scoped.includes(unit));
  };

  router.get('/open', validateQuery(shiftSwapOpenListQuery), async (req: Request, res: Response) => {
    const mine = res.locals.query.mine === '1';
    const listing = await offers.listOpenOffers(req.user!.id, await boardUnits(req.user!), mine);
    res.json({ success: true, data: listing });
  });

  router.post('/open/:id/claim', validateParams(idParam), validateBody(claimShiftSwapOfferBody), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const created = await offers.claimOpenOffer(
      id,
      req.user!.id,
      res.locals.body.assignmentId,
      await boardUnits(req.user!),
      (res.locals.body.notes as string | null | undefined) ?? null
    );
    res.status(201).json({ success: true, data: created });
  });

  router.post('/open/:id/cancel', validateParams(idParam), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await offers.cancelOpenOffer(id, req.user!.id);
    res.json({ success: true, data: updated });
  });

  router.get('/', validateQuery(shiftSwapListQuery), async (req: Request, res: Response) => {
    const { userId, status, startDate, endDate } = res.locals.query;
    // A userId filter from a non-approver is ignored rather than obeyed.
    const isManager = userHasPermission(req.user, 'shiftswap.approve');
    const list = await service.list({
      userId: isManager ? userId : req.user!.id,
      status: status as never,
      startDate,
      endDate,
      visibleTo: { userId: req.user!.id, orgUnitIds: scopeFilter(req.user!, 'shiftswap.approve') },
    });
    res.json({ success: true, data: list });
  });

  router.get('/:id', validateParams(idParam), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const item = await service.getById(id);
    if (!item) return respondError(res, 404, 'NOT_FOUND', 'Shift swap request not found');
    const involves =
      item.requesterUserId === req.user!.id || item.targetUserId === req.user!.id;
    const isManager = userHasPermission(req.user, 'shiftswap.approve');
    if (!involves && !isManager) return respondError(res, 403, 'FORBIDDEN', 'Forbidden');
    if (!involves) await scope.policy.assertReach(req.user!, 'shiftswap.approve', 'shiftSwap', id);
    res.json({ success: true, data: item });
  });

  // The target's own decision — gated on being the target, not on any
  // permission code: whether to accept a swap of your own shift is not a
  // manager privilege, it's ownership of the thing being swapped.
  router.post('/:id/respond', validateParams(idParam), validateBody(respondToShiftSwapBody), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.respondAsTarget(
      id,
      req.user!.id,
      res.locals.body.accepted as boolean,
      (res.locals.body.notes as string | null | undefined) ?? null
    );
    res.json({ success: true, data: updated });
  });

  // Approving or declining rewrites (or settles) BOTH assignments, so the
  // approver must hold shiftswap.approve over both units (#813 review).
  router.post('/:id/approve', requirePermission('shiftswap.approve'), validateParams(idParam), validateBody(optionalNotesBody), scope.reach('shiftswap.approve', 'shiftSwap', 'params.id'), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.approve(id, req.user!.id, (res.locals.body.notes as string | null | undefined) ?? null, req.user!.organizationName ?? null);
    res.json({ success: true, data: updated });
  });

  router.post('/:id/decline', requirePermission('shiftswap.approve'), validateParams(idParam), validateBody(optionalNotesBody), scope.reach('shiftswap.approve', 'shiftSwap', 'params.id'), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.decline(id, req.user!.id, (res.locals.body.notes as string | null | undefined) ?? null, req.user!.organizationName ?? null);
    res.json({ success: true, data: updated });
  });

  router.post('/:id/cancel', validateParams(idParam), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.cancel(id, req.user!.id);
    res.json({ success: true, data: updated });
  });

  return router;
};
