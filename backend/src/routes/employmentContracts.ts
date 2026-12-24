/**
 * Employment contract routes — `/api/employment-contracts`.
 *
 * WHY THESE EXIST RATHER THAN THE SERVICE BEING WIRED ONLY INTO THE OPTIMIZER.
 * The contract entity was introduced so working-time limits could be shared
 * and effective-dated. A service with CRUD methods and no HTTP surface is an
 * unwired capability — the same shape as the skill catalogue that sat in the
 * tree with no router, no spec entry and no UI, alive only because its own
 * tests referenced it. Either contracts are manageable, or they should not be
 * modelled yet.
 *
 * PERMISSIONS. Reading is gated on `employee.read`: a scheduling manager needs
 * to see why someone can or cannot take a shift. Writing is gated on
 * `preferences.manage` — the same permission that guards setting another
 * person's limits directly, deliberately, because moving someone onto a
 * different contract IS setting their limits, and splitting the two would let
 * the weaker permission accomplish what the stronger one guards.
 *
 * @author Luca Ostinelli
 */

import { Router, Request, Response } from 'express';
import { Pool } from 'mysql2/promise';
import { authenticate, requirePermission } from '../middleware/auth';
import { validateBody, validateParams } from '../middleware/validation';
import {
  idParam,
  idAndUserIdParam,
  userIdParam,
  createEmploymentContractBody,
  updateEmploymentContractBody,
  assignEmploymentContractBody,
  leaveEntitlementBody,
} from '../schemas';
import { AuditLogService } from '../services/AuditLogService';
import { EmploymentContractService } from '../services/EmploymentContractService';
import { LeaveService } from '../services/LeaveService';
import { ContractAssignmentService } from '../services/ContractAssignmentService';
import { accessScope } from '../middleware/accessScope';

export const createEmploymentContractsRouter = (pool: Pool) => {
  const router = Router();
  const service = new EmploymentContractService(pool);
  const leave = new LeaveService(pool);
  const audit = new AuditLogService(pool);
  const assignments = new ContractAssignmentService(pool);
  // Contracts themselves are an organization-wide catalog; which contract a
  // PERSON is on is that person's, and held to the caller's scope (#813 review).
  const scope = accessScope(pool);

  router.get('/', authenticate, requirePermission('employee.read'), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await service.list() });
  });

  // Registered before `/:id` so the literal segment is not matched as an id —
  // see shifts.ts, where the same ordering is load-bearing.
  router.get('/users/:userId', authenticate, requirePermission('employee.read'), validateParams(userIdParam), scope.reach('employee.read', 'user', 'params.userId'), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await assignments.listForUser(res.locals.params.userId) });
  });

  router.post('/users/:userId', authenticate, requirePermission('preferences.manage'), validateParams(userIdParam), validateBody(assignEmploymentContractBody), scope.reach('preferences.manage', 'user', 'params.userId'), async (req: Request, res: Response) => {
    const assigned = await assignments.assign(res.locals.params.userId, res.locals.body, req.user!.id);
    res.status(201).json({ success: true, data: assigned, message: 'Contract assigned' });
  });

  // The other yearly term of employment: the days of vacation.
  router.get('/users/:userId/leave', authenticate, requirePermission('employee.read'), validateParams(userIdParam), scope.reach('employee.read', 'user', 'params.userId'), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await leave.entitlements(res.locals.params.userId) });
  });

  router.put('/users/:userId/leave', authenticate, requirePermission('preferences.manage'), validateParams(userIdParam), validateBody(leaveEntitlementBody), scope.reach('preferences.manage', 'user', 'params.userId'), async (req: Request, res: Response) => {
    const { userId } = res.locals.params;
    await leave.setEntitlement(userId, res.locals.body);
    await audit.write({
      actorId: req.user!.id, action: 'leave_entitlement.set',
      entityType: 'user', entityId: userId,
      after: res.locals.body,
    });
    res.json({ success: true, data: await leave.entitlements(userId) });
  });

  router.put('/users/:userId/:id', authenticate, requirePermission('preferences.manage'), validateParams(idAndUserIdParam), validateBody(assignEmploymentContractBody), scope.reach('preferences.manage', 'user', 'params.userId'), async (req: Request, res: Response) => {
    const { userId, id } = res.locals.params;
    const corrected = await assignments.correct(userId, id, res.locals.body, req.user!.id);
    res.json({ success: true, data: corrected, message: 'Contract assignment updated' });
  });

  router.delete('/users/:userId/:id', authenticate, requirePermission('preferences.manage'), validateParams(idAndUserIdParam), scope.reach('preferences.manage', 'user', 'params.userId'), async (req: Request, res: Response) => {
    const { userId, id } = res.locals.params;
    await assignments.remove(userId, id, req.user!.id);
    res.json({ success: true, data: null, message: 'Contract assignment removed' });
  });

  router.get('/:id', authenticate, requirePermission('employee.read'), validateParams(idParam), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await service.getById(res.locals.params.id) });
  });

  router.post('/', authenticate, requirePermission('preferences.manage'), validateBody(createEmploymentContractBody), async (_req: Request, res: Response) => {
    const created = await service.create(res.locals.body);
    res.status(201).json({ success: true, data: created, message: 'Employment contract created' });
  });

  router.put('/:id', authenticate, requirePermission('preferences.manage'), validateParams(idParam), validateBody(updateEmploymentContractBody), async (_req: Request, res: Response) => {
    const updated = await service.update(res.locals.params.id, res.locals.body);
    res.json({ success: true, data: updated, message: 'Employment contract updated' });
  });

  return router;
};
