/**
 * What an approval step's "approve the owner's own request" setting does, for
 * every request type, against a real MySQL server.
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
let closeAppPool: () => Promise<void>;
let services: {
  timeOff: import('../../services/TimeOffService').TimeOffService;
  loans: import('../../services/EmployeeLoanService').EmployeeLoanService;
  exceptions: import('../../services/PolicyExceptionService').PolicyExceptionService;
  swaps: import('../../services/ShiftSwapService').ShiftSwapService;
  validator: import('../../services/PolicyValidator').PolicyValidator;
};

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
     VALUES ('Schedule', '2031-01-01', '2032-12-31', ?, 'published', ?)`,
    [department, manager]
  );

  // Loaded only now, with DB_NAME already pointing at the throwaway database.
  const { database } = require('../../config/database');
  const { TimeOffService } = require('../../services/TimeOffService');
  const { EmployeeLoanService } = require('../../services/EmployeeLoanService');
  const { PolicyExceptionService } = require('../../services/PolicyExceptionService');
  const { ShiftSwapService } = require('../../services/ShiftSwapService');
  const { PolicyValidator } = require('../../services/PolicyValidator');
  const pool = database.getPool();
  services = {
    timeOff: new TimeOffService(pool),
    loans: new EmployeeLoanService(pool),
    exceptions: new PolicyExceptionService(pool),
    swaps: new ShiftSwapService(pool),
    validator: new PolicyValidator(pool),
  };
  closeAppPool = () => database.close();
}, 90_000);

afterAll(async () => {
  if (closeAppPool) await closeAppPool();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
    await admin.end();
  }
}, 30_000);

const fileTimeOff = (date = nextDate()) =>
  services.timeOff.create({ userId: manager, startDate: date, endDate: date });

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
        userId: colleague,
        requestedByUserId: manager,
      }),
  ],
  [
    'ShiftSwap.Request',
    async () => {
      const swap = await services.swaps.create({
        requesterUserId: manager,
        requesterAssignmentId: await makeAssignment(manager),
        targetAssignmentId: await makeAssignment(colleague),
      });
      return services.swaps.respondAsTarget(swap.id, colleague, true);
    },
  ],
];

const setAutoApprove = (changeType: string, enabled: boolean) =>
  admin.query(
    `UPDATE approval_steps s JOIN approval_workflows w ON w.id = s.workflow_id
        SET s.auto_approve_for_owner = ? WHERE w.change_type = ?`,
    [enabled, changeType]
  );

describe('an approved policy exception', () => {
  let locked: number;
  let shiftId: number;
  const allowed = async (userId: number) => (await services.validator.validateAssignment({ userId, shiftId })).ok;

  beforeEach(async () => {
    await setAutoApprove('Policy.Exception', true);
    locked = await insert(
      `INSERT INTO policies (scope_type, policy_key, policy_value, imposed_by_user_id) VALUES ('global', 'manual_assignment_locked', '{}', ?)`,
      [manager]
    );
    const assignment = await makeAssignment(colleague);
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT shift_id FROM shift_assignments WHERE id = ?', [assignment]);
    shiftId = rows[0].shift_id;
  });

  // Global: left in place it would lock every later assignment.
  afterEach(() => admin.query('DELETE FROM policies WHERE id = ?', [locked]));

  it('waives the rule for the person it names, not for a colleague on the same shift', async () => {
    const exception = await services.exceptions.create({
      policyId: locked,
      targetType: 'shift_assignment',
      targetId: shiftId,
      userId: colleague,
      requestedByUserId: manager,
    });
    expect(exception).toMatchObject({ status: 'approved', userId: colleague });
    expect(await allowed(colleague)).toBe(true);
    expect(await allowed(manager)).toBe(false);
  });

  it('waives nothing when it is older than the person column', async () => {
    await insert(
      `INSERT INTO policy_exception_requests (policy_id, target_type, target_id, status, requested_by_user_id)
       VALUES (?, 'shift_assignment', ?, 'approved', ?)`,
      [locked, shiftId, manager]
    );
    expect(await allowed(manager)).toBe(false);
  });
});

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
    const setApprovers = async (first: number, second: number): Promise<void> => {
      await admin.query(
        `DELETE s FROM approval_steps s JOIN approval_workflows w ON w.id = s.workflow_id
          WHERE w.change_type = 'TimeOff.Request'`
      );
      await admin.query(
        `INSERT INTO approval_steps (workflow_id, step_order, approver_scope, approver_user_id, auto_approve_for_owner)
         SELECT w.id, o.step_order, 'company_user', o.approver, 1
           FROM approval_workflows w
           JOIN (SELECT 1 AS step_order, ? AS approver UNION ALL SELECT 2, ?) o
          WHERE w.change_type = 'TimeOff.Request'`,
        [first, second]
      );
    };

    // Earlier requests still reference the steps this replaces.
    beforeEach(() => admin.query('DELETE FROM pending_approvals'));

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
