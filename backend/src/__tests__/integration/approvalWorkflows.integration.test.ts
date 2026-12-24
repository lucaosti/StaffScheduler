/**
 * Approval workflows against a real MySQL server: what "approve the owner's own
 * request" does for every request type, who may decide in someone's place, and
 * that a decision, its effect and the next step happen together or not at all, and
 * who is told that a step waits for them.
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
  leave: import('../../services/LeaveService').LeaveService;
  loans: import('../../services/EmployeeLoanService').EmployeeLoanService;
  exceptions: import('../../services/PolicyExceptionService').PolicyExceptionService;
  swaps: import('../../services/ShiftSwapService').ShiftSwapService;
  offers: import('../../services/ShiftSwapOfferService').ShiftSwapOfferService;
  candidates: import('../../services/SwapCandidateService').SwapCandidateService;
  decisions: import('../../services/ApprovalDecisionService').ApprovalDecisionService;
  inbox: import('../../services/PendingApprovalService').PendingApprovalService;
  authority: import('../../services/AuthorityService').AuthorityService;
  assignments: import('../../services/AssignmentService').AssignmentService;
  workflows: import('../../services/ApprovalWorkflowService').ApprovalWorkflowService;
  decide: (id: number, userId: number, decision: 'approved' | 'rejected') => Promise<unknown>;
}
let services: Services;
/** The services over a pool with a single connection. */
let narrow: Services;

/** Manages both units and owns the policies, so every first step resolves to them. */
let manager: number;
let colleague: number;
let employee: number;
/** Belongs to no unit and approves only what is delegated to them. */
let standIn: number;
let unit: number;
let otherUnit: number;
/** Locks manual assignments everywhere; only the exceptions suite assigns by hand. */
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

const makeShift = (date = nextDate(), start = '09:00', end = '17:00'): Promise<number> =>
  insert(
    `INSERT INTO shifts (schedule_id, department_id, date, start_time, end_time, min_staff, max_staff, status)
     VALUES (?, ?, ?, ?, ?, 1, 3, 'open')`,
    [schedule, department, date, start, end]
  );

const makeAssignment = async (userId: number, ...shift: Parameters<typeof makeShift>): Promise<number> =>
  insert(`INSERT INTO shift_assignments (shift_id, user_id, status) VALUES (?, ?, 'confirmed')`, [await makeShift(...shift), userId]);

beforeAll(async () => {
  const connection = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    dateStrings: ['DATE' as const], // as the app's own pool reads them
  };
  admin = await mysql.createConnection({ ...connection, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${ITEST_DB}\``);
  await admin.query(`CREATE DATABASE \`${ITEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.query(`USE \`${ITEST_DB}\``);
  await admin.query(migrationUpSql());

  manager = await makeUser('manager');
  colleague = await makeUser('colleague');
  employee = await makeUser('employee');
  standIn = await makeUser('stand-in');
  unit = await insert(`INSERT INTO org_units (name, manager_user_id, is_active) VALUES ('Unit', ?, 1)`, [manager]);
  otherUnit = await insert(`INSERT INTO org_units (name, manager_user_id, is_active) VALUES ('Other', ?, 1)`, [manager]);
  for (const member of [manager, colleague, employee]) {
    await admin.query('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)', [member, unit]);
  }
  await admin.query(`INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'Manager'`, [manager]);
  policy = await insert(
    `INSERT INTO policies (scope_type, scope_id, policy_key, policy_value, imposed_by_user_id, is_active)
     VALUES ('global', NULL, 'manual_assignment_locked', '{}', ?, 1)`,
    [manager]
  );
  department = await insert(`INSERT INTO departments (name, org_unit_id, is_active) VALUES ('Dept', ?, 1)`, [unit]);
  schedule = await insert(
    `INSERT INTO schedules (name, start_date, end_date, department_id, status, created_by)
     VALUES ('Schedule', '2031-01-01', '2035-12-31', ?, 'published', ?)`,
    [department, manager]
  );

  // Loaded only now, with DB_NAME already pointing at the throwaway database.
  const { database } = require('../../config/database');
  const { TimeOffService } = require('../../services/TimeOffService');
  const { LeaveService } = require('../../services/LeaveService');
  const { EmployeeLoanService } = require('../../services/EmployeeLoanService');
  const { PolicyExceptionService } = require('../../services/PolicyExceptionService');
  const { ShiftSwapService } = require('../../services/ShiftSwapService');
  const { ShiftSwapOfferService } = require('../../services/ShiftSwapOfferService');
  const { SwapCandidateService } = require('../../services/SwapCandidateService');
  const { ApprovalDecisionService } = require('../../services/ApprovalDecisionService');
  const { PendingApprovalService } = require('../../services/PendingApprovalService');
  const { AuthorityService } = require('../../services/AuthorityService');
  const { AssignmentService } = require('../../services/AssignmentService');
  const { ApprovalWorkflowService } = require('../../services/ApprovalWorkflowService');
  const { dispatchPendingApprovalDecision } = require('../../services/PendingApprovalDispatch');
  const servicesOn = (pool: mysql.Pool): Services => ({
    timeOff: new TimeOffService(pool),
    leave: new LeaveService(pool),
    loans: new EmployeeLoanService(pool),
    exceptions: new PolicyExceptionService(pool),
    swaps: new ShiftSwapService(pool),
    offers: new ShiftSwapOfferService(pool, new ShiftSwapService(pool)),
    candidates: new SwapCandidateService(pool),
    decisions: new ApprovalDecisionService(pool),
    inbox: new PendingApprovalService(pool),
    authority: new AuthorityService(pool),
    assignments: new AssignmentService(pool),
    workflows: new ApprovalWorkflowService(pool),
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

const fileTimeOff = (date = nextDate(), userId = manager) =>
  services.timeOff.create({ userId, startDate: date, endDate: date });

/** A swap that waits for the colleague's answer. */
const askColleague = async () =>
  services.swaps.create({
    requesterUserId: manager,
    requesterAssignmentId: await makeAssignment(manager),
    targetAssignmentId: await makeAssignment(colleague),
  });

/** A swap the colleague has accepted. */
const fileSwap = async () => services.swaps.respondAsTarget((await askColleague()).id, colleague, true);

/** Each request type, filed by the person its first step resolves to. */
const requestTypes: Array<[string, () => Promise<{ id: number; status: string }>]> = [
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
    async () =>
      services.exceptions.create({
        policyId: policy,
        shiftId: await makeShift(),
        userId: colleague,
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

/** Every request type is saved with its first step, or not at all (#1259). */
it.each(requestTypes)('%s is not kept when its first step cannot be saved', async (_type, file) => {
  const pending = async () => {
    const [[row]] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT (SELECT COUNT(*) FROM time_off_requests WHERE status = 'pending') +
              (SELECT COUNT(*) FROM employee_loans WHERE status = 'pending') +
              (SELECT COUNT(*) FROM policy_exception_requests WHERE status = 'pending') +
              (SELECT COUNT(*) FROM shift_swap_requests WHERE status = 'pending') AS n`
    );
    return row.n;
  };
  const before = await pending();
  await admin.query(
    `CREATE TRIGGER itest_steps_down BEFORE INSERT ON pending_approvals FOR EACH ROW
     BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'steps down'; END`
  );
  try {
    await expect(file()).rejects.toThrow('steps down');
  } finally {
    await admin.query('DROP TRIGGER itest_steps_down');
  }
  expect(await pending()).toBe(before);
});

/** Gives time off these approvers, one step each; null is a step nobody can decide. */
const setApprovers = async (...approvers: Array<number | null>): Promise<void> => {
  // Earlier requests still reference the steps, and their reassignments the requests.
  await admin.query('DELETE FROM decision_reassignments');
  await admin.query('DELETE FROM pending_approvals');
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

const openToUnit = () =>
  admin.query('UPDATE pending_approvals SET open_to_structure = 1, assigned_to_org_unit_id = ?', [unit]);

describe('an approved policy exception', () => {
  const locked = { code: 'POLICY_MANUAL_ASSIGNMENT_LOCKED' };
  let shiftId: number;
  const assign = (userId: number) => services.assignments.createAssignment({ shiftId, userId });
  const fileException = (overrides = {}) =>
    services.exceptions.create({ policyId: policy, shiftId, userId: colleague, requestedByUserId: manager, ...overrides });

  beforeEach(async () => {
    await setAutoApprove('Policy.Exception', true);
    shiftId = await makeShift();
  });

  it('lets the person it names be assigned, and nobody else to the same shift', async () => {
    await expect(assign(colleague)).rejects.toMatchObject(locked);
    expect(await fileException()).toMatchObject({ status: 'approved', userId: colleague });
    await expect(assign(manager)).rejects.toMatchObject(locked);
    expect(await assign(colleague)).toMatchObject({ shiftId, userId: colleague });
  });

  it('cannot be asked for twice, nor for a shift that does not exist', async () => {
    await fileException();
    await expect(fileException()).rejects.toMatchObject({ status: 409 });
    await expect(fileException({ shiftId: 2_000_000_000 })).rejects.toMatchObject({ status: 404, message: 'Shift not found' });
  });

  it('cannot be asked for again while the first request waits, and is listed with its names', async () => {
    await setAutoApprove('Policy.Exception', false);
    const { id } = await fileException();
    await expect(fileException()).rejects.toMatchObject({ status: 409, message: expect.stringContaining('waiting for a decision') });
    await fileException({ userId: employee });
    const listed = await services.exceptions.list({ targetId: shiftId });
    expect(listed.find((e) => e.id === id)).toMatchObject({
      policyKey: 'manual_assignment_locked',
      userName: 'colleague Itest',
      requestedByName: 'manager Itest',
      shift: { date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), startTime: '09:00:00', endTime: '17:00:00', departmentName: 'Dept' },
    });
    await services.exceptions.cancel(id, manager);
    expect(await fileException()).toMatchObject({ status: 'pending' });
  });

  it('cannot be asked for when the policy only limits working time, or does not stop the person', async () => {
    const policyOf = (key: string, value: object) =>
      insert('INSERT INTO policies (scope_type, policy_key, policy_value, imposed_by_user_id) VALUES (?, ?, ?, ?)', [
        'global',
        key,
        JSON.stringify(value),
        manager,
      ]);
    const skill = await insert(`INSERT INTO skills (name) VALUES ('Itest skill')`);
    await admin.query('INSERT INTO user_skills (user_id, skill_id, proficiency_level) VALUES (?, ?, 3)', [colleague, skill]);
    const added = [await policyOf('max_hours_week', { hours: 60 }), await policyOf('skill_required', { skillIds: [skill] })];
    for (const policyId of added) await expect(fileException({ policyId })).rejects.toMatchObject({ status: 409 });
    await admin.query('DELETE FROM policies WHERE id IN (?)', [added]);
  });

  it('waives nothing when it is older than the person column', async () => {
    await insert(
      `INSERT INTO policy_exception_requests (policy_id, target_type, target_id, status, requested_by_user_id)
       VALUES (?, 'shift_assignment', ?, 'approved', ?)`,
      [policy, shiftId, manager]
    );
    await expect(assign(manager)).rejects.toMatchObject(locked);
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

describe('a deactivated account', () => {
  let former: number;
  let member: number;
  let closed: number;

  beforeAll(async () => {
    former = await makeUser('retired');
    member = await makeUser('member');
    await admin.query('UPDATE users SET is_active = 0 WHERE id = ?', [former]);
    closed = await insert(`INSERT INTO org_units (name, manager_user_id, parent_id, is_active) VALUES ('Closed', ?, ?, 1)`, [
      former,
      unit,
    ]);
    await admin.query('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1)', [member, closed]);
  });

  it.each(['unit_manager', 'unit_structure', 'company_user'])('is not asked by a %s step: the request is refused', async (scope) => {
    await setApprovers(former);
    await admin.query('UPDATE approval_steps SET approver_scope = ? WHERE approver_user_id = ?', [scope, former]);
    await expect(fileTimeOff(nextDate(), member)).rejects.toMatchObject({ status: 409 });
    expect(await services.timeOff.list({ userId: member })).toEqual([]);
  });

  it('is passed over by a unit_manager_chain step, to the manager above', async () => {
    await setApprovers(former);
    await admin.query(`UPDATE approval_steps SET approver_scope = 'unit_manager_chain' WHERE approver_user_id = ?`, [former]);
    const request = await fileTimeOff(nextDate(), member);
    expect(await stepsOf(request.id)).toEqual([expect.objectContaining({ status: 'pending', assignee: manager })]);
  });
});

describe('a decision', () => {
  it('is refused when nobody can decide the next step, and leaves the step open', async () => {
    await setApprovers(colleague, null);
    const request = await fileTimeOff();
    await expect(services.timeOff.approve(request.id, colleague)).rejects.toThrow(/next step/);
    expect(await stepsOf(request.id)).toEqual([expect.objectContaining({ status: 'pending', assignee: colleague })]);
  });

  it('leaves a webhook delivery only when it is committed', async () => {
    await admin.query(`UPDATE modules SET is_enabled = TRUE WHERE code = 'integrations'`);
    const subscription = await insert(
      `INSERT INTO webhook_subscriptions (url, secret, event_types, created_by)
       VALUES ('https://example.com/hook', 'secret', 'approval.decided', ?)`,
      [manager]
    );
    const deliveries = async () => {
      const [rows] = await admin.query<mysql.RowDataPacket[]>(
        'SELECT event_type FROM webhook_deliveries WHERE subscription_id = ?',
        [subscription]
      );
      return rows;
    };

    await setApprovers(colleague, null);
    const refused = await fileTimeOff();
    await expect(services.timeOff.approve(refused.id, colleague)).rejects.toThrow(/next step/);
    expect(await deliveries()).toEqual([]);

    await setApprovers(colleague);
    const request = await fileTimeOff();
    await services.timeOff.approve(request.id, colleague);
    expect(await deliveries()).toEqual([{ event_type: 'approval.decided' }]);
  });

  it('reaches the requester\'s unit manager in a later step', async () => {
    await setApprovers(colleague, null);
    await admin.query(`UPDATE approval_steps SET approver_scope = 'unit_manager' WHERE approver_user_id IS NULL AND step_order = 2`);
    const request = await fileTimeOff(nextDate(), colleague);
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
    const request = await fileTimeOff(nextDate(), employee);
    await openToUnit();

    const outcomes = await Promise.allSettled([
      services.timeOff.approve(request.id, colleague),
      services.timeOff.reject(request.id, manager),
    ]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = outcomes[0].status === 'fulfilled' ? 'approved' : 'rejected';
    expect((await services.timeOff.getById(request.id))?.status).toBe(winner);
    expect(await stepsOf(request.id)).toEqual([expect.objectContaining({ status: winner })]);
  });

  describe('on each request type', () => {
    /** Files a request that waits for the manager, and returns a decision on its step. */
    const decisionOn = async (changeType: string, file: () => Promise<{ id: number }>) => {
      await setApprovers(manager);
      await setAutoApprove(changeType, false);
      await file();
      const [[step]] = await admin.query<mysql.RowDataPacket[]>('SELECT MAX(id) AS id FROM pending_approvals');
      return (decision: 'approved' | 'rejected') =>
        services.decide(step.id, manager, decision) as Promise<{ status: string }>;
    };

    it.each(requestTypes)('%s: a rejection closes the request', async (changeType, file) => {
      const decide = await decisionOn(changeType, file);
      const closed = changeType === 'ShiftSwap.Request' ? 'declined' : 'rejected';
      expect((await decide('rejected')).status).toBe(closed);
    });

    it.each(
      requestTypes.flatMap(([changeType, file]) =>
        (['approved', 'rejected'] as const).map((other) => [changeType, other, file] as const)
      )
    )('%s: approved and %s at the same time, one of the two counts', async (changeType, other, file) => {
      const decide = await decisionOn(changeType, file);

      const outcomes = await Promise.allSettled([decide('approved'), decide(other)]);

      expect(outcomes).toContainEqual({ status: 'fulfilled', value: expect.anything() });
      expect(outcomes).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ status: 409 }) });
    });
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

describe('a shift swap', () => {
  const holderOf = async (assignmentId: number) => {
    const [[row]] = await admin.query<mysql.RowDataPacket[]>('SELECT user_id FROM shift_assignments WHERE id = ?', [
      assignmentId,
    ]);
    return row.user_id;
  };

  beforeEach(() => setAutoApprove('ShiftSwap.Request', false));

  it('exchanges the two shifts once approved', async () => {
    const swap = await fileSwap();
    await services.swaps.approve(swap.id, manager);
    expect(await holderOf(swap.requesterAssignmentId)).toBe(colleague);
    expect(await holderOf(swap.targetAssignmentId)).toBe(manager);
  });

  it('shows its people and shifts, and offers the decision only to who may take it', async () => {
    await admin.query('DELETE FROM notifications');
    const [given, taken] = [nextDate(), nextDate()];
    const { id } = await services.swaps.create({
      requesterUserId: employee,
      requesterAssignmentId: await makeAssignment(employee, given),
      targetAssignmentId: await makeAssignment(colleague, taken),
    });
    const listedFor = async (userId: number) =>
      (await services.swaps.list({ visibleTo: { userId } })).find((swap) => swap.id === id)!;
    const shift = { startTime: '09:00:00', endTime: '17:00:00', departmentName: 'Dept' };
    const parties = {
      requesterName: 'employee Itest',
      requesterShift: { date: given, ...shift },
      targetName: 'colleague Itest',
      targetShift: { date: taken, ...shift },
    };
    expect(await listedFor(manager)).toMatchObject({ ...parties, pendingApprovalId: null });

    await services.swaps.respondAsTarget(id, colleague, true);

    for (const party of [employee, colleague]) expect((await listedFor(party)).pendingApprovalId).toBeNull();
    const [notices] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id, body FROM notifications WHERE type = 'approval.requested'`
    );
    expect(notices).toEqual([
      {
        user_id: manager,
        body: `Waiting for your decision: employee Itest gives ${given} 09:00-17:00 Dept to colleague Itest and takes ${taken} 09:00-17:00 Dept.`,
      },
    ]);
    await services.decide((await listedFor(manager)).pendingApprovalId!, manager, 'approved');
    // The assignments have changed hands; who gave which shift has not.
    expect(await listedFor(manager)).toMatchObject({ ...parties, status: 'approved', pendingApprovalId: null });
  });

  it('is listed newest first, also among those made in the same second', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) ids.push((await askColleague()).id);
    await admin.query('UPDATE shift_swap_requests SET created_at = NOW() + INTERVAL 1 HOUR WHERE id IN (?)', [ids]);
    const listed = (await services.swaps.list({ userId: manager })).map((swap) => swap.id);
    expect(listed.slice(0, 3)).toEqual([...ids].reverse());
  });

  it('leaves the shifts alone once declined', async () => {
    const swap = await fileSwap();
    await services.swaps.decline(swap.id, manager);
    expect(await holderOf(swap.requesterAssignmentId)).toBe(manager);
    expect(await holderOf(swap.targetAssignmentId)).toBe(colleague);
  });

  it('comes once from an offer two people claim at the same time', async () => {
    const offered = await makeAssignment(employee);
    const offer = await services.offers.createOpenOffer(employee, offered);
    const [first, second] = [await makeAssignment(colleague), await makeAssignment(standIn)];

    const claims = await Promise.allSettled([
      services.offers.claimOpenOffer(offer.id, colleague, first, [unit]),
      services.offers.claimOpenOffer(offer.id, standIn, second, [unit]),
    ]);

    expect(claims.map((claim) => claim.status).sort()).toEqual(['fulfilled', 'rejected']);
    // The cases above leave swaps of the same person.
    const swaps = (await services.swaps.list({ userId: employee })).filter((swap) => swap.requesterAssignmentId === offered);
    expect(swaps).toEqual([expect.objectContaining({ status: 'pending' })]);
    expect(await services.offers.getOpenOfferById(offer.id)).toMatchObject({
      status: 'claimed',
      claimedBySwapRequestId: swaps[0].id,
    });
  });

  describe('that finds no approver any more', () => {
    const removeManager = () => admin.query('UPDATE org_units SET manager_user_id = NULL WHERE id = ?', [unit]);
    afterEach(() => admin.query('UPDATE org_units SET manager_user_id = ? WHERE id = ?', [manager, unit]));

    it('still waits for the target who accepted', async () => {
      const swap = await askColleague();
      await removeManager();
      await expect(services.swaps.respondAsTarget(swap.id, colleague, true)).rejects.toMatchObject({ status: 409 });
      expect((await services.swaps.getById(swap.id))?.status).toBe('pending_target');
    });

    it('leaves the claimed offer open, and no swap', async () => {
      const offer = await services.offers.createOpenOffer(employee, await makeAssignment(employee));
      const swapsBefore = await services.swaps.list({ userId: employee });
      await removeManager();
      const claim = services.offers.claimOpenOffer(offer.id, colleague, await makeAssignment(colleague), [unit]);
      await expect(claim).rejects.toMatchObject({ status: 409 });
      expect((await services.offers.getOpenOfferById(offer.id))?.status).toBe('open');
      expect(await services.swaps.list({ userId: employee })).toEqual(swapsBefore);
    });
  });

  it('accepted and cancelled at the same moment has an open step only if it still waits for one', async () => {
    const swap = await askColleague();
    await Promise.allSettled([
      services.swaps.respondAsTarget(swap.id, colleague, true),
      services.swaps.cancel(swap.id, manager),
    ]);
    const [steps] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT id FROM pending_approvals WHERE shift_swap_request_id = ? AND status = 'pending'`,
      [swap.id]
    );
    const { status } = (await services.swaps.getById(swap.id))!;
    expect(['pending', 'cancelled']).toContain(status);
    expect(steps).toHaveLength(status === 'pending' ? 1 : 0);
  });

  describe('that gives a person a shift they cannot work', () => {
    const requireSkill = async (assignmentId: number, level: number | null): Promise<number> => {
      const skill = await insert('INSERT INTO skills (name) VALUES (?)', [`Skill of ${assignmentId}`]);
      await insert(
        `INSERT INTO shift_skills (shift_id, skill_id, min_proficiency)
         SELECT shift_id, ?, ? FROM shift_assignments WHERE id = ?`,
        [skill, level, assignmentId]
      );
      return skill;
    };

    /** Each keeps a person from working the shift of an assignment. */
    const obstacles: Array<[string, (userId: number, assignmentId: number) => Promise<unknown>]> = [
      ['a missing skill', (_userId, assignmentId) => requireSkill(assignmentId, null)],
      [
        'a level that is too low',
        async (userId, assignmentId) =>
          insert('INSERT INTO user_skills (user_id, skill_id, proficiency_level) VALUES (?, ?, 2)', [
            userId,
            await requireSkill(assignmentId, 3),
          ]),
      ],
      [
        'an absence',
        (userId, assignmentId) =>
          insert(
            `INSERT INTO user_unavailability (user_id, start_date, end_date)
             SELECT ?, s.date, s.date FROM shift_assignments sa JOIN shifts s ON s.id = sa.shift_id WHERE sa.id = ?`,
            [userId, assignmentId]
          ),
      ],
    ];

    const refusal = { status: 409, message: expect.stringMatching(/cannot take the (other )?shift/) };

    it.each(obstacles)('is refused on approval, for either person: %s', async (_name, block) => {
      for (const blocked of ['requester', 'target']) {
        const swap = await fileSwap();
        await (blocked === 'requester'
          ? block(manager, swap.targetAssignmentId)
          : block(colleague, swap.requesterAssignmentId));

        await expect(services.swaps.approve(swap.id, manager)).rejects.toMatchObject(refusal);

        expect(await holderOf(swap.requesterAssignmentId)).toBe(manager);
        expect(await holderOf(swap.targetAssignmentId)).toBe(colleague);
        expect((await services.swaps.getById(swap.id))?.status).toBe('pending');
      }
    });

    it.each(obstacles)('is refused when an offer is claimed, for either person: %s', async (_name, block) => {
      for (const blocked of ['claimer', 'owner']) {
        const [offered, given] = [await makeAssignment(employee), await makeAssignment(colleague)];
        const offer = await services.offers.createOpenOffer(employee, offered);
        await (blocked === 'claimer' ? block(colleague, offered) : block(employee, given));

        await expect(services.offers.claimOpenOffer(offer.id, colleague, given, [unit])).rejects.toMatchObject(refusal);

        expect((await services.offers.getOpenOfferById(offer.id))?.status).toBe('open');
        expect(await holderOf(offered)).toBe(employee);
        expect(await holderOf(given)).toBe(colleague);
      }
    });

    it.each(obstacles)('is not among the candidates: %s', async (_name, block) => {
      const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
      const own = await makeAssignment(manager, inDays(10));
      const other = await makeAssignment(colleague, inDays(20));
      const offered = async () =>
        (await services.candidates.forAssignment(own, manager, null)).candidates.map((c) => c.assignmentId);

      expect(await offered()).toContain(other);
      await block(manager, other);
      expect(await offered()).not.toContain(other);
    });
  });
});

/** Hangs, and so times out, if a transaction needs a second connection while it holds the first. */
describe('on a pool of one connection', () => {
  it('a swap is accepted and an offer claimed', async () => {
    await setAutoApprove('ShiftSwap.Request', false);
    const { id } = await askColleague();
    expect((await narrow.swaps.respondAsTarget(id, colleague, true)).status).toBe('pending');
    const offer = await services.offers.createOpenOffer(employee, await makeAssignment(employee));
    const claimed = await narrow.offers.claimOpenOffer(offer.id, colleague, await makeAssignment(colleague), [unit]);
    expect(claimed.status).toBe('pending');
  });

  it('a decision opens the next step and completes the request', async () => {
    await setApprovers(colleague, null);
    await admin.query(`UPDATE approval_steps SET approver_scope = 'unit_manager' WHERE approver_user_id IS NULL AND step_order = 2`);
    const request = await fileTimeOff();
    // The second step reaches the requester, who heads the unit, and is approved at once.
    expect((await narrow.timeOff.approve(request.id, colleague)).status).toBe('approved');
    expect((await stepsOf(request.id)).map((step) => step.status)).toEqual(['approved', 'approved']);
  });

  it('a decision applies a swap', async () => {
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
  const fileOverdue = async (approver: number, requester = employee) => {
    await setApprovers(approver);
    await admin.query('UPDATE approval_steps SET escalate_after_hours = 1, auto_approve_for_owner = 0');
    const request = await fileTimeOff(nextDate(), requester);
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

  it('passes over the requester and a deactivated manager, to the next one above or to nobody', async () => {
    const request = await fileOverdue(colleague, manager);
    await services.decisions.processEscalations();
    expect(await stepsOf(request.id)).toEqual([expect.objectContaining({ status: 'pending', assignee: colleague })]);

    const director = await makeUser('director');
    const former = await makeUser('former');
    await admin.query('UPDATE users SET is_active = 0 WHERE id = ?', [former]);
    const top = await insert(`INSERT INTO org_units (name, manager_user_id, is_active) VALUES ('Top', ?, 1)`, [director]);
    const parent = await insert(
      `INSERT INTO org_units (name, manager_user_id, parent_id, is_active) VALUES ('Parent', ?, ?, 1)`,
      [former, top]
    );
    await admin.query('UPDATE org_units SET parent_id = ? WHERE id = ?', [parent, unit]);
    await services.decisions.processEscalations();
    await admin.query('UPDATE org_units SET parent_id = NULL WHERE id = ?', [unit]);
    expect(await stepsOf(request.id)).toEqual([
      expect.objectContaining({ status: 'escalated', assignee: colleague }),
      expect.objectContaining({ status: 'pending', assignee: director }),
    ]);
  });
});

describe('deciding in someone\'s place', () => {
  const delegate = (to: number, scope: number | null = null, startsIn = -1, expiresIn = 1) =>
    admin.query(
      `INSERT INTO delegations (delegator_id, delegatee_id, permission_codes, scope_org_unit_id, starts_at, expires_at)
       VALUES (?, ?, '["timeoff.approve"]', ?, NOW() + INTERVAL ? HOUR, NOW() + INTERVAL ? HOUR)`,
      [manager, to, scope, startsIn, expiresIn]
    );

  /** The list, the inbox, its count and the decision must agree on whether `userId` may decide. */
  const expectMayDecide = async (userId: number, requestId: number, expected: boolean) => {
    const listed = (await services.timeOff.list({ callerId: userId })).find((request) => request.id === requestId);
    expect(listed?.pendingApprovalId).toBe(expected ? (await stepsOf(requestId))[0].id : null);
    expect((await services.inbox.listForUser(userId, 'pending')).map((item) => item.timeOffRequestId)).toEqual(expected ? [requestId] : []);
    expect(await services.inbox.countForUser(userId)).toBe(expected ? 1 : 0);
    const decision = services.timeOff.approve(requestId, userId);
    if (expected) expect((await decision).status).toBe('approved');
    else await expect(decision).rejects.toThrow(/Not authorized/);
  };

  beforeEach(async () => {
    await admin.query('DELETE FROM delegations');
    await setApprovers(manager);
  });

  it.each([
    ['during', -1, 1, true],
    ['before', 1, 2, false],
    ['after', -2, -1, false],
  ])('%s the delegation of the approver', async (_when, startsIn, expiresIn, expected) => {
    const request = await fileTimeOff(nextDate(), employee);
    await delegate(standIn, null, startsIn, expiresIn);
    await expectMayDecide(standIn, request.id, expected);
  });

  it('is limited to the unit the delegation names', async () => {
    const request = await fileTimeOff(nextDate(), employee);
    await delegate(standIn, otherUnit);
    await expectMayDecide(standIn, request.id, false);
    await delegate(standIn, unit);
    await expectMayDecide(standIn, request.id, true);
  });

  it('ends when the approver no longer holds the permission', async () => {
    const request = await fileTimeOff(nextDate(), employee);
    await delegate(standIn);
    await admin.query('UPDATE user_roles SET expires_at = NOW() - INTERVAL 1 HOUR WHERE user_id = ?', [manager]);
    await expectMayDecide(standIn, request.id, false);
    await admin.query('UPDATE user_roles SET expires_at = NULL WHERE user_id = ?', [manager]);
  });

  it('never covers one\'s own request, delegated or opened to the unit', async () => {
    const request = await fileTimeOff(nextDate(), employee);
    await delegate(employee);
    await expectMayDecide(employee, request.id, false);
    await openToUnit();
    await expectMayDecide(employee, request.id, false);
    await expectMayDecide(colleague, request.id, true);
  });

  it('never covers a loan of oneself, though whoever asked for it sees who decides', async () => {
    await setAutoApprove('Loan.Request', false);
    const date = nextDate();
    const loan = await services.loans.create({
      userId: employee,
      fromOrgUnitId: unit,
      toOrgUnitId: otherUnit,
      startDate: date,
      endDate: date,
      requestedBy: standIn,
    });
    const [[step]] = await admin.query<mysql.RowDataPacket[]>(
      'SELECT id, assigned_to_user_id AS assignee FROM pending_approvals WHERE employee_loan_id = ?',
      [loan.id]
    );
    expect(step.assignee).toBe(manager);
    expect((await services.decisions.getDecisionChain(step.id, standIn)).pendingApprovalId).toBe(step.id);

    await openToUnit();
    await admin.query(
      `INSERT INTO delegations (delegator_id, delegatee_id, permission_codes, starts_at, expires_at)
       VALUES (?, ?, '["loan.approve"]', NOW() - INTERVAL 1 HOUR, NOW() + INTERVAL 1 HOUR)`,
      [manager, employee]
    );
    for (const party of [employee, standIn]) {
      await expect(services.decide(step.id, party, 'approved')).rejects.toMatchObject({ status: 403 });
    }
    expect(await services.decide(step.id, colleague, 'approved')).toMatchObject({ status: 'approved' });
  });

  it('never covers a policy exception for oneself, filed by someone else', async () => {
    await setAutoApprove('Policy.Exception', false);
    const file = Object.fromEntries(requestTypes)['Policy.Exception'];
    await file(); // for the colleague
    await openToUnit();
    expect(await services.inbox.countForUser(colleague)).toBe(0);
    expect(await services.inbox.countForUser(employee)).toBe(1);
  });

  it('works on a pool of one connection', async () => {
    await setApprovers(manager, colleague);
    const request = await fileTimeOff(nextDate(), employee);
    await delegate(standIn, unit);
    await narrow.timeOff.approve(request.id, standIn);
    expect((await stepsOf(request.id)).map((step) => step.status)).toEqual(['approved', 'pending']);
  });
});

describe('cancelling a request', () => {
  const cancel: Record<string, (id: number) => Promise<{ status: string }>> = {
    'TimeOff.Request': (id) => services.timeOff.cancel(id, manager),
    'Loan.Request': (id) => services.loans.cancel(id, manager),
    'Policy.Exception': (id) => services.exceptions.cancel(id, manager),
    'ShiftSwap.Request': (id) => services.swaps.cancel(id, manager),
  };

  it.each(requestTypes)('%s: takes it out of the approver\'s inbox', async (changeType, file) => {
    await setApprovers(manager);
    await setAutoApprove(changeType, false);
    const { id } = await file();
    expect(await services.inbox.countForUser(manager)).toBe(1);
    expect((await cancel[changeType](id)).status).toBe('cancelled');
    expect(await services.inbox.countForUser(manager)).toBe(0);
    expect((await services.inbox.listForUser(manager)).map((item) => item.status)).toEqual(['skipped']);
  });

  it('leaves the step open when someone else tries', async () => {
    await setApprovers(manager);
    const request = await fileTimeOff(nextDate(), employee);
    await expect(services.timeOff.cancel(request.id, colleague)).rejects.toThrow(/Forbidden/);
    expect(await stepsOf(request.id)).toEqual([expect.objectContaining({ status: 'pending' })]);
  });

  it('leaves no step open when a step is approved at the same moment', async () => {
    await setApprovers(manager, colleague);
    const request = await fileTimeOff(nextDate(), employee);
    const [approved, cancelled] = await Promise.allSettled([
      services.timeOff.approve(request.id, manager),
      services.timeOff.cancel(request.id, employee),
    ]);
    // Approving the first step leaves the request pending, so cancelling always succeeds.
    expect(cancelled.status).toBe('fulfilled');
    expect((await stepsOf(request.id)).map((step) => step.status)).toEqual(
      approved.status === 'fulfilled' ? ['approved', 'skipped'] : ['skipped']
    );
  });
});

describe('an approved absence', () => {
  const statusOf = async (assignmentId: number) => {
    const [[row]] = await admin.query<mysql.RowDataPacket[]>('SELECT status, shift_id FROM shift_assignments WHERE id = ?', [assignmentId]);
    return row;
  };
  const sickCall = (date: string) =>
    services.timeOff.record({ userId: employee, startDate: date, endDate: date, type: 'sick' }, manager);

  it.each([
    ['recorded by a planner', sickCall],
    [
      'approved from a request',
      async (date: string) => {
        await setApprovers(manager);
        return services.timeOff.approve((await fileTimeOff(date, employee)).id, manager);
      },
    ],
  ])('%s opens the shifts it covers and says which', async (_how, approve) => {
    await admin.query('DELETE FROM notifications');
    const date = nextDate();
    const [covered, other] = [await makeAssignment(employee, date), await makeAssignment(employee)];

    const absence = await approve(date);

    const { status, shift_id: shiftId } = await statusOf(covered);
    expect(status).toBe('cancelled');
    expect((await statusOf(other)).status).toBe('confirmed');
    expect(absence).toMatchObject({ status: 'approved', reviewerId: manager });
    expect(absence.uncoveredShifts).toEqual([
      { shiftId, date, startTime: '09:00:00', endTime: '17:00:00', departmentName: 'Dept' },
    ]);
    const [notices] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id, body, link FROM notifications WHERE type = 'shift.uncovered'`
    );
    expect(notices).toEqual([
      { user_id: manager, body: expect.stringContaining(`${date} 09:00-17:00 Dept`), link: `/shifts?staff=${shiftId}` },
    ]);
  });

  it('of some hours opens only the shifts it overlaps', async () => {
    await setApprovers(manager);
    const date = nextDate();
    const morning = await makeAssignment(employee, date, '06:00', '10:00');
    const afternoon = await makeAssignment(employee, date, '12:00', '16:00');
    const night = await makeAssignment(employee, date, '22:00', '06:00');
    const request = await services.timeOff.create({
      userId: employee, startDate: date, endDate: date, startTime: '08:00', endTime: '12:00',
    });

    const absence = await services.timeOff.approve(request.id, manager);

    expect(absence.uncoveredShifts!.map((s) => s.startTime)).toEqual(['06:00:00']);
    expect(await Promise.all([morning, afternoon, night].map(async (id) => (await statusOf(id)).status)))
      .toEqual(['cancelled', 'confirmed', 'confirmed']);
  });

  it('takes the person off the on-call periods it overlaps only', async () => {
    const [date, otherDate] = [nextDate(), nextDate()];
    const onCall = async (on: string) => {
      const period = await insert(
        `INSERT INTO on_call_periods (department_id, date, start_time, end_time) VALUES (?, ?, '20:00:00', '08:00:00')`,
        [department, on]
      );
      await insert('INSERT INTO on_call_assignments (period_id, user_id) VALUES (?, ?)', [period, employee]);
      return period;
    };
    await onCall(date);
    const kept = await onCall(otherDate);
    await admin.query('DELETE FROM notifications');

    await sickCall(date);
    await services.timeOff.record(
      { userId: employee, startDate: otherDate, endDate: otherDate, startTime: '08:00', endTime: '12:00', type: 'sick' },
      manager
    );

    const [left] = await admin.query<mysql.RowDataPacket[]>('SELECT period_id FROM on_call_assignments WHERE user_id = ?', [employee]);
    expect(left).toEqual([{ period_id: kept }]);
    const [notices] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id, body FROM notifications WHERE type LIKE 'on_call.%' ORDER BY id`
    );
    expect(notices).toEqual([
      { user_id: manager, body: `employee Itest is absent and no longer on call: ${date} 20:00–08:00 Dept.` },
      { user_id: employee, body: `No longer assigned to you: on call ${date} 20:00–08:00.` },
    ]);
  });

  it('leaves worked shifts alone', async () => {
    const worked = await makeAssignment(employee, '2020-01-06');
    expect((await sickCall('2020-01-06')).uncoveredShifts).toEqual([]);
    expect((await statusOf(worked)).status).toBe('confirmed');
  });

  it('counts once when two requests for the same days are approved together', async () => {
    await setApprovers(manager);
    const date = nextDate();
    const requests = [await fileTimeOff(date, employee), await fileTimeOff(date, employee)];
    const outcomes = await Promise.allSettled(requests.map(({ id }) => services.timeOff.approve(id, manager)));
    expect(outcomes).toContainEqual({ status: 'fulfilled', value: expect.objectContaining({ status: 'approved' }) });
    expect(outcomes).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ status: 409 }) });
  });

  it('is recorded once when two planners record it together', async () => {
    const date = nextDate();
    const results = await Promise.allSettled([sickCall(date), sickCall(date)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await services.timeOff.list({ userId: employee, rangeStart: date, rangeEnd: date })).toHaveLength(1);
  });
});

describe('the leave of a pending vacation request', () => {
  const leaveOf = async (id: number) =>
    (await services.timeOff.list({ userId: employee, callerId: manager })).find((r) => r.id === id)?.leave;

  afterAll(() => admin.query('UPDATE org_units SET parent_id = NULL WHERE id = ?', [unit]));

  it('counts the days without the public holidays of the unit and the units above it', async () => {
    const hospital = await insert(`INSERT INTO org_units (name, is_active) VALUES ('Hospital', 1)`);
    await admin.query('UPDATE org_units SET parent_id = ? WHERE id = ?', [hospital, unit]);
    await services.leave.addHoliday(hospital, '2036-05-01', 'Labour Day');
    await services.leave.addHoliday(unit, '2036-05-02', 'Patron saint');
    await services.leave.addHoliday(otherUnit, '2036-05-03', 'Elsewhere');
    expect((await services.leave.holidays(unit)).map((h) => [h.orgUnitName, h.date])).toEqual([
      ['Unit', '2036-05-02'],
      ['Hospital', '2036-05-01'],
    ]);
    await services.leave.setEntitlement(employee, { year: 2035, days: 20 });
    await services.leave.setEntitlement(employee, { year: 2035, days: 25.5 });

    for (const absence of [
      { startDate: '2036-03-03', endDate: '2036-03-04' },
      { startDate: '2036-03-06', endDate: '2036-03-06', startTime: '08:00', endTime: '12:00' },
      { startDate: '2036-03-10', endDate: '2036-03-12', type: 'sick' as const },
    ]) {
      await services.timeOff.record({ userId: employee, ...absence }, manager);
    }
    await setApprovers(manager);
    const request = await services.timeOff.create({ userId: employee, startDate: '2036-04-30', endDate: '2036-05-05' });

    expect(await leaveOf(request.id)).toEqual([{ year: 2036, entitlement: 25.5, taken: 2.5, requested: 4 }]);
  });

  it('refuses a second holiday of a unit on the same date', async () => {
    await services.leave.addHoliday(unit, '2036-12-25', 'Christmas');
    await expect(services.leave.addHoliday(unit, '2036-12-25', 'Again')).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });
});

describe('the notice to the approver', () => {
  /** Who was told since the last test, in order. */
  const told = async () => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT user_id, title, body, link FROM notifications WHERE type = 'approval.requested' ORDER BY id`
    );
    return rows;
  };

  beforeEach(() => admin.query('DELETE FROM notifications'));

  it('goes once to the approver of each step', async () => {
    await setApprovers(colleague, manager);
    const date = nextDate();
    const request = await fileTimeOff(date, employee);
    const notice = {
      title: 'Approval requested',
      body: `Waiting for your decision: employee Itest asks for time off (vacation) from ${date} to ${date}.`,
      link: '/approvals/pending',
    };
    expect(await told()).toEqual([{ user_id: colleague, ...notice }]);
    await services.timeOff.approve(request.id, colleague);
    expect(await told()).toEqual([{ user_id: colleague, ...notice }, { user_id: manager, ...notice }]);
  });

  it.each(requestTypes)('%s: never goes to the requester', async (changeType, file) => {
    await setApprovers(manager);
    await setAutoApprove(changeType, false);
    await file();
    expect(await told()).toEqual([]);
  });

  it('goes to the person an overdue step is handed to', async () => {
    await setApprovers(colleague);
    await admin.query('UPDATE approval_steps SET escalate_after_hours = 1');
    await fileTimeOff(nextDate(), employee);
    await admin.query('UPDATE pending_approvals SET created_at = NOW() - INTERVAL 2 DAY');
    await services.decisions.processEscalations();
    expect((await told()).map((notice) => notice.user_id)).toEqual([colleague, manager]);
  });

  it('goes to the person the head of a unit hands the decision to', async () => {
    await setApprovers(manager);
    const request = await fileTimeOff(nextDate(), employee);
    await admin.query('UPDATE pending_approvals SET assigned_to_org_unit_id = ?', [unit]);
    const [step] = await stepsOf(request.id);
    await services.decisions.delegateToPerson(step.id, manager, colleague);
    expect((await told()).map((notice) => notice.user_id)).toEqual([manager, colleague]);
  });

  it('is not sent when the decision that opens the next step fails', async () => {
    await setApprovers(colleague, null);
    const request = await fileTimeOff(nextDate(), employee);
    await expect(services.timeOff.approve(request.id, colleague)).rejects.toThrow(/next step/);
    expect(await told()).toHaveLength(1);
  });
});

describe('what a request is about', () => {
  it('is said in names, in the inbox, for every kind of request', async () => {
    await setApprovers(manager);
    for (const [changeType, file] of requestTypes) {
      await setAutoApprove(changeType, false);
      await file();
    }

    const items = await services.inbox.listForUser(manager, 'pending');

    const day = '\\d{4}-\\d{2}-\\d{2}';
    const shift = `${day} 09:00-17:00 Dept`;
    const said = Object.fromEntries(items.map((item) => [item.changeType, item.description]));
    expect(said).toEqual({
      'TimeOff.Request': expect.stringMatching(`^manager Itest asks for time off \\(vacation\\) from ${day} to ${day}$`),
      'Loan.Request': expect.stringMatching(`^Unit lends colleague Itest to Other from ${day} to ${day}$`),
      'Policy.Exception': expect.stringMatching('^manager Itest asks for an exception to the policy ".+" for colleague Itest'),
      'ShiftSwap.Request': expect.stringMatching(
        `^manager Itest gives ${shift} to colleague Itest and takes ${shift}$`
      ),
    });
  });

  it('names the shift of a policy exception, and nothing an old row does not have', async () => {
    const { describeRequests } = require('../../services/requestDescriptions');
    const date = nextDate();
    const assignment = await makeAssignment(employee, date);
    const fileException = (person: number | null) =>
      insert(
        `INSERT INTO policy_exception_requests (policy_id, target_type, target_id, user_id, requested_by_user_id)
         SELECT ?, 'shift_assignment', shift_id, ?, ? FROM shift_assignments WHERE id = ?`,
        [policy, person, manager, assignment]
      );
    const asked = 'manager Itest asks for an exception to the policy "manual assignment locked"';

    const [named, old] = [await fileException(employee), await fileException(null)];

    expect(await describeRequests(admin, [{ policyExceptionId: old }, { policyExceptionId: named }])).toEqual([
      `${asked} on ${date} 09:00-17:00 Dept`,
      `${asked} for employee Itest on ${date} 09:00-17:00 Dept`,
    ]);
  });
});

describe('changing a workflow that has requests (#901)', () => {
  const by = (stepOrder: number, approverUserId: number) => ({ stepOrder, approverScope: 'company_user' as const, approverUserId });
  const fileException = async () =>
    services.exceptions.create({
      policyId: policy,
      shiftId: await makeShift(),
      userId: colleague,
      requestedByUserId: employee,
    });
  const exceptionStatus = async (id: number) => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT status FROM policy_exception_requests WHERE id = ?', [id]);
    return rows[0].status;
  };
  const decideException = async (id: number) => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT id FROM pending_approvals WHERE policy_exception_id = ? AND status = 'pending'`,
      [id]
    );
    await services.decide(rows[0].id, manager, 'approved');
  };

  it('lets an open request finish on its own steps, and gives the new ones to the next request', async () => {
    await setApprovers(colleague, manager);
    const open = await fileTimeOff(nextDate(), employee);
    const { id } = (await services.workflows.getWorkflowByChangeType('TimeOff.Request'))!;

    // Twice: the request must not lose its steps to the second change either.
    await services.workflows.updateWorkflow(id, { steps: [by(1, manager)] });
    const changed = await services.workflows.updateWorkflow(id, { steps: [by(1, standIn), by(2, colleague)] });
    expect(changed).toMatchObject({ id, steps: [by(1, standIn), by(2, colleague)] });

    expect((await services.timeOff.approve(open.id, colleague)).status).toBe('pending');
    expect((await services.timeOff.approve(open.id, manager)).status).toBe('approved');
    expect(await stepsOf(open.id)).toEqual([
      expect.objectContaining({ status: 'approved', assignee: colleague }),
      expect.objectContaining({ status: 'approved', assignee: manager }),
    ]);

    const next = await fileTimeOff(nextDate(), employee);
    await services.timeOff.approve(next.id, standIn);
    expect(await stepsOf(next.id)).toEqual([
      expect.objectContaining({ status: 'approved', assignee: standIn }),
      expect.objectContaining({ status: 'pending', assignee: colleague }),
    ]);
  });

  it('escalates an open request by the deadline it was filed under', async () => {
    await setApprovers(colleague);
    await admin.query('UPDATE approval_steps SET escalate_after_hours = 1');
    const open = await fileTimeOff(nextDate(), employee);
    const { id } = (await services.workflows.getWorkflowByChangeType('TimeOff.Request'))!;
    await services.workflows.updateWorkflow(id, { steps: [by(1, standIn)] });
    await admin.query('UPDATE pending_approvals SET created_at = NOW() - INTERVAL 2 HOUR WHERE time_off_request_id = ?', [open.id]);

    await services.decisions.processEscalations();
    expect(await stepsOf(open.id)).toEqual([
      expect.objectContaining({ status: 'escalated', assignee: colleague }),
      expect.objectContaining({ status: 'pending', assignee: manager }),
    ]);
  });

  it('refuses new absences and swaps while their type has no workflow, and keeps a claimed offer open', async () => {
    const swap = await askColleague();
    const offer = await services.offers.createOpenOffer(manager, await makeAssignment(manager));
    const offered = await makeAssignment(colleague);
    const [timeOff, swaps] = await Promise.all([
      services.workflows.getWorkflowByChangeType('TimeOff.Request'),
      services.workflows.getWorkflowByChangeType('ShiftSwap.Request'),
    ]);
    const refused = { status: 409, message: expect.stringContaining('No approval workflow configured') };
    await services.workflows.deleteWorkflow(timeOff!.id);
    await services.workflows.deleteWorkflow(swaps!.id);

    await expect(fileTimeOff()).rejects.toMatchObject(refused);
    await expect(askColleague()).rejects.toMatchObject(refused);
    await expect(services.swaps.respondAsTarget(swap.id, colleague, true)).rejects.toMatchObject(refused);
    await expect(services.offers.claimOpenOffer(offer.id, colleague, offered, [unit])).rejects.toMatchObject(refused);

    await services.workflows.createWorkflow({ changeType: 'TimeOff.Request', steps: timeOff!.steps });
    await services.workflows.createWorkflow({ changeType: 'ShiftSwap.Request', steps: swaps!.steps });
    await services.swaps.respondAsTarget(swap.id, colleague, true);
    expect((await services.offers.claimOpenOffer(offer.id, colleague, offered, [unit])).id).toBeGreaterThan(swap.id);
  });

  it('can be deleted and created again; the open request is still decided and the decided one stays', async () => {
    const before = (await services.workflows.getWorkflowByChangeType('Policy.Exception'))!;
    const decided = await fileException();
    await decideException(decided.id);
    const open = await fileException();

    await services.workflows.deleteWorkflow(before.id);
    expect((await services.workflows.listWorkflows()).map((w) => w.changeType)).toEqual([
      'Loan.Request',
      'ShiftSwap.Request',
      'TimeOff.Request',
    ]);
    await expect(fileException()).rejects.toMatchObject({ status: 409 });
    await expect(services.workflows.deleteWorkflow(before.id)).rejects.toMatchObject({ status: 404 });
    await expect(services.workflows.updateWorkflow(before.id, { steps: before.steps })).rejects.toMatchObject({ status: 404 });

    const created = await services.workflows.createWorkflow({ changeType: 'Policy.Exception', steps: before.steps });
    expect(created.id).not.toBe(before.id);
    await decideException(open.id);
    expect(await exceptionStatus(open.id)).toBe('approved');
    expect(await exceptionStatus(decided.id)).toBe('approved');
    expect((await fileException()).status).toBe('pending');
  });
});

/**
 * Last in this file, because it replaces the steps of every workflow. The
 * manager files each request, and people of a unit they do not belong to decide.
 */
describe.each(['department', 'role'])('a responsibility rule on a %s (#1279)', (subjectType) => {
  const permission = 'timeoff.approve';
  let responsible: number;

  /** Every workflow gets the steps given, in this order. */
  const setSteps = async (...scopes: Array<'responsibility_rule' | 'company_user'>) => {
    await admin.query('DELETE FROM decision_reassignments; DELETE FROM pending_approvals; DELETE FROM approval_steps');
    for (const [index, scope] of scopes.entries()) {
      await admin.query(
        `INSERT INTO approval_steps (workflow_id, step_order, approver_scope, approver_permission_code, approver_user_id)
         SELECT id, ?, ?, ?, ? FROM approval_workflows`,
        [index + 1, scope, scope === 'responsibility_rule' ? permission : null, scope === 'company_user' ? employee : null]
      );
    }
  };

  /** The newest open step of any request. */
  const openStep = async () => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      `SELECT id, assigned_to_user_id AS assignee FROM pending_approvals WHERE status = 'pending' ORDER BY id DESC LIMIT 1`
    );
    return rows[0];
  };

  const namedOnThePage = async (changeType: string, stepOrder: number) => {
    const { approvals } = (await services.authority.getAuthorityProfile(manager))!;
    return approvals.find((w) => w.changeType === changeType)!.steps.find((s) => s.stepOrder === stepOrder)!.approver?.id;
  };

  const allRequests: typeof requestTypes = [
    ...requestTypes,
    [
      'ShiftSwap.Request',
      async () => {
        const offer = await services.offers.createOpenOffer(manager, await makeAssignment(manager));
        return services.offers.claimOpenOffer(offer.id, colleague, await makeAssignment(colleague), [unit]);
      },
    ],
  ];

  beforeAll(async () => {
    responsible = await makeUser(`responsible-${subjectType}`);
    const second = await makeUser(`second-${subjectType}`);
    const office = await insert(`INSERT INTO org_units (name, is_active) VALUES (?, 1)`, [`Office ${subjectType}`]);
    await admin.query('INSERT INTO user_org_units (user_id, org_unit_id, is_primary) VALUES (?, ?, 1), (?, ?, 1)', [
      second, office, responsible, office,
    ]);
    await admin.query('INSERT IGNORE INTO user_departments (user_id, department_id) VALUES (?, ?)', [manager, department]);
    const [[managerRole]] = await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM roles WHERE name = 'Manager'`);
    await admin.query('DELETE FROM responsibility_rules');
    await insert(
      `INSERT INTO responsibility_rules (subject_type, subject_id, permission_code, responsible_org_unit_id) VALUES (?, ?, ?, ?)`,
      [subjectType, subjectType === 'role' ? managerRole.id : department, permission, office]
    );
  });

  it.each(allRequests)('%s: reaches the person the page names', async (changeType, file) => {
    await setSteps('responsibility_rule');
    await file();
    expect((await openStep()).assignee).toBe(responsible);
    expect(await namedOnThePage(changeType, 1)).toBe(responsible);
  });

  it.each(allRequests)('%s: reaches them after another approver too', async (changeType, file) => {
    await setSteps('company_user', 'responsibility_rule');
    await file();
    await services.decide((await openStep()).id, employee, 'approved');
    expect((await openStep()).assignee).toBe(responsible);
    expect(await namedOnThePage(changeType, 2)).toBe(responsible);
  });

  it('asks the people of the rule about the group before those of a rule about everyone', async () => {
    await setSteps('responsibility_rule');
    await insert(`INSERT INTO responsibility_rules (subject_type, permission_code, responsible_org_unit_id) VALUES ('all', ?, ?)`, [
      permission,
      unit,
    ]);
    await fileTimeOff();
    expect((await openStep()).assignee).toBe(responsible);
  });

  it('is refused, and named for nobody, once the rule is off', async () => {
    await setSteps('responsibility_rule');
    await admin.query('UPDATE responsibility_rules SET is_active = 0');
    await expect(fileTimeOff()).rejects.toMatchObject({ status: 409 });
    expect(await namedOnThePage('TimeOff.Request', 1)).toBeUndefined();
  });

  it('offers for a rule only what a step looks rules up by', async () => {
    const { ResponsibilityRuleService } = require('../../services/ResponsibilityRuleService');
    const codes = async () => (await new ResponsibilityRuleService(admin).getOptions()).permissionCodes;
    await setSteps('responsibility_rule');
    expect(await codes()).toEqual([permission]);
    for (const { id } of await services.workflows.listWorkflows()) {
      await services.workflows.updateWorkflow(id, { steps: [{ stepOrder: 1, approverScope: 'company_user', approverUserId: employee }] });
    }
    expect(await codes()).toEqual([]);
  });
});
