/**
 * Reports routes (F08). Manager only.
 *
 * Every report is bounded by the caller's org-unit scope for `report.read`
 * (#813): aggregates are computed over the caller's units only, and a named
 * department or schedule outside them is answered 404 like any other
 * out-of-scope row (see services/access/AccessPolicy.ts). Filtering the
 * aggregate, rather than refusing a scoped caller who names no department,
 * keeps the report pages working unchanged for them.
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission, requireModuleForUser } from '../middleware/auth';
import { validateParams, validateQuery } from '../middleware/validation';
import { scheduleIdParam, reportRangeQuery, fairnessExportQuery } from '../schemas';
import { ReportsService } from '../services/ReportsService';
import { AttendanceService } from '../services/AttendanceService';
import { AuditLogService } from '../services/AuditLogService';
import { ExportService } from '../services/ExportService';
import { costByDepartmentColumns, hoursWorkedColumns } from '../services/exportColumns';
import { accessScope } from '../middleware/accessScope';
import { scopeFilter } from '../services/access/AccessPolicy';

export const createReportsRouter = (pool: Pool, readPool: Pool = pool): Router => {
  const router = Router();
  const service = new ReportsService(readPool);
  // Read-only in this router (detectAnomalies never writes), so the read
  // replica is the right pool even though the class also has write methods.
  const attendance = new AttendanceService(readPool);
  const exporter = new ExportService(new AuditLogService(pool));
  const scope = accessScope(pool);
  const units = (req: Request) => scopeFilter(req.user!, 'report.read');
  const inScopeDepartment = scope.reach('report.read', 'department', 'query.departmentId');
  const inScopeSchedule = scope.reach('report.read', 'schedule', 'params.scheduleId');

  router.use(authenticate, requireModuleForUser('reporting'), requirePermission('report.read'));

  router.get('/hours-worked', validateQuery(reportRangeQuery), inScopeDepartment, async (req: Request, res: Response) => {
    const { startDate, endDate, departmentId } = res.locals.query;
    const data = await service.hoursWorkedByUser(startDate, endDate, departmentId, units(req));
    res.json({ success: true, data });
  });

  router.get('/hours-worked/export', validateQuery(reportRangeQuery), inScopeDepartment, async (req: Request, res: Response) => {
    const { startDate, endDate, departmentId, format } = res.locals.query;
    // The same service call as the JSON endpoint above, so the two can never
    // disagree about what the report contains.
    const rows = await service.hoursWorkedByUser(startDate, endDate, departmentId, units(req));
    await exporter.send(res, {
      actorId: req.user?.id ?? null,
      dataset: 'hours-worked',
      rows,
      columns: hoursWorkedColumns,
      filters: { startDate, endDate, departmentId },
      format,
    });
  });

  router.get('/cost-by-department', validateQuery(reportRangeQuery), async (req: Request, res: Response) => {
    const { startDate, endDate } = res.locals.query;
    const data = await service.costByDepartment(startDate, endDate, units(req));
    res.json({ success: true, data });
  });

  router.get('/cost-by-department/export', validateQuery(reportRangeQuery), async (req: Request, res: Response) => {
    const { startDate, endDate } = res.locals.query;
    const rows = await service.costByDepartment(startDate, endDate, units(req));
    await exporter.send(res, {
      actorId: req.user?.id ?? null,
      dataset: 'cost-by-department',
      rows,
      columns: costByDepartmentColumns,
      filters: { startDate, endDate },
      format: res.locals.query.format,
    });
  });

  // Registered before `/fairness/:scheduleId` would otherwise be tried, so the
  // literal "export" segment is never read as a schedule id.
  router.get(
    '/fairness/:scheduleId/export',
    validateParams(scheduleIdParam),
    inScopeSchedule,
    validateQuery(fairnessExportQuery),
    async (req: Request, res: Response) => {
      const scheduleId = res.locals.params.scheduleId;
      const report = await service.fairnessForSchedule(scheduleId);
      await exporter.send(res, {
        actorId: req.user?.id ?? null,
        // The dataset name stays constant and the schedule id travels in the
        // filters: it is the audit entry's entity type, and a per-schedule value
        // there would make "show me every fairness export" unanswerable.
        dataset: 'fairness',
        rows: report.perUser,
        // Hours per user IS the fairness breakdown — see exportColumns.
        columns: hoursWorkedColumns,
        filters: { scheduleId },
        format: res.locals.query.format,
      });
    }
  );

  router.get('/fairness/:scheduleId', validateParams(scheduleIdParam), inScopeSchedule, async (_req: Request, res: Response) => {
    const data = await service.fairnessForSchedule(res.locals.params.scheduleId);
    res.json({ success: true, data });
  });

  // No `/export` sibling yet and no frontend chart: this is the backend shape
  // for the decision-support dashboard's compliance-trend slice, landing on
  // its own before anything is built to consume it.
  router.get('/compliance-violations-trend', validateQuery(reportRangeQuery), async (req: Request, res: Response) => {
    const { startDate, endDate } = res.locals.query;
    const data = await service.complianceViolationsTrend(startDate, endDate, units(req));
    res.json({ success: true, data });
  });

  // Same shape as compliance-violations-trend: backend aggregation first, no
  // frontend surface until this is settled.
  router.get('/attendance-anomalies', validateQuery(reportRangeQuery), async (req: Request, res: Response) => {
    const { startDate, endDate } = res.locals.query;
    const data = await attendance.detectAnomalies(startDate, endDate, units(req));
    res.json({ success: true, data });
  });

  return router;
};
