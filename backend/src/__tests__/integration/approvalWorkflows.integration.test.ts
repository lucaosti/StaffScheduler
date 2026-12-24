/**
 * Approval workflows against a real MySQL server: what "approve the owner's own
 * request" does for every request type, and that a decision, its effect and the
 * next step happen together or not at all.
 *
 * Run with: npm run test:integration
 *
 * @author Luca Ostinelli
 */

const ITEST_DB = `${process.env.ITEST_DB_NAME || 'staff_scheduler_itest'}_approvals`;
process.env.DB_NAME = ITEST_DB;
process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';

import mysql from 'mysql2/promise';
import { migrationUpSql } from '../helpers/schema';

let admin: mysql.Connection;
let closePools: () => Promise<unknown>;
interface Services {
  timeOff: import('../../services/TimeOffService').TimeOffService;
  loans: import('../../services/EmployeeLoanService').EmployeeLoanService;
  exceptions: import('../../services/PolicyExceptionService').PolicyExceptionService;
  swaps: import('../../services/ShiftSwapService').ShiftSwapService;
  decisions: import('../../services/ApprovalDecisionService').ApprovalDecisionService;
  decide: (id: number, userId: number, decision: 'approved' | 'rejected') => Promise<unknown>;
}
let services: Services;
/** The services over a pool with a single connection. */
let narrow: Services;

/** Manages both units and owns the policy, so every first step resolves to them. */
let manager: number;
let colleague: number;
let unit: number;
let otherUnit: number;
let policy: number;
let department: number;
let schedule: number;
let day = 0;

const insert = async (sql: string, params: unknown[] = []): Promise<number> => {
  const [res] = await admin.query<mysql.ResultSetHeader>(sql, params);
  return res.insertId;
};

const makeUser = (name: string): Promise<number> =>
  insert(`INSERT INTO users (email, password_hash, first_name, last_name, is_active) VALUES (?, 'x', ?, 'Itest', 1)`, [
    `${name}@example.com`,
    name,
  ]);

/** A date no other test uses, far enough from the last one for the rest rules. */
const nextDate = (): string => new Date(Date.UTC(2031, 0, 1 + 7 * day++)).toISOString().slice(0, 10);

const makeAssignment = async (userId: number): Promise<number> => {
  const shift = await insert(
    `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
     VALUES (?, ?, ?, '09:00:00', '17:00:00', 1, 3, 'open')`,
    [schedule, department, nextDate()]
  );
  return insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`, [shift, userId]);
};

beforeAll(async () => {
  const connection = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
  };
  admin = await mysql.createConnection({ ...connection, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
  await admin.query(`CREATE DATABASE \`${ITEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.query(`USE \`${ITEST_DB}\``);
  await admin.query(migrationUpSql());

  manager = await makeUser('manager');
  colleague = await makeUser('colleague');
  unit = await insert(`INSERT INTO org_units (name, manager_user_id, is_active) VALUES ('Unit', ?, 1)`, [manager]);
  otherUnit = await insert(`INSERT INTO org_units (name, manager_user_id, is_active) VALUES ('Other', ?, 1)`, [manager]);
  await admin.query(`INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1), (?, ?, 1)`, [
    manager,
    unit,
    colleague,
    unit,
  ]);
  policy = await insert(
    `INSERT INTO policies (scope_type, scope_id, policy_key, policy_value, imposed_by_user_id, is_active)
     VALUES ('global', NULL, 'itest', '1', ?, 1)`,
    [manager]
  );
  department = await insert(`INSERT INTO departments (name, is_active) VALUES ('Dept', 1)`);
  schedule = await insert(
    `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
     VALUES ('Schedule', '2031-01-01', '2035-12-31', ?, 'published', ?)`,
    [department, manager]
  );

  // Loaded only now, with DB_NAME already pointing at the throwaway database.
  const { database } = require('../../config/database');
  const { TimeOffService } = require('../../services/TimeOffService');
  const { EmployeeLoanService } = require('../../services/EmployeeLoanService');
  const { PolicyExceptionService } = require('../../services/PolicyExceptionService');
  const { ShiftSwapService } = require('../../services/ShiftSwapService');
  const { ApprovalDecisionService } = require('../../services/ApprovalDecisionService');
  const { dispatchPendingApprovalDecision } = require('../../services/PendingApprovalDispatch');
  const servicesOn = (pool: mysql.Pool): Services => ({
    timeOff: new TimeOffService(pool),
    loans: new EmployeeLoanService(pool),
    exceptions: new PolicyExceptionService(pool),
    swaps: new ShiftSwapService(pool),
    decisions: new ApprovalDecisionService(pool),
    decide: (id, userId, decision) => dispatchPendingApprovalDecision(pool, id, userId, decision, null),
  });
  const single = mysql.createPool({ ...connection, database: ITEST_DB, connectionLimit: 1 });
  services = servicesOn(database.getPool());
  narrow = servicesOn(single);
  closePools = () => Promise.all([single.end(), database.close()]);
}, 90_000);

afterAll(async () => {
  if (closePools) await closePools();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
    await admin.end();
  }
}, 30_000);

const fileTimeOff = (date = nextDate()) =>
  services.timeOff.create({ userId: manager, startDate: date, endDate: date });

/** A swap the colleague has accepted. */
const fileSwap = async () => {
  const swap = await services.swaps.create({
    requesterUserId: manager,
    requesterAssignmentId: await makeAssignment(manager),
    targetAssignmentId: await makeAssignment(colleague),
  });
  return services.swaps.respondAsTarget(swap.id, colleague, true);
};

/** Each request type, filed by the person its first step resolves to. */
const requestTypes: Array<[string, () => Promise<{ status: string }>]> = [
  ['TimeOff.Request', () => fileTimeOff()],
  [
    'Loan.Request',
    () => {
      const date = nextDate();
      return services.loans.create({
        userId: colleague,
        fromOrgUnitId: unit,
        toOrgUnitId: otherUnit,
        startDate: date,
        endDate: date,
        requestedBy: manager,
      });
    },
  ],
  [
    'Policy.Exception',
    () =>
      services.exceptions.create({
        policyId: policy,
        targetType: 'user',
        targetId: colleague,
        requestedByUserId: manager,
      }),
  ],
  ['ShiftSwap.Request', () => fileSwap()],
];

const setAutoApprove = (changeType: string, enabled: boolean) =>
  admin.query(
    `UPDATE approval_steps s JOIN approval_workflows w ON w.id = s.workflow_id
        SET s.auto_approve_for_owner = ? WHERE w.change_type = ?`,
    [enabled, changeType]
  );

/** Gives time off these approvers, one step each; null is a step nobody can decide. */
const setApprovers = async (...approvers: Array<number | null>): Promise<void> => {
  await admin.query('DELETE FROM pending_approvals'); // earlier requests still reference the steps
  await admin.query(
    `DELETE s FROM approval_steps s JOIN approval_workflows w ON w.id = s.workflow_id
      WHERE w.change_type = 'TimeOff.Request'`
  );
  for (const [index, approver] of approvers.entries()) {
    await admin.query(
      `INSERT INTO approval_steps (workflow_id, step_order, approver_scope, approver_user_id, auto_approve_for_owner)
       SELECT id, ?, 'company_user', ?, 1 FROM approval_workflows WHERE change_type = 'TimeOff.Request'`,
      [index + 1, approver]
    );
  }
};

/** Every step opened for a request, oldest first. */
const stepsOf = async (requestId: number) => {
  const [rows] = await admin.query<mysql.RowDataPacket[]>(
    'SELECT id, status, assigned_to_user_id AS assignee FROM pending_approvals WHERE time_off_request_id = ? ORDER BY id',
    [requestId]
  );
  return rows;
};

describe('auto_approve_for_owner', () => {
  it.each(requestTypes)('%s: on, the owner\'s own request is approved at once', async (changeType, file) => {
    await setAutoApprove(changeType, true);
    expect((await file()).status).toBe('approved');
  });

  it.each(requestTypes)('%s: off, the owner\'s own request waits for a decision', async (changeType, file) => {
    await setAutoApprove(changeType, false);
    expect((await file()).status).toBe('pending');
  });

  it('leaves the request pending when the approval cannot be applied', async () => {
    await setAutoApprove('TimeOff.Request', true);
    const date = nextDate();
    expect((await fileTimeOff(date)).status).toBe('approved');
    expect((await fileTimeOff(date)).status).toBe('pending');
  });

  describe('with a second step', () => {
    it('still waits for the other approver after the owner\'s step', async () => {
      await setApprovers(manager, colleague);
      const request = await fileTimeOff();
      expect(request.status).toBe('pending');
      expect((await services.timeOff.approve(request.id, colleague)).status).toBe('approved');
    });

    it('approves the owner\'s step once the other approver has decided', async () => {
      await setApprovers(colleague, manager);
      const request = await fileTimeOff();
      expect(request.status).toBe('pending');
      expect((await services.timeOff.approve(request.id, colleague)).status).toBe('approved');
    });
  });
});

describe('a decision', () => {
  it('is refused when nobody can decide the next step, and leaves the step open', async () => {
    await setApprovers(colleague, null);
    const request = await fileTimeOff();
    await expect(services.timeOff.approve(request.id, colleague)).rejects.toThrow(/next step/);
    expect(await stepsOf(request.id)).toEqual([expect.objectContaining({ status: 'pending', assignee: colleague })]);
  });

  it('reaches the requester\'s unit manager in a later step', async () => {
    await setApprovers(colleague, null);
    await admin.query(`UPDATE approval_steps SET approver_scope = 'unit_manager' WHERE approver_user_id IS NULL AND step_order = 2`);
    const date = nextDate();
    const request = await services.timeOff.create({ userId: colleague, startDate: date, endDate: date });
    expect((await stepsOf(request.id)).map((step) => step.assignee)).toEqual([colleague, manager]);
  });

  it('is taken back when the request cannot be applied', async () => {
    await setApprovers(colleague);
    const date = nextDate();
    const [first, second] = [await fileTimeOff(date), await fileTimeOff(date)];
    await services.timeOff.approve(first.id, colleague);
    await expect(services.timeOff.approve(second.id, colleague)).rejects.toThrow(/already has unavailability/);
    expect(await stepsOf(second.id)).toEqual([expect.objectContaining({ status: 'pending' })]);
  });

  it('counts once when two people decide at the same time', async () => {
    await setApprovers(colleague);
    const request = await fileTimeOff();
    await admin.query('UPDATE pending_approvals SET open_to_structure = 1, assigned_to_org_unit_id = ?', [unit]);

    const outcomes = await Promise.allSettled([
      services.timeOff.approve(request.id, colleague),
      services.timeOff.reject(request.id, manager),
    ]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = outcomes[0].status === 'fulfilled' ? 'approved' : 'rejected';
    expect((await services.timeOff.getById(request.id))?.status).toBe(winner);
    expect(await stepsOf(request.id)).toEqual([expect.objectContaining({ status: winner })]);
  });

  it('on a step already decided does not decide the next one', async () => {
    await setApprovers(colleague, colleague);
    const request = await fileTimeOff();
    const [first] = await stepsOf(request.id);
    await services.decide(first.id, colleague, 'approved');
    await expect(services.decide(first.id, colleague, 'approved')).rejects.toThrow(/already approved/);
    expect((await stepsOf(request.id)).map((step) => step.status)).toEqual(['approved', 'pending']);
  });
});

/** Hangs, and so times out, if a decision needs a second connection while it holds the first. */
describe('a decision on a pool of one connection', () => {
  it('opens the next step and completes the request', async () => {
    await setApprovers(colleague, null);
    await admin.query(`UPDATE approval_steps SET approver_scope = 'unit_manager' WHERE approver_user_id IS NULL AND step_order = 2`);
    const request = await fileTimeOff();
    // The second step reaches the requester, who heads the unit, and is approved at once.
    expect((await narrow.timeOff.approve(request.id, colleague)).status).toBe('approved');
    expect((await stepsOf(request.id)).map((step) => step.status)).toEqual(['approved', 'approved']);
  });

  it('applies a swap', async () => {
    await setAutoApprove('ShiftSwap.Request', false);
    const swap = await fileSwap();
    expect((await narrow.swaps.approve(swap.id, manager)).status).toBe('approved');
  });
});

it('a swap approval that waited for a change to an assignment sees that change', async () => {
  await setAutoApprove('ShiftSwap.Request', false);
  const swap = await fileSwap();
  const other = await makeUser('other');
  await admin.beginTransaction();
  await admin.query('UPDATE shift_assignments SET user_id = ? WHERE id = ?', [other, swap.targetAssignmentId]);
  const approval = expect(services.swaps.approve(swap.id, manager)).rejects.toThrow(/reassigned to another user/);
  await new Promise((resolve) => setTimeout(resolve, 500));
  await admin.commit();
  await approval;
});

describe('escalation', () => {
  /** Files a request whose only step has been waiting on `approver` for two days. */
  const fileOverdue = async (approver: number) => {
    await setApprovers(approver);
    await admin.query('UPDATE approval_steps SET escalate_after_hours = 1, auto_approve_for_owner = 0');
    const request = await fileTimeOff();
    await admin.query('UPDATE pending_approvals SET created_at = NOW() - INTERVAL 2 DAY');
    return request;
  };

  it('hands an overdue step on once, however many runs overlap', async () => {
    const request = await fileOverdue(colleague);
    const runs = await Promise.all([services.decisions.processEscalations(), services.decisions.processEscalations()]);
    expect(runs[0].escalated + runs[1].escalated).toBe(1);
    expect(await stepsOf(request.id)).toEqual([
      expect.objectContaining({ status: 'escalated', assignee: colleague }),
      expect.objectContaining({ status: 'pending', assignee: manager }),
    ]);
  });

  it('leaves the step with an assignee who has nobody above', async () => {
    const request = await fileOverdue(manager);
    await expect(services.decisions.processEscalations()).resolves.toEqual({ escalated: 0, items: [] });
    expect(await stepsOf(request.id)).toEqual([expect.objectContaining({ status: 'pending', assignee: manager })]);
  });
});
