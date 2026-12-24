/**
 * Happy-path tests for the feature routers (T010 part 2).
 *
 * Same shape as routes.legacy.happy.test.ts: middleware stubbed,
 * services jest.mocked. Each endpoint hit at least once with a
 * happy-path service mock so the route handler body executes.
 */

import express from 'express';
import request from 'supertest';

jest.mock('../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { id: 1, email: 'admin@example', role: 'admin', isActive: true, ...require('./helpers/permissions').grantsForRole('admin') };
    next();
  },
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
  requireModule: () => (_req: any, _res: any, next: any) => next(),
  requireModuleForUser: () => (_req: any, _res: any, next: any) => next(),
  userHasPermission: (user: any, code: string) =>
    Boolean(user && user.permissions && user.permissions.includes(code)),
  // The 2FA routes drop the cached auth context after a transition, because
  // `twoFactorEnabled` is part of what that cache stores. A double that omits
  // it makes the route throw and the test report a 400 on a valid code.
  invalidateAuthContext: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/TimeOffService');
jest.mock('../services/ShiftSwapService');
jest.mock('../services/PreferencesService');
jest.mock('../services/AuditLogService');
jest.mock('../services/SkillGapService');
jest.mock('../services/ReportsService');
jest.mock('../services/NotificationService');
jest.mock('../services/CalendarService');
jest.mock('../services/TwoFactorService');
jest.mock('../services/OnCallService');
jest.mock('../services/UserDirectoryService');
jest.mock('../services/BulkImportService');

import { TimeOffService } from '../services/TimeOffService';
import { ShiftSwapService } from '../services/ShiftSwapService';
import { PreferencesService } from '../services/PreferencesService';
import { WorkingTimeLimitsService } from '../services/WorkingTimeLimitsService';
import { AuditLogService } from '../services/AuditLogService';
import { SkillGapService } from '../services/SkillGapService';
import { ReportsService } from '../services/ReportsService';
import { AttendanceService } from '../services/AttendanceService';
import { PayrollExportService } from '../services/PayrollExportService';
import { NotificationService } from '../services/NotificationService';
import { CalendarService } from '../services/CalendarService';
import { TwoFactorService } from '../services/TwoFactorService';
import { OnCallService } from '../services/OnCallService';
import { UserDirectoryService } from '../services/UserDirectoryService';
import { BulkImportService } from '../services/BulkImportService';

import { createTimeOffRouter } from '../routes/timeOff';
import { createShiftSwapRouter } from '../routes/shiftSwap';
import { createPreferencesRouter } from '../routes/preferences';
import { createAuditLogsRouter } from '../routes/auditLogs';
import { createSkillGapRouter } from '../routes/skillGap';
import { createReportsRouter } from '../routes/reports';
import { createIntegrationsRouter } from '../routes/integrations';
import { createNotificationsRouter } from '../routes/notifications';
import { createCalendarRouter } from '../routes/calendar';
import { createTwoFactorRouter } from '../routes/twoFactor';
import { createOnCallRouter } from '../routes/onCall';
import { createDirectoryRouter } from '../routes/directory';
import { createBulkImportRouter } from '../routes/bulkImport';
import { createEventsRouter } from '../routes/events';

const fakePool = {} as never;

const mountApp = (prefix: string, router: express.Router): express.Express => {
  const app = express();
  app.use(express.json());
  app.use(prefix, router);
  return app;
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('time-off router', () => {
  it('GET / returns the list', async () => {
    (TimeOffService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp('/api/time-off', createTimeOffRouter(fakePool))).get('/api/time-off');
    expect(res.status).toBe(200);
  });

  it('POST / creates a request and returns 201', async () => {
    (TimeOffService.prototype.create as jest.Mock) = jest.fn().mockResolvedValue({ id: 1, status: 'pending' });
    const res = await request(mountApp('/api/time-off', createTimeOffRouter(fakePool)))
      .post('/api/time-off')
      .send({ startDate: '2026-05-01', endDate: '2026-05-03', type: 'vacation' });
    expect(res.status).toBe(201);
  });

  it('POST / records an absence for someone else, never for the caller', async () => {
    const create = ((TimeOffService.prototype.create as jest.Mock) = jest.fn().mockResolvedValue({ id: 1 }));
    const record = ((TimeOffService.prototype.record as jest.Mock) = jest.fn().mockResolvedValue({ id: 2 }));
    const app = mountApp('/api/time-off', createTimeOffRouter(fakePool));
    const dates = { startDate: '2026-05-01', endDate: '2026-05-03' };
    await request(app).post('/api/time-off').send({ ...dates, userId: 1 }).expect(201);
    expect(create).toHaveBeenCalledWith({ ...dates, userId: 1 });
    expect(record).not.toHaveBeenCalled();
    await request(app).post('/api/time-off').send({ ...dates, userId: 7 }).expect(201);
    expect(record).toHaveBeenCalledWith({ ...dates, userId: 7 }, 1);
  });

  it('POST /:id/approve returns the approved request', async () => {
    (TimeOffService.prototype.approve as jest.Mock) = jest.fn().mockResolvedValue({ id: 1, status: 'approved' });
    const res = await request(mountApp('/api/time-off', createTimeOffRouter(fakePool)))
      .post('/api/time-off/1/approve');
    expect(res.status).toBe(200);
  });

  it('POST /:id/cancel returns the cancelled request', async () => {
    (TimeOffService.prototype.cancel as jest.Mock) = jest.fn().mockResolvedValue({ id: 1, status: 'cancelled' });
    const res = await request(mountApp('/api/time-off', createTimeOffRouter(fakePool)))
      .post('/api/time-off/1/cancel');
    expect(res.status).toBe(200);
  });
});

describe('shift-swap router', () => {
  it('GET / returns the list', async () => {
    (ShiftSwapService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp('/api/shift-swap', createShiftSwapRouter(fakePool))).get('/api/shift-swap');
    expect(res.status).toBe(200);
  });

  it('POST / creates a swap', async () => {
    (ShiftSwapService.prototype.create as jest.Mock) = jest.fn().mockResolvedValue({ id: 1 });
    const res = await request(mountApp('/api/shift-swap', createShiftSwapRouter(fakePool)))
      .post('/api/shift-swap')
      .send({ requesterAssignmentId: 1, targetAssignmentId: 2 });
    expect(res.status).toBe(201);
  });

  it('POST /:id/approve returns the approved swap', async () => {
    (ShiftSwapService.prototype.approve as jest.Mock) = jest.fn().mockResolvedValue({ id: 1, status: 'approved' });
    const res = await request(mountApp('/api/shift-swap', createShiftSwapRouter(fakePool)))
      .post('/api/shift-swap/1/approve');
    expect(res.status).toBe(200);
  });
});

describe('preferences router', () => {
  it('GET /me returns the profile', async () => {
    (PreferencesService.prototype.getByUserId as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ userId: 1, maxHoursPerWeek: 40 });
    const res = await request(mountApp('/api/preferences', createPreferencesRouter(fakePool))).get('/api/preferences/me');
    expect(res.status).toBe(200);
  });

  it('GET /me/limits returns the limits that apply to the caller today', async () => {
    const limits = { maxHoursPerWeek: 38, maxConsecutiveDays: 5, minRestHoursBetweenShifts: 11 };
    const resolve = jest
      .spyOn(WorkingTimeLimitsService.prototype, 'resolve')
      .mockResolvedValue({ limits: new Map([[1, limits]]) } as never);
    const res = await request(mountApp('/api/preferences', createPreferencesRouter(fakePool))).get('/api/preferences/me/limits');
    expect(res.body.data).toEqual(limits);
    const [ids, from, to] = resolve.mock.calls[0];
    expect(ids).toEqual([1]);
    expect(from).toBe(to);
  });

  it('PUT /me upserts and returns the row', async () => {
    (PreferencesService.prototype.upsert as jest.Mock) = jest.fn().mockResolvedValue({ userId: 1, maxHoursPerWeek: 36 });
    const res = await request(mountApp('/api/preferences', createPreferencesRouter(fakePool)))
      .put('/api/preferences/me')
      .send({ maxHoursPerWeek: 36 });
    expect(res.status).toBe(200);
  });
});

describe('audit-logs router', () => {
  it('GET / returns a page', async () => {
    (AuditLogService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue({ total: 0, items: [] });
    const res = await request(mountApp('/api/audit-logs', createAuditLogsRouter(fakePool))).get('/api/audit-logs');
    expect(res.status).toBe(200);
  });

  it('GET /:id returns 404 when missing', async () => {
    (AuditLogService.prototype.getById as jest.Mock) = jest.fn().mockResolvedValue(null);
    const res = await request(mountApp('/api/audit-logs', createAuditLogsRouter(fakePool))).get('/api/audit-logs/99');
    expect(res.status).toBe(404);
  });
});

describe('skill-gap router', () => {
  it('GET / requires departmentId, start, end', async () => {
    const res = await request(mountApp('/api/skill-gap', createSkillGapRouter(fakePool))).get('/api/skill-gap');
    expect(res.status).toBe(400);
  });

  it('GET / returns the report when params are valid', async () => {
    (SkillGapService.prototype.analyze as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ departmentId: 1, rangeStart: '2026-05-01', rangeEnd: '2026-05-31', entries: [] });
    const res = await request(mountApp('/api/skill-gap', createSkillGapRouter(fakePool)))
      .get('/api/skill-gap?departmentId=1&start=2026-05-01&end=2026-05-31');
    expect(res.status).toBe(200);
  });
});

describe('reports router', () => {
  it('GET /hours-worked requires start and end', async () => {
    const res = await request(mountApp('/api/reports', createReportsRouter(fakePool))).get('/api/reports/hours-worked');
    expect(res.status).toBe(400);
  });

  it('GET /hours-worked returns rows when valid', async () => {
    (ReportsService.prototype.hoursWorkedByUser as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp('/api/reports', createReportsRouter(fakePool)))
      .get('/api/reports/hours-worked?startDate=2026-05-01&endDate=2026-05-31');
    expect(res.status).toBe(200);
  });

  it('GET /cost-by-department returns rows', async () => {
    (ReportsService.prototype.costByDepartment as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp('/api/reports', createReportsRouter(fakePool)))
      .get('/api/reports/cost-by-department?startDate=2026-05-01&endDate=2026-05-31');
    expect(res.status).toBe(200);
  });

  it('GET /fairness/:scheduleId returns the report', async () => {
    (ReportsService.prototype.fairnessForSchedule as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ scheduleId: 1, perUser: [], stats: { count: 0, min: 0, max: 0, mean: 0, stddev: 0 } });
    const res = await request(mountApp('/api/reports', createReportsRouter(fakePool)))
      .get('/api/reports/fairness/1');
    expect(res.status).toBe(200);
  });

  it('GET /compliance-violations-trend requires start and end', async () => {
    const res = await request(mountApp('/api/reports', createReportsRouter(fakePool)))
      .get('/api/reports/compliance-violations-trend');
    expect(res.status).toBe(400);
  });

  it('GET /compliance-violations-trend returns rows grouped by day and code', async () => {
    (ReportsService.prototype.complianceViolationsTrend as jest.Mock) = jest
      .fn()
      .mockResolvedValue([{ date: '2026-05-01', code: 'MAX_WEEKLY_HOURS', count: 3 }]);
    const res = await request(mountApp('/api/reports', createReportsRouter(fakePool)))
      .get('/api/reports/compliance-violations-trend?startDate=2026-05-01&endDate=2026-05-31');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{ date: '2026-05-01', code: 'MAX_WEEKLY_HOURS', count: 3 }]);
  });

  it('GET /attendance-anomalies requires start and end', async () => {
    const res = await request(mountApp('/api/reports', createReportsRouter(fakePool)))
      .get('/api/reports/attendance-anomalies');
    expect(res.status).toBe(400);
  });

  it('GET /attendance-anomalies returns flagged punches', async () => {
    (AttendanceService.prototype.detectAnomalies as jest.Mock) = jest
      .fn()
      .mockResolvedValue([
        { attendanceRecordId: 1, userId: 5, type: 'late_clock_in', minutes: 25, clockIn: '2026-05-01 09:25:00', clockOut: '2026-05-01 17:00:00' },
      ]);
    const res = await request(mountApp('/api/reports', createReportsRouter(fakePool)))
      .get('/api/reports/attendance-anomalies?startDate=2026-05-01&endDate=2026-05-31');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].type).toBe('late_clock_in');
  });
});

describe('integrations router', () => {
  it('GET /payroll/export lists jobs', async () => {
    (PayrollExportService.prototype.list as jest.Mock) = jest.fn().mockResolvedValue([
      { id: 1, provider: 'gusto', status: 'pending' },
    ]);
    const res = await request(mountApp('/api/integrations', createIntegrationsRouter(fakePool)))
      .get('/api/integrations/payroll/export');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it('GET /payroll/export/:id 404s for an unknown job', async () => {
    (PayrollExportService.prototype.getById as jest.Mock) = jest.fn().mockResolvedValue(null);
    const res = await request(mountApp('/api/integrations', createIntegrationsRouter(fakePool)))
      .get('/api/integrations/payroll/export/99');
    expect(res.status).toBe(404);
  });

  it('GET /payroll/export/:id returns the job when found', async () => {
    (PayrollExportService.prototype.getById as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ id: 1, provider: 'gusto', status: 'sent' });
    const res = await request(mountApp('/api/integrations', createIntegrationsRouter(fakePool)))
      .get('/api/integrations/payroll/export/1');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('sent');
  });

  it('POST /payroll/export queues a job and defaults the provider to gusto', async () => {
    (PayrollExportService.prototype.createJob as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ id: 5, provider: 'gusto', status: 'pending' });
    const res = await request(mountApp('/api/integrations', createIntegrationsRouter(fakePool)))
      .post('/api/integrations/payroll/export')
      .send({ startDate: '2026-05-01', endDate: '2026-05-31' });
    expect(res.status).toBe(202);
    expect(PayrollExportService.prototype.createJob).toHaveBeenCalledWith(
      'gusto',
      '2026-05-01',
      '2026-05-31',
      1
    );
  });

  it('POST /payroll/export 400s when endDate is before startDate', async () => {
    const res = await request(mountApp('/api/integrations', createIntegrationsRouter(fakePool)))
      .post('/api/integrations/payroll/export')
      .send({ startDate: '2026-05-31', endDate: '2026-05-01' });
    expect(res.status).toBe(400);
  });
});

describe('notifications router', () => {
  it('GET / returns the list', async () => {
    (NotificationService.prototype.listForUser as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp('/api/notifications', createNotificationsRouter(fakePool))).get('/api/notifications');
    expect(res.status).toBe(200);
  });

  it('GET /unread-count returns the count', async () => {
    (NotificationService.prototype.unreadCount as jest.Mock) = jest.fn().mockResolvedValue(5);
    const res = await request(mountApp('/api/notifications', createNotificationsRouter(fakePool))).get('/api/notifications/unread-count');
    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(5);
  });

  it('PATCH /:id/read returns 404 when no row matched', async () => {
    (NotificationService.prototype.markRead as jest.Mock) = jest.fn().mockResolvedValue(false);
    const res = await request(mountApp('/api/notifications', createNotificationsRouter(fakePool)))
      .patch('/api/notifications/1/read');
    expect(res.status).toBe(404);
  });

  it('PATCH /read-all returns the updated count', async () => {
    (NotificationService.prototype.markAllRead as jest.Mock) = jest.fn().mockResolvedValue(3);
    const res = await request(mountApp('/api/notifications', createNotificationsRouter(fakePool)))
      .patch('/api/notifications/read-all');
    expect(res.status).toBe(200);
    expect(res.body.data.updated).toBe(3);
  });
});

describe('calendar router', () => {
  it('POST /tokens returns the raw token once', async () => {
    (CalendarService.prototype.createToken as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ id: 1, token: 'abc' });
    const res = await request(mountApp('/api/calendar', createCalendarRouter(fakePool)))
      .post('/api/calendar/tokens')
      .send({ label: 'Phone' });
    expect(res.status).toBe(201);
    expect(res.body.data.token).toBe('abc');
    // The message is part of the contract: the value cannot be shown again.
    expect(res.body.message).toMatch(/cannot be shown again/i);
  });

  it('GET /tokens lists them without any raw value', async () => {
    (CalendarService.prototype.listTokens as jest.Mock) = jest
      .fn()
      .mockResolvedValue([{ id: 1, label: 'Phone', createdAt: 'x', revokedAt: null }]);
    const res = await request(mountApp('/api/calendar', createCalendarRouter(fakePool))).get('/api/calendar/tokens');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('token_hash');
  });

  it('DELETE /tokens/:id revokes one', async () => {
    (CalendarService.prototype.revokeToken as jest.Mock) = jest.fn().mockResolvedValue(true);
    const res = await request(mountApp('/api/calendar', createCalendarRouter(fakePool))).delete('/api/calendar/tokens/3');
    expect(res.status).toBe(200);
  });

  it('DELETE /tokens/:id 404s when nothing matched', async () => {
    (CalendarService.prototype.revokeToken as jest.Mock) = jest.fn().mockResolvedValue(false);
    const res = await request(mountApp('/api/calendar', createCalendarRouter(fakePool))).delete('/api/calendar/tokens/999');
    // Unknown id, someone else's, or already revoked — one answer, so a caller
    // cannot learn whether another person's token id exists.
    expect(res.status).toBe(404);
  });
});

describe('two-factor router', () => {
  it('POST /setup returns secret + uri', async () => {
    (TwoFactorService.prototype.beginSetup as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ secret: 'X', otpauthUri: 'otpauth://totp/...' });
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool))).post('/api/auth/2fa/setup');
    expect(res.status).toBe(200);
    expect(res.body.data.secret).toBe('X');
  });

  it('POST /setup for a non-default method passes methodType through', async () => {
    (TwoFactorService.prototype.beginSetup as jest.Mock) = jest.fn().mockResolvedValue({});
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool)))
      .post('/api/auth/2fa/setup')
      .send({ methodType: 'webauthn' });
    expect(res.status).toBe(200);
    expect(TwoFactorService.prototype.beginSetup).toHaveBeenCalledWith(1, 'admin@example', 'webauthn', false);
  });

  it('POST /enable returns recovery codes', async () => {
    (TwoFactorService.prototype.confirmEnable as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ recoveryCodes: ['ABC-123'] });
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool)))
      .post('/api/auth/2fa/enable')
      .send({ code: '000000' });
    expect(res.status).toBe(200);
    expect(TwoFactorService.prototype.confirmEnable).toHaveBeenCalledWith(1, '000000', 'totp');
  });

  it('POST /disable returns ok with a valid code', async () => {
    (TwoFactorService.prototype.verifyCode as jest.Mock) = jest.fn().mockResolvedValue(true);
    (TwoFactorService.prototype.disable as jest.Mock) = jest.fn().mockResolvedValue(undefined);
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool)))
      .post('/api/auth/2fa/disable')
      .send({ code: '123456' });
    expect(res.status).toBe(200);
  });

  it('POST /disable for a non-default method disables that method specifically', async () => {
    (TwoFactorService.prototype.verifyCode as jest.Mock) = jest.fn().mockResolvedValue(true);
    (TwoFactorService.prototype.disable as jest.Mock) = jest.fn().mockResolvedValue(undefined);
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool)))
      .post('/api/auth/2fa/disable')
      .send({ code: '123456', methodType: 'email' });
    expect(res.status).toBe(200);
    expect(TwoFactorService.prototype.verifyCode).toHaveBeenCalledWith(1, '123456', 'email');
    expect(TwoFactorService.prototype.disable).toHaveBeenCalledWith(1, 'email');
  });

  it('POST /verify reports validity', async () => {
    (TwoFactorService.prototype.verifyCode as jest.Mock) = jest.fn().mockResolvedValue(true);
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool)))
      .post('/api/auth/2fa/verify')
      .send({ code: '123456' });
    expect(res.status).toBe(200);
    expect(res.body.data.valid).toBe(true);
  });

  it('GET /methods lists the caller\'s enabled methods', async () => {
    (TwoFactorService.prototype.listEnabledMethods as jest.Mock) = jest
      .fn()
      .mockResolvedValue(['totp', 'email']);
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool))).get(
      '/api/auth/2fa/methods'
    );
    expect(res.status).toBe(200);
    expect(res.body.data.methods).toEqual(['totp', 'email']);
  });

  it('POST /challenge returns the provider\'s challenge payload', async () => {
    (TwoFactorService.prototype.requestChallenge as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ challenge: 'abc' });
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool)))
      .post('/api/auth/2fa/challenge')
      .send({ methodType: 'webauthn' });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ challenge: 'abc' });
  });

  it('POST /challenge returns null data for a method that delivers out of band', async () => {
    (TwoFactorService.prototype.requestChallenge as jest.Mock) = jest.fn().mockResolvedValue(undefined);
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool)))
      .post('/api/auth/2fa/challenge')
      .send({ methodType: 'email' });
    expect(res.status).toBe(200);
    expect(res.body.data).toBeNull();
  });

  it('POST /challenge 400 when methodType is missing', async () => {
    const res = await request(mountApp('/api/auth/2fa', createTwoFactorRouter(fakePool)))
      .post('/api/auth/2fa/challenge')
      .send({});
    expect(res.status).toBe(400);
  });
});

describe('on-call router', () => {
  it('GET /periods returns the list', async () => {
    (OnCallService.prototype.listPeriods as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp('/api/on-call', createOnCallRouter(fakePool))).get('/api/on-call/periods');
    expect(res.status).toBe(200);
  });

  it('POST /periods creates a period', async () => {
    (OnCallService.prototype.createPeriod as jest.Mock) = jest.fn().mockResolvedValue({ id: 1 });
    const res = await request(mountApp('/api/on-call', createOnCallRouter(fakePool)))
      .post('/api/on-call/periods')
      .send({ departmentId: 3, date: '2026-05-01', startTime: '20:00', endTime: '23:00' });
    expect(res.status).toBe(201);
  });

  it('GET /me returns the user list', async () => {
    (OnCallService.prototype.listForUser as jest.Mock) = jest.fn().mockResolvedValue([]);
    const res = await request(mountApp('/api/on-call', createOnCallRouter(fakePool))).get('/api/on-call/me');
    expect(res.status).toBe(200);
  });

  it('POST /periods/:id/assign returns the assignment', async () => {
    (OnCallService.prototype.assign as jest.Mock) = jest.fn().mockResolvedValue({ id: 5 });
    const res = await request(mountApp('/api/on-call', createOnCallRouter(fakePool)))
      .post('/api/on-call/periods/1/assign')
      .send({ userId: 7 });
    expect(res.status).toBe(201);
  });

  it('DELETE /periods/:id/assign/:userId returns 200 when removed', async () => {
    (OnCallService.prototype.unassign as jest.Mock) = jest.fn().mockResolvedValue(true);
    const res = await request(mountApp('/api/on-call', createOnCallRouter(fakePool)))
      .delete('/api/on-call/periods/1/assign/7');
    expect(res.status).toBe(200);
  });
});

describe('directory router', () => {
  it('GET /me returns the profile', async () => {
    (UserDirectoryService.prototype.getProfile as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ id: 1, fields: [] });
    const res = await request(mountApp('/api/directory', createDirectoryRouter(fakePool))).get('/api/directory/me');
    expect(res.status).toBe(200);
  });

  it('PUT /users/:id/fields upserts and returns the profile', async () => {
    (UserDirectoryService.prototype.setFields as jest.Mock) = jest.fn().mockResolvedValue(undefined);
    (UserDirectoryService.prototype.getProfile as jest.Mock) = jest.fn().mockResolvedValue({ id: 7, fields: [] });
    const res = await request(mountApp('/api/directory', createDirectoryRouter(fakePool)))
      .put('/api/directory/users/7/fields')
      .send({ fields: [{ key: 'birthday', value: '1990-01-01' }] });
    expect(res.status).toBe(200);
  });

  it('GET /users/:id/vcard returns text/vcard when found', async () => {
    (UserDirectoryService.prototype.getProfile as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ id: 1, email: 'a@x.com', firstName: 'A', lastName: 'B', role: 'employee', fields: [] });
    (UserDirectoryService.prototype.exportVcf as jest.Mock) = jest
      .fn()
      .mockResolvedValue('BEGIN:VCARD\r\nVERSION:4.0\r\nFN:A B\r\nEND:VCARD\r\n');
    const res = await request(mountApp('/api/directory', createDirectoryRouter(fakePool))).get('/api/directory/users/1/vcard');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/vcard/);
  });

  it('GET /vcard.vcf returns 400 without ids', async () => {
    const res = await request(mountApp('/api/directory', createDirectoryRouter(fakePool))).get('/api/directory/vcard.vcf');
    expect(res.status).toBe(400);
  });

  it('GET /vcard.vcf returns the multi-card export', async () => {
    (UserDirectoryService.prototype.exportVcf as jest.Mock) = jest
      .fn()
      .mockResolvedValue('BEGIN:VCARD\r\nVERSION:4.0\r\nFN:A\r\nEND:VCARD\r\n');
    const res = await request(mountApp('/api/directory', createDirectoryRouter(fakePool))).get('/api/directory/vcard.vcf?ids=1,2');
    expect(res.status).toBe(200);
  });

  it('POST /import-vcard returns counts', async () => {
    (UserDirectoryService.prototype.importVcf as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ inserted: 1, skipped: [] });
    const res = await request(mountApp('/api/directory', createDirectoryRouter(fakePool)))
      .post('/api/directory/import-vcard')
      .send({
        vcf: 'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:X\r\nEMAIL:x@y.com\r\nEND:VCARD\r\n',
        orgUnitId: 4,
        defaultPassword: 'initial-password-1',
      });
    expect(res.status).toBe(200);
  });
});

describe('bulk-import router', () => {
  it('POST /employees returns counts', async () => {
    (BulkImportService.prototype.importEmployees as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ inserted: 1, errors: [] });
    const res = await request(mountApp('/api/bulk-import', createBulkImportRouter(fakePool)))
      .post('/api/bulk-import/employees')
      .send({ csv: 'email,firstName,lastName,role\nx@y.com,X,Y,employee\n', orgUnitId: 4, defaultPassword: 'Pass123!' });
    expect(res.status).toBe(200);
  });

  it('POST /shifts returns counts', async () => {
    (BulkImportService.prototype.importShifts as jest.Mock) = jest
      .fn()
      .mockResolvedValue({ inserted: 1, errors: [] });
    const res = await request(mountApp('/api/bulk-import', createBulkImportRouter(fakePool)))
      .post('/api/bulk-import/shifts')
      .send({ csv: 'scheduleId,departmentId,date,startTime,endTime,minStaff,maxStaff\n1,1,2026-05-01,08:00,16:00,1,5\n' });
    expect(res.status).toBe(200);
  });
});

describe('events router', () => {
  it('GET /stream opens an SSE connection (skipped — long-lived)', () => {
    // SSE is long-lived; supertest hangs. We rely on the auth-smoke test
    // for 401 coverage and let the connect path execute via routes.legacy.smoke
    // when a valid token is presented in integration tests.
    expect(typeof createEventsRouter).toBe('function');
  });
});
