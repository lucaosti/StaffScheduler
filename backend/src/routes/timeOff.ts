/**
 * Time-off routes (F02).
 *
 * - POST   /api/time-off                       create a request (authenticated), or record
 *                                              an absence for `userId` (manager only)
 * - GET    /api/time-off                       list (own for employees, all for managers)
 * - GET    /api/time-off/leave                 what a period uses of a person's yearly leave
 * - GET    /api/time-off/:id                   read one (own or manager)
 * - POST   /api/time-off/:id/approve           manager only
 * - POST   /api/time-off/:id/reject            manager only
 * - POST   /api/time-off/:id/cancel            requester only: pending, or approved and not started
 * - GET    /api/time-off/unavailability       days people declared they cannot work (own, or in scope)
 * - POST   /api/time-off/unavailability       declare some
 * - DELETE /api/time-off/unavailability/:id   take a declaration back (own or manager)
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission, userHasPermission } from '../middleware/auth';
import { validateBody, validateParams, validateQuery } from '../middleware/validation';
import { createTimeOffBody, createUnavailabilityBody, leaveUsageQuery, optionalNotesBody, idParam, timeOffListQuery } from '../schemas';
import { LeaveService } from '../services/LeaveService';
import { TimeOffService } from '../services/TimeOffService';
import { UnavailabilityService } from '../services/UnavailabilityService';
import { z } from 'zod';
import { AuditLogService } from '../services/AuditLogService';
import { ExportService } from '../services/ExportService';
import { timeOffColumns } from '../services/exportColumns';
import { accessScope } from '../middleware/accessScope';
import { scopeFilter } from '../services/access/AccessPolicy';

const respondError = (res: Response, status: number, code: string, message: string): void => {
  res.status(status).json({ success: false, error: { code, message } });
};

export const createTimeOffRouter = (pool: Pool): Router => {
  const router = Router();
  const service = new TimeOffService(pool);
  const leave = new LeaveService(pool);
  const unavailability = new UnavailabilityService(pool);
  const exporter = new ExportService(new AuditLogService(pool));
  const scope = accessScope(pool);

  /**
   * The listing filters. A non-approver is pinned to their own requests, so a
   * `userId` from one is ignored rather than obeyed.
   *
   * Shared with `/export` because this is the rule that decides whether someone
   * can download other people's stated reasons for absence.
   */
  const listFilters = (req: Request, query: z.infer<typeof timeOffListQuery>) => {
    const { userId, status, startDate: rangeStart, endDate: rangeEnd } = query;
    const isManager = userHasPermission(req.user, 'timeoff.approve');
    return isManager
      ? { userId, status: status as never, rangeStart, rangeEnd, orgUnitIds: scopeFilter(req.user!, 'timeoff.approve') }
      : { userId: req.user!.id, status: status as never, rangeStart, rangeEnd };
  };

  router.use(authenticate);

  router.post('/', validateBody(createTimeOffBody), scope.ownerOr('timeoff.approve', 'user', 'body.userId'), async (req: Request, res: Response) => {
    const callerId = req.user!.id;
    const input = res.locals.body as z.infer<typeof createTimeOffBody>;
    const userId = input.userId ?? callerId;
    // One's own absence always goes through the workflow, whoever asks.
    const created = userId === callerId
      ? await service.create({ ...input, userId })
      : await service.record({ ...input, userId }, callerId);
    res.status(201).json({ success: true, data: created });
  });

  router.get('/', validateQuery(timeOffListQuery), async (req: Request, res: Response) => {
    const list = await service.list({ ...listFilters(req, res.locals.query), callerId: req.user!.id });
    res.json({ success: true, data: list });
  });

  // This and `/export` before `/:id`, so neither is read as a request id.
  router.get('/leave', validateQuery(leaveUsageQuery), scope.ownerOr('timeoff.approve', 'user', 'query.userId'), async (req: Request, res: Response) => {
    const { userId = req.user!.id, startDate, endDate, partOfDay = false } = res.locals.query as z.infer<typeof leaveUsageQuery>;
    const [years] = await leave.usage([{ userId, startDate, endDate, partOfDay }]);
    res.json({ success: true, data: years });
  });

  router.get('/export', validateQuery(timeOffListQuery), async (req: Request, res: Response) => {
    const filters = listFilters(req, res.locals.query);
    const rows = await service.list(filters);
    await exporter.send(res, {
      actorId: req.user?.id ?? null,
      dataset: 'time-off',
      rows,
      columns: timeOffColumns,
      filters,
      format: res.locals.query.format,
    });
  });

  // Before `/:id`, so "unavailability" is not read as a request id.
  router.get('/unavailability', async (req: Request, res: Response) => {
    res.json({ success: true, data: await unavailability.list(req.user!.id, scopeFilter(req.user!, 'timeoff.approve')) });
  });

  router.post('/unavailability', validateBody(createUnavailabilityBody), async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await unavailability.declare(req.user!.id, res.locals.body) });
  });

  router.delete('/unavailability/:id', validateParams(idParam), scope.ownerOr('timeoff.approve', 'unavailability', 'params.id'), async (req: Request, res: Response) => {
    await unavailability.remove(res.locals.params.id, req.user!.id);
    res.json({ success: true, data: null });
  });

  router.get('/:id', validateParams(idParam), scope.ownerOr('timeoff.approve', 'timeOff', 'params.id'), async (_req: Request, res: Response) => {
    const item = await service.getById(res.locals.params.id);
    if (!item) return respondError(res, 404, 'NOT_FOUND', 'Time-off request not found');
    res.json({ success: true, data: item });
  });

  router.post('/:id/approve', requirePermission('timeoff.approve'), validateParams(idParam), validateBody(optionalNotesBody), scope.reach('timeoff.approve', 'timeOff', 'params.id'), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.approve(id, req.user!.id, (res.locals.body.notes as string | null | undefined) ?? null);
    res.json({ success: true, data: updated });
  });

  router.post('/:id/reject', requirePermission('timeoff.approve'), validateParams(idParam), validateBody(optionalNotesBody), scope.reach('timeoff.approve', 'timeOff', 'params.id'), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.reject(id, req.user!.id, (res.locals.body.notes as string | null | undefined) ?? null);
    res.json({ success: true, data: updated });
  });

  router.post('/:id/cancel', validateParams(idParam), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.cancel(id, req.user!.id);
    res.json({ success: true, data: updated });
  });

  return router;
};
