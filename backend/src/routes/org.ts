/**
 * Org tree, memberships, and employee loans.
 *
 * - GET    /api/org/units                    list flat
 * - GET    /api/org/units/tree               nested tree (forest)
 * - GET    /api/org/units/:id                read one
 * - POST   /api/org/units                    create (admin)
 * - PUT    /api/org/units/:id                update (admin)
 * - DELETE /api/org/units/:id                delete (admin)
 * - GET    /api/org/history{/:userId}        as-of-a-past-date roles/membership/headship
 * - GET    /api/org/units/:id/members        list members
 * - POST   /api/org/units/:id/members        add member (admin/manager)
 * - PATCH  /api/org/units/:id/members/:userId/primary  set primary (admin/manager)
 * - DELETE /api/org/units/:id/members/:userId          remove (admin/manager)
 * - GET    /api/org/units/:id/holidays       public holidays, those of the units above included
 * - POST   /api/org/units/:id/holidays       add one (admin)
 * - DELETE /api/org/holidays/:id             remove one (admin)
 * - GET    /api/org/loans                    list loans
 * - POST   /api/org/loans                    create loan request (manager)
 * - POST   /api/org/loans/:id/approve        approve (approver)
 * - POST   /api/org/loans/:id/reject         reject (approver)
 * - POST   /api/org/loans/:id/cancel         cancel (requester) or end an approved one (receiving unit too)
 *
 * MEMBERSHIP AND LOAN WRITES ARE SCOPED (#813). Membership is what org-unit
 * scope is computed from, so an unscoped membership write was a way around
 * every other scope check: a manager scoped to unit X could pull any account
 * into X and then manage it. The unit must be the caller's, and so must the
 * person — except a person who belongs nowhere yet, whom a scoped manager must
 * be able to place in their own unit (the permission-subset rule of
 * UserAuthorityService still bounds whom). A loan is approved by the
 * receiving unit and requested by the lending one, so each side is held to
 * the scope of its own permission.
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission, requireModule, userHasPermission } from '../middleware/auth';
import { validateParams, validateBody, validateQuery } from '../middleware/validation';
import { idParam, idAndUserIdParam, optionalUserIdParam, createOrgUnitBody, updateOrgUnitBody, addOrgMemberBody, createLoanBody, publicHolidayBody, optionalNotesBody, employeeLoanListQuery, personHistoryQuery } from '../schemas';
import { OrgUnitService } from '../services/OrgUnitService';
import { AuthorityService } from '../services/AuthorityService';
import { PersonHistoryService } from '../services/PersonHistoryService';
import { EmployeeLoanService } from '../services/EmployeeLoanService';
import { LeaveService } from '../services/LeaveService';
import { AuditLogService } from '../services/AuditLogService';
import { UserAuthorityService } from '../services/access/UserAuthorityService';
import { scopeFilter } from '../services/access/AccessPolicy';
import { ForbiddenError } from '../errors';
import { User } from '../types';
import { accessScope } from '../middleware/accessScope';

const respondError = (res: Response, status: number, code: string, message: string): void => {
  res.status(status).json({ success: false, error: { code, message } });
};

export const createOrgRouter = (pool: Pool): Router => {
  const router = Router();
  const units = new OrgUnitService(pool);
  const authority = new AuthorityService(pool);
  const history = new PersonHistoryService(pool);
  const loans = new EmployeeLoanService(pool);
  const leave = new LeaveService(pool);
  const audit = new AuditLogService(pool);
  const scope = accessScope(pool);
  const memberAuthority = new UserAuthorityService(pool, 'employee.manage');

  router.use(authenticate);
  router.use('/loans', requireModule('loans'));
  router.use(['/authority', '/history'], requireModule('governance'));

  // ------------- Org units -------------

  router.get('/units', requirePermission('org_unit.read'), async (_req, res: Response) => {
    res.json({ success: true, data: await units.list() });
  });

  router.get('/units/tree', requirePermission('org_unit.read'), async (_req, res: Response) => {
    res.json({ success: true, data: await units.tree() });
  });

  router.get('/units/:id', requirePermission('org_unit.read'), validateParams(idParam), async (_req: Request, res: Response) => {
    const u = await units.getById(res.locals.params.id);
    if (!u) return respondError(res, 404, 'NOT_FOUND', 'Org unit not found');
    res.json({ success: true, data: u });
  });

  router.post('/units', requirePermission('org_unit.manage'), validateBody(createOrgUnitBody), async (req: Request, res: Response) => {
    const created = await units.create({
      name: res.locals.body.name,
      description: res.locals.body.description,
      parentId: res.locals.body.parentId ?? null,
      managerUserId: res.locals.body.managerUserId ?? null,
    });
    await audit.write({
      actorId: req.user!.id, action: 'org_unit.create',
      entityType: 'org_unit', entityId: created.id,
      after: { name: created.name, parentId: created.parentId },
    });
    res.status(201).json({ success: true, data: created });
  });

  router.put('/units/:id', requirePermission('org_unit.manage'), validateParams(idParam), validateBody(updateOrgUnitBody), async (req: Request, res: Response) => {
    // Audited inside the service, not here: it needs the pre-update row to
    // record a real `before`, not just the raw (possibly partial) request body.
    const updated = await units.update(res.locals.params.id, res.locals.body, req.user!.id);
    res.json({ success: true, data: updated });
  });

  router.delete('/units/:id', requirePermission('org_unit.manage'), validateParams(idParam), async (req: Request, res: Response) => {
    await units.remove(res.locals.params.id);
    await audit.write({
      actorId: req.user!.id, action: 'org_unit.delete',
      entityType: 'org_unit', entityId: res.locals.params.id,
    });
    res.json({ success: true });
  });

  // ------------- Public holidays -------------

  router.get('/units/:id/holidays', requirePermission('org_unit.read'), validateParams(idParam), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await leave.holidays(res.locals.params.id) });
  });

  router.post('/units/:id/holidays', requirePermission('org_unit.manage'), validateParams(idParam), validateBody(publicHolidayBody), async (req: Request, res: Response) => {
    const { date, name } = res.locals.body;
    const id = await leave.addHoliday(res.locals.params.id, date, name);
    await audit.write({
      actorId: req.user!.id, action: 'public_holiday.create',
      entityType: 'org_unit', entityId: res.locals.params.id,
      after: { id, date, name },
    });
    res.status(201).json({ success: true, data: { id } });
  });

  router.delete('/holidays/:id', requirePermission('org_unit.manage'), validateParams(idParam), async (req: Request, res: Response) => {
    await leave.removeHoliday(res.locals.params.id);
    await audit.write({
      actorId: req.user!.id, action: 'public_holiday.delete',
      entityType: 'public_holiday', entityId: res.locals.params.id,
    });
    res.json({ success: true, data: null });
  });

  // ------------- Memberships -------------

  // Members are people: listing a unit's is held to the caller's scope, while the
  // tree itself stays visible to everyone who holds org_unit.read.
  router.get('/units/:id/members', requirePermission('org_unit.read'), validateParams(idParam), scope.reach('org_unit.read', 'orgUnit', 'params.id'), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await units.listMembers(res.locals.params.id) });
  });

  // Display-ready member list (name/email/position) for the "browse offices" view.
  router.get('/units/:id/members/detailed', requirePermission('org_unit.read'), validateParams(idParam), scope.reach('org_unit.read', 'orgUnit', 'params.id'), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await units.listMembersDetailed(res.locals.params.id) });
  });

  /** One's own record needs no permission; anyone else's needs `org_unit.read` over a unit they belong to. */
  const assertMayReadPerson = async (user: User, targetId: number): Promise<void> => {
    if (targetId === user.id) return;
    if (!userHasPermission(user, 'org_unit.read')) throw new ForbiddenError('Forbidden');
    await scope.policy.assertReach(user, 'org_unit.read', 'user', targetId);
  };

  // Chain of superiors for a user, from their own unit's manager up to the top
  // of the tree. Defaults to the caller.
  // `{/:userId}` — path-to-regexp v8's syntax for an optional segment
  // (Express 5 dropped the old bare `:name?` suffix modifier).
  router.get('/manager-chain{/:userId}', validateParams(optionalUserIdParam), async (req: Request, res: Response) => {
    const targetId = res.locals.params.userId ?? req.user!.id;
    await assertMayReadPerson(req.user!, targetId);
    res.json({ success: true, data: await units.getManagerChain(targetId) });
  });

  /**
   * Who has authority over one person: superiors, role administrators, and who
   * would decide each kind of request they can file.
   *
   * WHY ANYONE MAY READ THEIR OWN, AND ONLY MANAGERS MAY READ ANOTHER'S. Knowing
   * who decides your own requests is not privileged information — it is the
   * information you need in order to use the system at all, and withholding it
   * is what made the answer discoverable only by filing a request and watching.
   * Another person's profile is a different thing: read together across a
   * department it maps the org chart's authority, so it needs `org_unit.read`,
   * the same gate the rest of the tree carries.
   */
  // `{/:userId}` — same optional-segment syntax as `/manager-chain` above.
  router.get('/authority{/:userId}', validateParams(optionalUserIdParam), async (req: Request, res: Response) => {
    const targetId = res.locals.params.userId ?? req.user!.id;
    await assertMayReadPerson(req.user!, targetId);
    const profile = await authority.getAuthorityProfile(targetId);
    if (!profile) return respondError(res, 404, 'NOT_FOUND', 'User not found');
    res.json({ success: true, data: profile });
  });

  /**
   * "As of a past date, what was true about this person" — roles held, org
   * units belonged to (with primary), and org units headed — projected from
   * the audit trail. See PersonHistoryService for why this is a projection
   * rather than a dedicated temporal schema.
   *
   * Same visibility rule as `/authority`: your own history is not privileged
   * information, someone else's is gated behind `org_unit.read`.
   */
  router.get('/history{/:userId}', validateParams(optionalUserIdParam), validateQuery(personHistoryQuery), async (req: Request, res: Response) => {
    const targetId = res.locals.params.userId ?? req.user!.id;
    await assertMayReadPerson(req.user!, targetId);
    // Whole-day granularity: "as of a date" reads as "through the end of
    // that day", not its first instant — the only reading someone picking a
    // day from a calendar picker actually means.
    const snapshot = await history.getSnapshot(targetId, `${res.locals.query.asOf} 23:59:59`);
    res.json({ success: true, data: snapshot });
  });

  router.post('/units/:id/members', requirePermission('employee.manage'), validateParams(idParam), validateBody(addOrgMemberBody), scope.reach('employee.manage', 'orgUnit', 'params.id'), async (req: Request, res: Response) => {
    await memberAuthority.assertCanManageUser(req.user!, res.locals.body.userId);
    const created = await units.addMember(
      res.locals.body.userId,
      res.locals.params.id,
      Boolean(res.locals.body.isPrimary)
    );
    res.status(201).json({ success: true, data: created });
  });

  router.patch(
    '/units/:id/members/:userId/primary',
    requirePermission('employee.manage'),
    validateParams(idAndUserIdParam),
    scope.reach('employee.manage', 'orgUnit', 'params.id'),
    scope.reach('employee.manage', 'user', 'params.userId'),
    async (_req: Request, res: Response) => {
      const { id, userId } = res.locals.params;
      await units.setPrimary(userId, id);
      res.json({ success: true });
  }
  );

  router.delete(
    '/units/:id/members/:userId',
    requirePermission('employee.manage'),
    validateParams(idAndUserIdParam),
    scope.reach('employee.manage', 'orgUnit', 'params.id'),
    scope.reach('employee.manage', 'user', 'params.userId'),
    async (_req: Request, res: Response) => {
      const { id, userId } = res.locals.params;
      await units.removeMember(userId, id);
      res.json({ success: true });
  }
  );

  // ------------- Loans -------------

  router.get('/loans', validateQuery(employeeLoanListQuery), async (req: Request, res: Response) => {
    const { userId, toOrgUnitId, fromOrgUnitId, status } = res.locals.query;
    // Approvers may list any loan; everyone else sees only their own, so the
    // org-unit and userId filters are dropped rather than obeyed for them.
    const isManager = userHasPermission(req.user, 'loan.approve');
    const filters = isManager
      ? { userId, toOrgUnitId, fromOrgUnitId, status: status as never, orgUnitIds: scopeFilter(req.user!, 'loan.approve') }
      : { userId: req.user!.id, status: status as never };
    res.json({ success: true, data: await loans.list(filters) });
  });

  router.post('/loans', requirePermission('loan.request'), validateBody(createLoanBody), scope.reach('loan.request', 'orgUnit', 'body.fromOrgUnitId'), scope.reach('loan.request', 'user', 'body.userId'), async (req: Request, res: Response) => {
    const created = await loans.create({
      userId: res.locals.body.userId,
      fromOrgUnitId: res.locals.body.fromOrgUnitId,
      toOrgUnitId: res.locals.body.toOrgUnitId,
      startDate: res.locals.body.startDate,
      endDate: res.locals.body.endDate,
      reason: res.locals.body.reason,
      requestedBy: req.user!.id,
    });
    res.status(201).json({ success: true, data: created });
  });

  router.post('/loans/:id/approve', requirePermission('loan.approve'), validateParams(idParam), validateBody(optionalNotesBody), scope.reach('loan.approve', 'loan', 'params.id'), async (req: Request, res: Response) => {
    const updated = await loans.approve(res.locals.params.id, req.user!.id, (res.locals.body.notes as string | null | undefined) ?? null);
    res.json({ success: true, data: updated });
  });

  router.post('/loans/:id/reject', requirePermission('loan.approve'), validateParams(idParam), validateBody(optionalNotesBody), scope.reach('loan.approve', 'loan', 'params.id'), async (req: Request, res: Response) => {
    const updated = await loans.reject(res.locals.params.id, req.user!.id, (res.locals.body.notes as string | null | undefined) ?? null);
    res.json({ success: true, data: updated });
  });

  router.post('/loans/:id/cancel', validateParams(idParam), scope.ownerOr('loan.approve', 'loan', 'params.id'), async (req: Request, res: Response) => {
    const updated = await loans.cancel(res.locals.params.id, req.user!.id);
    res.json({ success: true, data: updated });
  });

  return router;
};
