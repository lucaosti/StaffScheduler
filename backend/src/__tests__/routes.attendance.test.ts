/**
 * Route handler tests for `routes/attendance.ts`.
 *
 * The service layer is fully mocked: these tests pin the route-level
 * contracts that unit tests of AttendanceService cannot see — the
 * approver-vs-self branching on GET / (an employee must never be able to
 * list someone else's punches by passing ?userId=), the ownership/approver
 * gate on GET /:id, the module/permission gating, and the query-string
 * validation of /cost-estimate (which is validated by hand because the
 * values live in the query, not the body).
 *
 * Auth middleware is stubbed with the shared role→permission mapping so the
 * permission checks are enforced for real, not bypassed.
 */

import request from 'supertest';

let currentUser: { id: number; role: 'admin' | 'manager' | 'employee'; email: string } = {
  id: 1,
  role: 'manager',
  email: 'manager@example.com',
};

jest.mock('../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = {
      ...currentUser,
      isActive: true,
      ...require('./helpers/permissions').grantsForRole(currentUser.role),
    };
    next();
  },
  requirePermission: (code: string) => (req: any, res: any, next: any) => {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    }
    if (!user.permissions || !user.permissions.includes(code)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: `Permission '${code}' required` } });
    }
    next();
  },
  requireModule: () => (_req: any, _res: any, next: any) => next(),
  requireModuleForUser: () => (_req: any, _res: any, next: any) => next(),
  userHasPermission: (user: any, code: string) =>
    Boolean(user && user.permissions && user.permissions.includes(code)),
}));

jest.mock('../services/AttendanceService');
jest.mock('../services/TimesheetService');
jest.mock('../services/KioskService');

let currentKiosk: { id: number; name: string; departmentId: number } | null = {
  id: 9,
  name: 'Break room tablet',
  departmentId: 3,
};

jest.mock('../middleware/kioskAuth', () => ({
  authenticateKiosk: (req: any, res: any, next: any) => {
    if (!currentKiosk) {
      return res.status(401).json({ success: false, error: { code: 'INVALID_KIOSK_TOKEN', message: 'Invalid or revoked kiosk token' } });
    }
    req.kiosk = currentKiosk;
    next();
  },
}));

import { AttendanceService } from '../services/AttendanceService';
import { KioskService } from '../services/KioskService';
import { TimesheetService } from '../services/TimesheetService';
import { createAttendanceRouter } from '../routes/attendance';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors';
import { mountRouter } from './helpers/mountRouter';
import { policyPool } from './helpers/policyPool';

// Record ownership and org units come from AccessPolicy, the one query left on
// the pool once the services are mocked.
const policy = policyPool();
const app = () => mountRouter('/api/attendance', createAttendanceRouter(policy.pool));

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = { id: 1, role: 'manager', email: 'manager@example.com' };
  currentKiosk = { id: 9, name: 'Break room tablet', departmentId: 3 };
});

describe('POST /api/attendance/kiosk/punch', () => {
  it('clocks the resolved employee in and returns their name', async () => {
    (KioskService.prototype.resolveEmployee as jest.Mock).mockResolvedValue({ id: 42, name: 'Ada Lovelace' });
    (AttendanceService.prototype.punch as jest.Mock).mockResolvedValue({
      action: 'clocked_in',
      record: { id: 100, userId: 42 },
    });

    const res = await request(app()).post('/api/attendance/kiosk/punch').send({ employeeId: 'E-042' });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      action: 'clocked_in',
      employeeName: 'Ada Lovelace',
      record: { id: 100, userId: 42 },
    });
    expect(KioskService.prototype.resolveEmployee).toHaveBeenCalledWith('E-042', 3);
    // The device id travels with the punch so the record and its audit entry
    // say which tablet it came from (#978).
    expect(AttendanceService.prototype.punch).toHaveBeenCalledWith(42, 9);
  });

  it('returns 404 when the employee id does not resolve within the kiosk department', async () => {
    (KioskService.prototype.resolveEmployee as jest.Mock).mockResolvedValue(null);

    const res = await request(app()).post('/api/attendance/kiosk/punch').send({ employeeId: 'unknown' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(AttendanceService.prototype.punch).not.toHaveBeenCalled();
  });

  it('returns 401 for an invalid or revoked kiosk token, without requiring a user session', async () => {
    currentKiosk = null;

    const res = await request(app()).post('/api/attendance/kiosk/punch').send({ employeeId: 'E-042' });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_KIOSK_TOKEN');
  });

  it('returns 400 for a missing employeeId', async () => {
    const res = await request(app()).post('/api/attendance/kiosk/punch').send({});

    expect(res.status).toBe(400);
    expect(AttendanceService.prototype.punch).not.toHaveBeenCalled();
  });
});

describe('POST /api/attendance/clock-in', () => {
  it('creates a punch for the caller and returns 201', async () => {
    (AttendanceService.prototype.clockIn as jest.Mock).mockResolvedValue({ id: 5, userId: 1 });

    const res = await request(app()).post('/api/attendance/clock-in').send({ notes: 'shift start' });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ id: 5, userId: 1 });
    expect(AttendanceService.prototype.clockIn).toHaveBeenCalledWith(1, 'shift start', null);
  });

  it('defaults notes to null when omitted', async () => {
    (AttendanceService.prototype.clockIn as jest.Mock).mockResolvedValue({ id: 5 });

    await request(app()).post('/api/attendance/clock-in').send({});

    expect(AttendanceService.prototype.clockIn).toHaveBeenCalledWith(1, null, null);
  });

  it('passes the location through when the device provided coordinates', async () => {
    (AttendanceService.prototype.clockIn as jest.Mock).mockResolvedValue({ id: 5 });

    await request(app()).post('/api/attendance/clock-in').send({ latitude: 45.07, longitude: 7.68 });

    expect(AttendanceService.prototype.clockIn).toHaveBeenCalledWith(1, null, { lat: 45.07, lng: 7.68 });
  });

  it('renders a rejected-by-geofence validation error as 400', async () => {
    (AttendanceService.prototype.clockIn as jest.Mock).mockRejectedValue(
      new ValidationError('Clock-in location is outside the allowed area for your department.')
    );

    const res = await request(app()).post('/api/attendance/clock-in').send({ latitude: 0, longitude: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('renders a typed conflict (already clocked in) as 409', async () => {
    (AttendanceService.prototype.clockIn as jest.Mock).mockRejectedValue(
      new ConflictError('User already has an open attendance record')
    );

    const res = await request(app()).post('/api/attendance/clock-in').send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });
});

describe('POST /api/attendance/:id/clock-out', () => {
  it('closes the record and returns 200', async () => {
    (AttendanceService.prototype.clockOut as jest.Mock).mockResolvedValue({ id: 5, status: 'pending' });

    const res = await request(app()).post('/api/attendance/5/clock-out').send({ notes: null });

    expect(res.status).toBe(200);
    expect(AttendanceService.prototype.clockOut).toHaveBeenCalledWith(1, 5, null);
  });

  it("renders a typed 403 when closing someone else's record", async () => {
    (AttendanceService.prototype.clockOut as jest.Mock).mockRejectedValue(new ForbiddenError('Forbidden'));

    const res = await request(app()).post('/api/attendance/5/clock-out').send({});
    expect(res.status).toBe(403);
  });

  it('returns 400 for a non-numeric id', async () => {
    const res = await request(app()).post('/api/attendance/abc/clock-out').send({});
    expect(res.status).toBe(400);
  });
});

describe('GET /api/attendance/cost-estimate', () => {
  it('requires both dates', async () => {
    const res = await request(app()).get('/api/attendance/cost-estimate?startDate=2026-07-01');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects non-ISO dates', async () => {
    const res = await request(app()).get(
      '/api/attendance/cost-estimate?startDate=01/07/2026&endDate=2026-07-31'
    );
    expect(res.status).toBe(400);
  });

  it('passes the optional departmentId through as a number', async () => {
    (AttendanceService.prototype.getCostEstimate as jest.Mock).mockResolvedValue({ planned: 1, actual: 2 });

    const res = await request(app()).get(
      '/api/attendance/cost-estimate?startDate=2026-07-01&endDate=2026-07-31&departmentId=4'
    );

    expect(res.status).toBe(200);
    expect(AttendanceService.prototype.getCostEstimate).toHaveBeenCalledWith({
      startDate: '2026-07-01',
      endDate: '2026-07-31',
      departmentId: 4,
    });
  });

  it('omits departmentId when not given', async () => {
    (AttendanceService.prototype.getCostEstimate as jest.Mock).mockResolvedValue({});

    await request(app()).get('/api/attendance/cost-estimate?startDate=2026-07-01&endDate=2026-07-31');

    expect(AttendanceService.prototype.getCostEstimate).toHaveBeenCalledWith({
      startDate: '2026-07-01',
      endDate: '2026-07-31',
      departmentId: undefined,
    });
  });

  it('is forbidden without attendance.read', async () => {
    currentUser = { id: 2, role: 'employee', email: 'e@example.com' };
    const res = await request(app()).get(
      '/api/attendance/cost-estimate?startDate=2026-07-01&endDate=2026-07-31'
    );
    expect(res.status).toBe(403);
  });
});

describe('GET /api/attendance', () => {
  it('lets an approver filter by any user', async () => {
    (AttendanceService.prototype.list as jest.Mock).mockResolvedValue([]);

    const res = await request(app()).get('/api/attendance?userId=9&status=pending&startDate=2026-07-01&endDate=2026-07-31');

    expect(res.status).toBe(200);
    expect(AttendanceService.prototype.list).toHaveBeenCalledWith({
      userId: 9,
      status: 'pending',
      rangeStart: '2026-07-01',
      rangeEnd: '2026-07-31',
    });
  });

  it('leaves userId undefined for an approver listing everyone', async () => {
    (AttendanceService.prototype.list as jest.Mock).mockResolvedValue([]);

    const res = await request(app()).get('/api/attendance');

    expect(res.status).toBe(200);
    expect(AttendanceService.prototype.list).toHaveBeenCalledWith(
      expect.objectContaining({ userId: undefined })
    );
  });

  it('forces the filter to self for a plain employee, ignoring ?userId=', async () => {
    currentUser = { id: 2, role: 'employee', email: 'e@example.com' };
    (AttendanceService.prototype.list as jest.Mock).mockResolvedValue([]);

    const res = await request(app()).get('/api/attendance?userId=9');

    expect(res.status).toBe(200);
    expect(AttendanceService.prototype.list).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 2 })
    );
  });
});

describe('GET /api/attendance/:id', () => {
  it('returns 404 when the record does not exist', async () => {
    (AttendanceService.prototype.getById as jest.Mock).mockResolvedValue(null);

    const res = await request(app()).get('/api/attendance/5');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('lets the owner read their own record', async () => {
    currentUser = { id: 2, role: 'employee', email: 'e@example.com' };
    policy.row(2);
    (AttendanceService.prototype.getById as jest.Mock).mockResolvedValue({ id: 5, userId: 2 });

    const res = await request(app()).get('/api/attendance/5');
    expect(res.status).toBe(200);
  });

  it("blocks an employee from reading someone else's record", async () => {
    currentUser = { id: 2, role: 'employee', email: 'e@example.com' };
    policy.row(9);
    (AttendanceService.prototype.getById as jest.Mock).mockResolvedValue({ id: 5, userId: 9 });

    const res = await request(app()).get('/api/attendance/5');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it("lets an approver read someone else's record", async () => {
    (AttendanceService.prototype.getById as jest.Mock).mockResolvedValue({ id: 5, userId: 9 });

    const res = await request(app()).get('/api/attendance/5');
    expect(res.status).toBe(200);
  });
});

describe('POST /api/attendance/:id/approve and /reject', () => {
  it('approves with reviewer id and notes', async () => {
    (AttendanceService.prototype.approve as jest.Mock).mockResolvedValue({ id: 5, status: 'approved' });

    const res = await request(app()).post('/api/attendance/5/approve').send({ notes: 'ok' });

    expect(res.status).toBe(200);
    expect(AttendanceService.prototype.approve).toHaveBeenCalledWith(5, 1, 'ok');
  });

  it('rejects with reviewer id and null notes by default', async () => {
    (AttendanceService.prototype.reject as jest.Mock).mockResolvedValue({ id: 5, status: 'rejected' });

    const res = await request(app()).post('/api/attendance/5/reject').send({});

    expect(res.status).toBe(200);
    expect(AttendanceService.prototype.reject).toHaveBeenCalledWith(5, 1, null);
  });

  it('is forbidden without attendance.approve', async () => {
    currentUser = { id: 2, role: 'employee', email: 'e@example.com' };

    const res = await request(app()).post('/api/attendance/5/approve').send({});
    expect(res.status).toBe(403);
  });

  it('renders the self-approval guard from the service as 403', async () => {
    (AttendanceService.prototype.approve as jest.Mock).mockRejectedValue(
      new ForbiddenError('Forbidden: cannot approve your own attendance record')
    );

    const res = await request(app()).post('/api/attendance/5/approve').send({});
    expect(res.status).toBe(403);
  });

  it('renders a typed 404 from the service', async () => {
    (AttendanceService.prototype.reject as jest.Mock).mockRejectedValue(
      new NotFoundError('Attendance record not found')
    );

    const res = await request(app()).post('/api/attendance/5/reject').send({});
    expect(res.status).toBe(404);
  });
});

describe('POST /api/attendance/:id/correct', () => {
  const body = { clockIn: '2026-07-10T08:00:00+02:00', clockOut: '2026-07-10T16:00:00+02:00', reason: ' Forgot to clock out ' };

  it('passes the parsed times and the reason to the service', async () => {
    (AttendanceService.prototype.correct as jest.Mock).mockResolvedValue({ id: 5, status: 'pending' });

    const res = await request(app()).post('/api/attendance/5/correct').send(body);

    expect(res.status).toBe(200);
    expect(AttendanceService.prototype.correct).toHaveBeenCalledWith(5, 1, {
      clockIn: new Date('2026-07-10T06:00:00Z'),
      clockOut: new Date('2026-07-10T14:00:00Z'),
      reason: 'Forgot to clock out',
    });
  });

  it.each([
    ['a blank reason', { reason: ' ' }],
    ['a clock-out before the clock-in', { clockOut: '2026-07-10T07:00:00+02:00' }],
    ['a time without an offset', { clockIn: '2026-07-10T08:00:00' }],
  ])('returns 400 for %s', async (_name, change) => {
    const res = await request(app()).post('/api/attendance/5/correct').send({ ...body, ...change });
    expect(res.status).toBe(400);
  });

  it('is forbidden without attendance.approve', async () => {
    currentUser = { id: 2, role: 'employee', email: 'e@example.com' };
    const res = await request(app()).post('/api/attendance/5/correct').send(body);
    expect(res.status).toBe(403);
  });
});

describe('POST /api/attendance', () => {
  const body = { userId: 7, clockIn: '2026-07-10T08:00:00+02:00', clockOut: '2026-07-10T16:00:00+02:00', reason: 'Forgot to punch' };

  it('adds a record for the person', async () => {
    (AttendanceService.prototype.add as jest.Mock).mockResolvedValue({ id: 5, status: 'pending' });

    const res = await request(app()).post('/api/attendance').send(body);

    expect(res.status).toBe(201);
    expect(AttendanceService.prototype.add).toHaveBeenCalledWith(7, 1, {
      clockIn: new Date('2026-07-10T06:00:00Z'),
      clockOut: new Date('2026-07-10T14:00:00Z'),
      reason: 'Forgot to punch',
    });
  });

  it.each([
    ['no person', { userId: undefined }],
    ['a clock-out before the clock-in', { clockOut: '2026-07-10T07:00:00+02:00' }],
  ])('returns 400 for %s', async (_name, change) => {
    expect((await request(app()).post('/api/attendance').send({ ...body, ...change })).status).toBe(400);
  });

  it('is forbidden without attendance.approve', async () => {
    currentUser = { id: 2, role: 'employee', email: 'e@example.com' };
    expect((await request(app()).post('/api/attendance').send(body)).status).toBe(403);
  });
});

describe('timesheets and periods', () => {
  const period = { orgUnitId: 3, startDate: '2026-07-01', endDate: '2026-07-31' };

  it('closes a period as the caller', async () => {
    (TimesheetService.prototype.close as jest.Mock).mockResolvedValue({ id: 5, ...period });
    const res = await request(app()).post('/api/attendance/periods').send(period);
    expect(res.status).toBe(201);
    expect(TimesheetService.prototype.close).toHaveBeenCalledWith(period, 1);
  });

  it('reads the hours of a unit in a range', async () => {
    (TimesheetService.prototype.getTimesheet as jest.Mock).mockResolvedValue({ closedPeriodId: null, pendingRecords: 0, lines: [] });
    const res = await request(app()).get('/api/attendance/timesheet').query(period);
    expect(res.status).toBe(200);
    expect(TimesheetService.prototype.getTimesheet).toHaveBeenCalledWith(period);
  });

  it('lists the closed periods', async () => {
    (TimesheetService.prototype.listPeriods as jest.Mock).mockResolvedValue([{ id: 5, ...period }]);
    const res = await request(app()).get('/api/attendance/periods');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{ id: 5, ...period }]);
  });

  it('reopens a period as the caller', async () => {
    const res = await request(app()).delete('/api/attendance/periods/5');
    expect(res.status).toBe(200);
    expect(TimesheetService.prototype.reopen).toHaveBeenCalledWith(5, 1);
  });

  it('exports the hours of a closed period, one column per category', async () => {
    (TimesheetService.prototype.getPeriod as jest.Mock).mockResolvedValue({ id: 5, orgUnitName: 'Emergency', ...period });
    (TimesheetService.prototype.getLines as jest.Mock).mockResolvedValue([
      { userId: 7, fullName: 'Anna Demo', ordinaryHours: 40, overtimeHours: 5.5, totalHours: 45.5, nightHours: 8, sundayHours: 6 },
    ]);

    const res = await request(app()).get('/api/attendance/periods/5/export');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain(
      'Employee ID,Employee,Start Date,End Date,Ordinary Hours,Overtime Hours,Total Hours,Of Which Night,Of Which Sunday'
    );
    expect(res.text).toContain('7,Anna Demo,2026-07-01,2026-07-31,40,5.5,45.5,8,6');
  });

  it('refuses a range that ends before it starts', async () => {
    const range = { ...period, endDate: '2026-06-30' };
    expect((await request(app()).post('/api/attendance/periods').send(range)).status).toBe(400);
    expect((await request(app()).get('/api/attendance/timesheet').query(range)).status).toBe(400);
  });

  it('is forbidden without the attendance permissions', async () => {
    currentUser = { id: 2, role: 'employee', email: 'e@example.com' };
    const answers = await Promise.all([
      request(app()).get('/api/attendance/timesheet').query(period),
      request(app()).get('/api/attendance/periods'),
      request(app()).post('/api/attendance/periods').send(period),
      request(app()).delete('/api/attendance/periods/5'),
      request(app()).get('/api/attendance/periods/5/export'),
    ]);
    expect(answers.map((res) => res.status)).toEqual([403, 403, 403, 403, 403]);
  });
});
