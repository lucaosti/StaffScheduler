/**
 * Attendance routes — clock-in/clock-out punches.
 *
 * - POST   /api/attendance/clock-in            clock in (authenticated, self)
 * - POST   /api/attendance/:id/clock-out       clock out own open record
 * - GET    /api/attendance                     list (own for employees, all for approvers)
 * - POST   /api/attendance                     add a record for a person, requires attendance.approve
 * - GET    /api/attendance/:id                 read one (own or approver)
 * - POST   /api/attendance/:id/approve         requires attendance.approve
 * - POST   /api/attendance/:id/reject          requires attendance.approve
 * - POST   /api/attendance/:id/correct         requires attendance.approve
 * - GET    /api/attendance/cost-estimate       planned vs. actual cost (budgets module)
 * - GET    /api/attendance/timesheet           hours per person of a unit, requires attendance.read
 * - GET    /api/attendance/periods             closed periods, requires attendance.read
 * - POST   /api/attendance/periods             close a period, requires attendance.approve
 * - DELETE /api/attendance/periods/:id         reopen a period, requires attendance.approve
 * - GET    /api/attendance/periods/:id/export  its hours as a file, requires attendance.read
 *
 * Attendance is core; the kiosk punch and the cost estimate belong to the optional
 * modules `kiosk` and `budgets` and answer 404 while those are off.
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission, requireModule, requireModuleForUser, userHasPermission } from '../middleware/auth';
import { authenticateKiosk } from '../middleware/kioskAuth';
import { validateBody, validateParams, validateQuery } from '../middleware/validation';
import { clockInBody, correctAttendanceBody, createAttendanceBody, optionalNotesBody, idParam, costEstimateQuery, attendanceListQuery, timesheetQuery, closeAttendancePeriodBody, exportQuery, kioskPunchBody } from '../schemas';
import { AttendanceService } from '../services/AttendanceService';
import { TimesheetService } from '../services/TimesheetService';
import { KioskService } from '../services/KioskService';
import { z } from 'zod';
import { AuditLogService } from '../services/AuditLogService';
import { ExportService } from '../services/ExportService';
import { attendanceColumns, timesheetColumns } from '../services/exportColumns';
import { accessScope } from '../middleware/accessScope';
import { scopeFilter } from '../services/access/AccessPolicy';

/** Either code lets a caller read other people's attendance, within its scope. */
const APPROVER_CODES = ['attendance.read', 'attendance.approve'];

const respondError = (res: Response, status: number, code: string, message: string): void => {
  res.status(status).json({ success: false, error: { code, message } });
};


export const createAttendanceRouter = (pool: Pool): Router => {
  const router = Router();
  const service = new AttendanceService(pool);
  const timesheets = new TimesheetService(pool);
  const kioskService = new KioskService(pool);
  const exporter = new ExportService(new AuditLogService(pool));
  const scope = accessScope(pool);

  /**
   * Kiosk punch — a shared tablet, not a user session (see
   * `services/KioskService.ts` and `middleware/kioskAuth.ts` for why this is
   * a device credential rather than a JWT). Mounted BEFORE `authenticate`
   * below so it never runs through user auth at all; `requireModule` (the
   * org-agnostic form) is the closest module gate available with no
   * `req.user` to read an organization from.
   */
  router.post(
    '/kiosk/punch',
    requireModule('kiosk'),
    authenticateKiosk,
    validateBody(kioskPunchBody),
    async (req: Request, res: Response) => {
      const employee = await kioskService.resolveEmployee(res.locals.body.employeeId, req.kiosk!.departmentId);
      if (!employee) {
        return respondError(res, 404, 'NOT_FOUND', 'No matching employee in this device\'s department');
      }
      const { action, record } = await service.punch(employee.id, req.kiosk!.id);
      res.json({ success: true, data: { action, employeeName: employee.name, record } });
    }
  );

  /**
   * The listing filters, with the caller pinned to their own records unless they
   * approve or read attendance.
   *
   * Shared with `/export`: this is the rule that decides whether someone can
   * download other people's clock-in times, and it must exist once.
   */
  const listFilters = (req: Request, query: z.infer<typeof attendanceListQuery>) => {
    const { userId, status, startDate: rangeStart, endDate: rangeEnd } = query;
    const isApprover = userHasPermission(req.user, 'attendance.read') || userHasPermission(req.user, 'attendance.approve');
    return {
      // An approver sees the people inside their scope, not the organization.
      ...(isApprover ? { orgUnitIds: scopeFilter(req.user!, APPROVER_CODES) } : {}),
      userId: isApprover ? userId : req.user!.id,
      status: status as never,
      rangeStart,
      rangeEnd,
    };
  };

  router.use(authenticate);

  router.post('/clock-in', validateBody(clockInBody), async (req: Request, res: Response) => {
    const { notes, latitude, longitude } = res.locals.body;
    const location = latitude !== undefined && longitude !== undefined ? { lat: latitude, lng: longitude } : null;
    const created = await service.clockIn(req.user!.id, notes ?? null, location);
    res.status(201).json({ success: true, data: created });
  });

  router.post('/:id/clock-out', validateParams(idParam), validateBody(optionalNotesBody), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.clockOut(req.user!.id, id, (res.locals.body.notes as string | null | undefined) ?? null);
    res.json({ success: true, data: updated });
  });

  router.get('/cost-estimate', requireModuleForUser('budgets'), requirePermission('attendance.read'), validateQuery(costEstimateQuery), scope.reach('attendance.read', 'department', 'query.departmentId'), async (req: Request, res: Response) => {
    const { startDate, endDate, departmentId } = res.locals.query;
    const estimate = await service.getCostEstimate({
      startDate,
      endDate,
      departmentId,
      orgUnitIds: scopeFilter(req.user!, 'attendance.read'),
    });
    res.json({ success: true, data: estimate });
  });

  router.get('/', validateQuery(attendanceListQuery), async (req: Request, res: Response) => {
    const filters = listFilters(req, res.locals.query);
    const list = await service.list(filters);
    res.json({ success: true, data: list });
  });

  router.post('/', requirePermission('attendance.approve'), validateBody(createAttendanceBody), scope.reach('attendance.approve', 'user', 'body.userId'), async (req: Request, res: Response) => {
    const { userId, ...times } = res.locals.body;
    res.status(201).json({ success: true, data: await service.add(userId, req.user!.id, times) });
  });

  // Before `/:id`, so "export" is not read as a record id.
  router.get('/export', validateQuery(attendanceListQuery), async (req: Request, res: Response) => {
    const filters = listFilters(req, res.locals.query);
    const rows = await service.list(filters);
    await exporter.send(res, {
      actorId: req.user?.id ?? null,
      dataset: 'attendance',
      rows,
      columns: attendanceColumns,
      filters,
      format: res.locals.query.format,
    });
  });

  router.get('/timesheet', requirePermission('attendance.read'), validateQuery(timesheetQuery), scope.reach('attendance.read', 'orgUnit', 'query.orgUnitId'), async (_req: Request, res: Response) => {
    res.json({ success: true, data: await timesheets.getTimesheet(res.locals.query) });
  });

  router.get('/periods', requirePermission('attendance.read'), async (req: Request, res: Response) => {
    res.json({ success: true, data: await timesheets.listPeriods(scopeFilter(req.user!, 'attendance.read')) });
  });

  router.post('/periods', requirePermission('attendance.approve'), validateBody(closeAttendancePeriodBody), scope.reach('attendance.approve', 'orgUnit', 'body.orgUnitId'), async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await timesheets.close(res.locals.body, req.user!.id) });
  });

  router.delete('/periods/:id', requirePermission('attendance.approve'), validateParams(idParam), scope.reach('attendance.approve', 'attendancePeriod', 'params.id'), async (req: Request, res: Response) => {
    await timesheets.reopen(res.locals.params.id, req.user!.id);
    res.json({ success: true, message: 'Attendance period reopened' });
  });

  router.get('/periods/:id/export', requirePermission('attendance.read'), validateParams(idParam), validateQuery(exportQuery), scope.reach('attendance.read', 'attendancePeriod', 'params.id'), async (req: Request, res: Response) => {
    const { id, orgUnitName, startDate, endDate } = await timesheets.getPeriod(res.locals.params.id);
    await exporter.send(res, {
      actorId: req.user!.id,
      dataset: 'timesheet',
      rows: (await timesheets.getLines(id)).map((line) => ({ ...line, startDate, endDate })),
      columns: timesheetColumns,
      filters: { periodId: id, orgUnitName, startDate, endDate },
      format: res.locals.query.format,
    });
  });

  router.get('/:id', validateParams(idParam), scope.ownerOr(APPROVER_CODES, 'attendance', 'params.id'), async (_req: Request, res: Response) => {
    const item = await service.getById(res.locals.params.id);
    if (!item) return respondError(res, 404, 'NOT_FOUND', 'Attendance record not found');
    res.json({ success: true, data: item });
  });

  router.post('/:id/approve', requirePermission('attendance.approve'), validateParams(idParam), validateBody(optionalNotesBody), scope.reach('attendance.approve', 'attendance', 'params.id'), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.approve(id, req.user!.id, (res.locals.body.notes as string | null | undefined) ?? null);
    res.json({ success: true, data: updated });
  });

  router.post('/:id/reject', requirePermission('attendance.approve'), validateParams(idParam), validateBody(optionalNotesBody), scope.reach('attendance.approve', 'attendance', 'params.id'), async (req: Request, res: Response) => {
    const { id } = res.locals.params;
    const updated = await service.reject(id, req.user!.id, (res.locals.body.notes as string | null | undefined) ?? null);
    res.json({ success: true, data: updated });
  });

  router.post('/:id/correct', requirePermission('attendance.approve'), validateParams(idParam), validateBody(correctAttendanceBody), scope.reach('attendance.approve', 'attendance', 'params.id'), async (req: Request, res: Response) => {
    const updated = await service.correct(res.locals.params.id, req.user!.id, res.locals.body);
    res.json({ success: true, data: updated });
  });

  return router;
};
