/**
 * Org-unit hierarchical access scoping — integration tests (issue #89).
 *
 * Scenarios covered:
 *   1. Unscoped admin (no permission scopes) gets all records.
 *   2. Scoped manager (every permission scoped to [2, 5]) sees only records whose
 *      department org_unit_id falls within the allowed set.
 *   3. Scoped manager is refused (404, as for a missing one) a schedule whose
 *      department belongs to a sibling org unit not in the allowed set.
 *   4. Empty scope array (scoped but no valid subtree) returns empty list.
 */

import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { config } from '../config';

// ──────────────────────────────────────────────────────────────────────────────
// Module mocks
// ──────────────────────────────────────────────────────────────────────────────

jest.mock('../services/ScheduleService');
jest.mock('../services/EmployeeService');
jest.mock('../services/ShiftService');
jest.mock('../config/database', () => ({
  database: { getPool: jest.fn().mockReturnValue({}) },
}));

// authenticate is mocked so we can inject the caller's scope freely.
jest.mock('../middleware/auth', () => {
  const actual = jest.requireActual('../middleware/auth');
  return {
    ...actual,
    authenticate: jest.fn((req: any, _res: any, next: any) => {
      req.user = (req as any).__mockUser ?? {
        id: 1,
        email: 'admin@test.com',
        firstName: 'Admin',
        lastName: 'User',
        isActive: true,
        permissions: [],
        roles: [],
      };
      next();
    }),
    requirePermission: () => (_req: any, _res: any, next: any) => next(),
    userHasPermission: () => true,
  };
});

import { ScheduleService } from '../services/ScheduleService';
import { EmployeeService } from '../services/EmployeeService';
import { ShiftService } from '../services/ShiftService';
import { authenticate } from '../middleware/auth';
import { createSchedulesRouter } from '../routes/schedules';
import { createEmployeesRouter } from '../routes/employees';
import { createShiftsRouter } from '../routes/shifts';
import { errorHandler } from '../middleware/errorHandler';
import { policyPool } from './helpers/policyPool';
import { scopesOf } from './helpers/permissions';

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────

const makeToken = (userId = 1) =>
  jwt.sign({ userId, email: 'test@test.com' }, config.jwt.secret, { expiresIn: '1h' });

/** Injects a mock user (holding their permissions for the given org units) via the mocked authenticate. */
const withScope = (orgUnitIds: number[] | null) => {
  const permissions = ['schedule.read', 'schedule.manage', 'employee.read'];
  (authenticate as jest.Mock).mockImplementation((req: any, _res: any, next: any) => {
    req.user = {
      id: 2,
      email: 'manager@test.com',
      firstName: 'M',
      lastName: 'N',
      isActive: true,
      permissions,
      roles: [],
      permissionScopes: scopesOf(permissions, orgUnitIds),
    };
    next();
  });
};

// Single-row scope checks read the row's org unit through AccessPolicy, the
// one query left on the pool; each test states the unit it should find.
const policy = policyPool();
const buildApps = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/schedules', createSchedulesRouter(policy.pool));
  app.use('/api/employees', createEmployeesRouter(policy.pool));
  app.use('/api/shifts', createShiftsRouter(policy.pool));
  app.use(errorHandler);
  return app;
};

// ──────────────────────────────────────────────────────────────────────────────
// Tests: GET /api/schedules — list
// ──────────────────────────────────────────────────────────────────────────────

describe('GET /api/schedules — scope filtering', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('unscoped admin calls getAllSchedules with no org-unit filter', async () => {
    withScope(null);
    (ScheduleService.prototype.getAllSchedules as jest.Mock).mockResolvedValue([]);

    const app = buildApps();
    const res = await request(app)
      .get('/api/schedules')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    // The route now always passes a filters object (query filters merged with
    // scope), so the assertion is on the absence of org-unit scoping rather
    // than on the argument being undefined — the two are equivalent to the
    // service, and only the former is what this test is about.
    const callArg = (ScheduleService.prototype.getAllSchedules as jest.Mock).mock.calls[0][0];
    expect(callArg?.orgUnitIds).toBeUndefined();
  });

  it('scoped manager calls getAllSchedules with orgUnitIds filter', async () => {
    withScope([2, 5]);
    (ScheduleService.prototype.getAllSchedules as jest.Mock).mockResolvedValue([
      { id: 10, name: 'Schedule A', departmentId: 1, status: 'draft' },
    ]);

    const app = buildApps();
    const res = await request(app)
      .get('/api/schedules')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    const callArg = (ScheduleService.prototype.getAllSchedules as jest.Mock).mock.calls[0][0];
    expect(callArg).toEqual({ orgUnitIds: [2, 5], draftUnitIds: [2, 5] });
  });

  it('scoped manager with empty scope sees nothing (service returns [])', async () => {
    withScope([]);
    (ScheduleService.prototype.getAllSchedules as jest.Mock).mockResolvedValue([]);

    const app = buildApps();
    const res = await request(app)
      .get('/api/schedules')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    const callArg = (ScheduleService.prototype.getAllSchedules as jest.Mock).mock.calls[0][0];
    expect(callArg).toEqual({ orgUnitIds: [], draftUnitIds: [] });
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Tests: GET /api/schedules/:id — single item scope check
// ──────────────────────────────────────────────────────────────────────────────

describe('GET /api/schedules/:id — single-item scope check', () => {
  beforeEach(() => jest.clearAllMocks());

  it('unscoped admin can read any schedule', async () => {
    withScope(null);
    (ScheduleService.prototype.getScheduleById as jest.Mock).mockResolvedValue({
      id: 7,
      name: 'Q3 Ops',
      departmentOrgUnitId: 99,
    });

    const app = buildApps();
    const res = await request(app)
      .get('/api/schedules/7')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
  });

  it('scoped manager can read a schedule whose dept is in scope', async () => {
    withScope([2, 5]);
    policy.row(null, [5]);
    (ScheduleService.prototype.getScheduleById as jest.Mock).mockResolvedValue({
      id: 7,
      name: 'Q3 Ops',
      departmentOrgUnitId: 5,
    });

    const app = buildApps();
    const res = await request(app)
      .get('/api/schedules/7')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
  });

  it('scoped manager is blocked when schedule dept is in a sibling branch', async () => {
    withScope([2, 5]);
    policy.row(null, [9]);
    (ScheduleService.prototype.getScheduleById as jest.Mock).mockResolvedValue({
      id: 8,
      name: 'Finance Q3',
      departmentOrgUnitId: 9,
    });

    const app = buildApps();
    const res = await request(app)
      .get('/api/schedules/8')
      .set('Authorization', `Bearer ${makeToken()}`);

    // 404, exactly as for a schedule that does not exist (AccessPolicy).
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('scoped manager is blocked when schedule dept has no org_unit assignment', async () => {
    withScope([2, 5]);
    policy.row(null, [null]);
    (ScheduleService.prototype.getScheduleById as jest.Mock).mockResolvedValue({
      id: 9,
      name: 'Unassigned dept schedule',
      departmentOrgUnitId: null,
    });

    const app = buildApps();
    const res = await request(app)
      .get('/api/schedules/9')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(404);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Tests: GET /api/employees — list
// ──────────────────────────────────────────────────────────────────────────────

describe('GET /api/employees — scope filtering', () => {
  beforeEach(() => jest.clearAllMocks());

  it('unscoped admin calls getAllEmployees with no filter', async () => {
    withScope(null);
    (EmployeeService.prototype.getAllEmployees as jest.Mock).mockResolvedValue([]);

    const app = buildApps();
    await request(app)
      .get('/api/employees')
      .set('Authorization', `Bearer ${makeToken()}`);

    const callArg = (EmployeeService.prototype.getAllEmployees as jest.Mock).mock.calls[0][0];
    expect(callArg).toBeUndefined();
  });

  it('scoped manager calls getAllEmployees with orgUnitIds filter', async () => {
    withScope([3]);
    (EmployeeService.prototype.getAllEmployees as jest.Mock).mockResolvedValue([]);

    const app = buildApps();
    await request(app)
      .get('/api/employees')
      .set('Authorization', `Bearer ${makeToken()}`);

    const callArg = (EmployeeService.prototype.getAllEmployees as jest.Mock).mock.calls[0][0];
    expect(callArg).toEqual({ orgUnitIds: [3] });
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// Tests: GET /api/shifts — list
// ──────────────────────────────────────────────────────────────────────────────

describe('GET /api/shifts — scope filtering', () => {
  beforeEach(() => jest.clearAllMocks());

  it('unscoped admin calls getAllShifts with no filter', async () => {
    withScope(null);
    (ShiftService.prototype.getAllShifts as jest.Mock).mockResolvedValue([]);

    const app = buildApps();
    await request(app)
      .get('/api/shifts')
      .set('Authorization', `Bearer ${makeToken()}`);

    const callArg = (ShiftService.prototype.getAllShifts as jest.Mock).mock.calls[0][0];
    expect(callArg).toEqual({});
  });

  it('scoped manager calls getAllShifts with orgUnitIds filter', async () => {
    withScope([10, 11]);
    (ShiftService.prototype.getAllShifts as jest.Mock).mockResolvedValue([]);

    const app = buildApps();
    await request(app)
      .get('/api/shifts')
      .set('Authorization', `Bearer ${makeToken()}`);

    const callArg = (ShiftService.prototype.getAllShifts as jest.Mock).mock.calls[0][0];
    expect(callArg).toEqual({ orgUnitIds: [10, 11], draftUnitIds: [10, 11] });
  });
});
