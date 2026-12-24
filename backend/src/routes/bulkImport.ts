/**
 * Bulk import routes (F16). Manager only.
 *
 *   POST /api/import/employees  body: { csv: string, orgUnitId: number } with either
 *                                    defaultPassword: string or sendInvitation: true
 *   POST /api/import/shifts     body: { csv: string }
 *
 * Body is plain JSON with the CSV text inside (multipart upload would add
 * dependency surface for marginal benefit at this scope).
 *
 * No try/catch: rejected rows are part of the result (400 `IMPORT_INVALID`,
 * or `FIELD_POLICY_VIOLATION` when a field policy refuses them),
 * a typed refusal (e.g. a role grant the actor may not make → 403) renders
 * with its own status, and anything else is an internal fault for the
 * central errorHandler (generic 500 + request id). The previous catch-all
 * answered `500 IMPORT_FAILED` with the thrown message, which put raw driver
 * text in front of the user (#895).
 *
 * WHY EACH IMPORT HAS ITS OWN PERMISSION. Both used to sit behind
 * `employee.manage`, so anyone who could manage staff could also create
 * shifts — in any schedule, since the CSV's schedule and department ids were
 * inserted unchecked. A shift import is shift creation and needs what
 * `POST /shifts` needs: `shift.manage`, and every row's schedule and
 * department inside the importer's scope (404 otherwise, checked for the whole
 * file before anything is written, like the rest of this all-or-nothing import).
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { Router, Request, Response } from 'express';
import { authenticate, requirePermission } from '../middleware/auth';
import { accessScope } from '../middleware/accessScope';
import { validateBody } from '../middleware/validation';
import { bulkImportEmployeesBody, bulkImportShiftsBody } from '../schemas';
import { BulkImportService, ImportResult } from '../services/BulkImportService';

const sendImportResult = (res: Response, result: ImportResult): void => {
  if (result.errors.length > 0) {
    res.status(400).json({
      success: false,
      error: { code: result.code ?? 'IMPORT_INVALID', message: 'Some rows cannot be imported', details: result.errors },
    });
    return;
  }
  res.json({ success: true, data: result });
};

export const createBulkImportRouter = (pool: Pool): Router => {
  const router = Router();
  const service = new BulkImportService(pool);
  const scope = accessScope(pool);

  router.use(authenticate);

  router.post('/employees', requirePermission('employee.manage'), validateBody(bulkImportEmployeesBody), scope.reach('employee.manage', 'orgUnit', 'body.orgUnitId'), async (req: Request, res: Response) => {
    const { csv, orgUnitId, defaultPassword } = res.locals.body as { csv: string; orgUnitId: number; defaultPassword?: string };
    const result = await service.importEmployees(csv, orgUnitId, defaultPassword, req.user!);
    sendImportResult(res, result);
  });

  router.post('/shifts', requirePermission('shift.manage'), validateBody(bulkImportShiftsBody), async (req: Request, res: Response) => {
    const { csv } = res.locals.body as { csv: string };
    const result = await service.importShifts(csv, req.user!);
    sendImportResult(res, result);
  });

  return router;
};
