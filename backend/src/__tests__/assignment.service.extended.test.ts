/**
 * Extended AssignmentService coverage targeting:
 *   - createAssignment: the locks, and each refusal as the error clients read
 *   - getAllAssignments / getAssignmentById row mapping
 *   - statistics math
 *   - bulk create branches (array vs shiftId+userIds)
 *   - update / decline / complete and read paths
 *
 * @author Luca Ostinelli
 */

import { AssignmentService } from '../services/AssignmentService';
import { LACKS_POLICY_SKILL_SQL, LACKS_REQUIRED_SKILL_SQL } from '../services/requiredSkills';
import { AssignmentRuleViolationError } from '../errors';

// The refusal of an archived schedule is archivedSchedules.test.ts's subject.
jest.mock('../services/archivedSchedules', () => ({ lockOpenShifts: jest.fn() }));

// Who is told about a change is shiftNotices.test.ts's subject; here the change just runs.
jest.mock('../services/shiftNotices', () => ({
  withShiftNotices: (_pool: unknown, _conn: unknown, _shiftIds: unknown, _actorId: unknown, change: () => unknown) => change(),
  noticeDeclined: async () => undefined,
  noticeTaken: jest.fn(),
}));

// What fits a person is placement.test.ts's subject; here the check is told what to answer.
jest.mock('../services/placement', () => ({ lockPersons: jest.fn(), findUnplaceable: jest.fn() }));

jest.mock('../services/ComplianceEngine', () => ({
  __esModule: true,
  recordComplianceViolations: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/PolicyValidator', () => ({
  __esModule: true,
  PolicyValidator: jest.fn().mockImplementation(() => ({
    validateAssignment: jest.fn().mockResolvedValue({ ok: true, violations: [] }),
  })),
}));

import { recordComplianceViolations } from '../services/ComplianceEngine';
import { findUnplaceable, lockPersons } from '../services/placement';
import { lockOpenShifts } from '../services/archivedSchedules';
import { PolicyValidator } from '../services/PolicyValidator';
import { noticeTaken } from '../services/shiftNotices';

type Tuple = [unknown, unknown];

const assignmentRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  shift_id: 10,
  user_id: 7,
  status: 'pending',
  notes: null,
  assigned_at: 't',
  confirmed_at: null,
  first_name: 'A',
  last_name: 'B',
  email: 'a@b',
  date: '2026-05-01',
  start_time: '08:00',
  end_time: '16:00',
  department_id: 1,
  schedule_id: 9,
  department_name: 'Dept',
  ...overrides,
});

const shiftRow = (overrides: Record<string, unknown> = {}) => ({
  id: 10,
  date: '2026-05-01',
  start_time: '08:00',
  end_time: '16:00',
  department_id: 1,
  max_staff: 5,
  current_assignments: 0,
  ...overrides,
});

const makePool = () => {
  const execute = jest.fn();
  const conn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
  };
  const getConnection = jest.fn().mockResolvedValue(conn);
  return { pool: { execute, getConnection } as never, execute, conn };
};

beforeEach(() => {
  jest.clearAllMocks();
  (findUnplaceable as jest.Mock).mockResolvedValue([]);
  (PolicyValidator as jest.Mock).mockImplementation(() => ({
    validateAssignment: jest.fn().mockResolvedValue({ ok: true, violations: [] }),
  }));
});

/**
 * An assignment added to an ALREADY PUBLISHED schedule is a commitment the
 * moment it exists: publishing is what tells people, and adding someone to a
 * live schedule tells them too. Leaving it unpinned would let the next
 * re-solve move them freely — the same hole publishing itself had, where the
 * pin column existed and nothing ever wrote it.
 */
describe('AssignmentService.createAssignment pinning', () => {
  it('derives is_pinned from the schedule status inside the INSERT', async () => {
    const { pool, execute, conn } = makePool();
    conn.execute.mockResolvedValueOnce([{ insertId: 55 }, null] as Tuple);
    execute.mockResolvedValueOnce([[assignmentRow({ id: 55 })], null] as Tuple);

    await new AssignmentService(pool).createAssignment({ shiftId: 10, userId: 7 });

    const [sql, params] = conn.execute.mock.calls[0];
    // Computed in SQL rather than read first and passed in: an extra
    // round-trip inside an open transaction buys nothing, and a schedule
    // published between the read and the write would produce an unpinned
    // commitment.
    expect(sql).toContain("sc.status = 'published'");
    expect(params).toEqual([10, 7, 'pending', null, 10]);
  });
});

describe('AssignmentService.createAssignment for someone taking an open shift', () => {
  const take = (stillShort = true) => {
    const { pool, execute, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([stillShort ? [{ 1: 1 }] : [], null] as Tuple)
      .mockResolvedValueOnce([{ insertId: 55, affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[assignmentRow({ id: 55, status: 'confirmed' })], null] as Tuple);
    execute.mockResolvedValueOnce([[assignmentRow({ id: 55, status: 'confirmed' })], null] as Tuple).mockResolvedValue([[], null]);
    const result = new AssignmentService(pool).createAssignment({ shiftId: 10, userId: 7, actorId: 7 }, true);
    return { result, conn };
  };

  it('confirms it and tells the manager before the commit', async () => {
    const { result, conn } = take();
    expect((await result).status).toBe('confirmed');
    expect(conn.execute.mock.calls[1][1]).toEqual([10, 7, 'confirmed', null, 10]);
    expect(noticeTaken).toHaveBeenCalledWith(expect.anything(), conn, expect.objectContaining({ id: 55 }), 7);
    expect((noticeTaken as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(conn.commit.mock.invocationCallOrder[0]);
  });

  it('takes it back when the manager cannot be told', async () => {
    (noticeTaken as jest.Mock).mockRejectedValueOnce(new Error('boom'));
    const { result, conn } = take();
    await expect(result).rejects.toThrow('boom');
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  // Asked before the locks, it could miss the person who took the last place while this one waited.
  it('refuses a shift that no longer needs people, asking once both rows are locked', async () => {
    const { result, conn } = take(false);
    await expect(result).rejects.toThrow('This shift no longer needs people');
    expect(conn.execute.mock.calls[0][0]).toContain("s.status <> 'cancelled'");
    const lastLock = (lockPersons as jest.Mock).mock.invocationCallOrder[0];
    expect((lockOpenShifts as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(lastLock);
    expect(conn.execute.mock.invocationCallOrder[0]).toBeGreaterThan(lastLock);
    expect(findUnplaceable).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('AssignmentService.createAssignment guards', () => {
  const refusal = (...violations: object[]) => ({ userId: 7, shiftId: 10, message: 'Ann Lee cannot take the shift: why', violations });
  const book = (pool: never) => new AssignmentService(pool).createAssignment({ shiftId: 10, userId: 7 });

  it.each([
    ['SHIFT_GONE', 404, 'NOT_FOUND', 'Shift not found'],
    ['NOT_ACTIVE', 404, 'NOT_FOUND', 'User not found or inactive'],
    ['ALREADY_ASSIGNED', 409, 'CONFLICT', 'Ann Lee cannot take the shift: why'],
    ['SHIFT_FULL', 409, 'CONFLICT', 'Ann Lee cannot take the shift: why'],
    ['ABSENT', 409, 'CONFLICT', 'Ann Lee cannot take the shift: why'],
    ['MISSING_SKILL', 409, 'CONFLICT', 'Ann Lee cannot take the shift: why'],
    ['SKILL_POLICY', 409, 'POLICY_SKILL_REQUIRED', 'Policy violation: Ann Lee cannot take the shift: why'],
    ['OVERLAP', 409, 'CONFLICT', 'Ann Lee cannot take the shift: why'],
  ])('refuses %s with %i, and records no rule violation', async (code, status, errorCode, message) => {
    const weekly = { code: 'MAX_WEEKLY_HOURS', message: 'Too many hours', details: {} };
    (findUnplaceable as jest.Mock).mockResolvedValueOnce([refusal({ code, message: 'why' }, weekly)]);
    const { pool, conn } = makePool();
    await expect(book(pool)).rejects.toMatchObject({ status, code: errorCode, message });
    expect(conn.rollback).toHaveBeenCalled();
    expect(recordComplianceViolations).not.toHaveBeenCalled();
  });

  // #829: a lock taken after the first plain read would come too late.
  it('locks the shift, then the person, then checks, all on the transaction', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([{ insertId: 42 }, null]);
    execute.mockResolvedValueOnce([[assignmentRow({ id: 42 })], null]);
    await book(pool);
    expect(lockOpenShifts).toHaveBeenCalledWith(conn, [10]);
    expect(lockPersons).toHaveBeenCalledWith(conn, [7]);
    expect(findUnplaceable).toHaveBeenCalledWith(conn, [{ shiftId: 10, userId: 7 }]);
    const [shift, person, check] = [lockOpenShifts, lockPersons, findUnplaceable].map(
      (step) => (step as jest.Mock).mock.invocationCallOrder[0]
    );
    expect(shift).toBeLessThan(person);
    expect(person).toBeLessThan(check);
  });

  it('rolls back on compliance violation', async () => {
    const violations = [
      { code: 'MIN_REST_HOURS', message: 'Insufficient rest', details: {} },
      { code: 'MAX_WEEKLY_HOURS', message: 'Too many hours', details: {} },
    ];
    (findUnplaceable as jest.Mock).mockResolvedValueOnce([refusal(...violations)]);
    const { pool, conn } = makePool();
    // #830: a typed 409 naming the rule and carrying every violation.
    const failure = await book(pool).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AssignmentRuleViolationError);
    expect(failure).toMatchObject({
      status: 409,
      code: 'COMPLIANCE_MIN_REST_HOURS',
      message: 'Compliance violation: Insufficient rest',
      details: violations,
    });
    // Recorded only once the rollback has released the person's row: the insert
    // takes a foreign-key lock on it, and would wait for this very request.
    expect(recordComplianceViolations).toHaveBeenCalledWith(pool, 7, violations);
    expect((recordComplianceViolations as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      conn.rollback.mock.invocationCallOrder[0]
    );
  });

  it('rolls back on policy violation', async () => {
    (PolicyValidator as jest.Mock).mockImplementationOnce(() => ({
      validateAssignment: jest.fn().mockResolvedValue({
        ok: false,
        violations: [
          {
            policyKey: 'manual_assignment_locked',
            message: 'Locked',
            hasApprovedException: false,
          },
        ],
      }),
    }));
    const { pool, conn } = makePool();
    const svc = new AssignmentService(pool);
    const failure = await svc.createAssignment({ shiftId: 10, userId: 7 } as never).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AssignmentRuleViolationError);
    expect(failure).toMatchObject({
      status: 409,
      code: 'POLICY_MANUAL_ASSIGNMENT_LOCKED',
      message: 'Policy violation: Locked',
      details: [expect.objectContaining({ policyKey: 'manual_assignment_locked' })],
    });
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('runs the whole booking again when it loses a deadlock', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockRejectedValueOnce(Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 }))
      .mockResolvedValueOnce([{ insertId: 42 }, null]);
    execute.mockResolvedValueOnce([[assignmentRow({ id: 42 })], null]);

    const created = await new AssignmentService(pool).createAssignment({ shiftId: 10, userId: 7 } as never);

    expect(created.id).toBe(42);
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });

  it('inserts and returns assignment on success', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([{ insertId: 42 }, null]);
    execute.mockResolvedValueOnce([[assignmentRow({ id: 42 })], null]); // getAssignmentById
    const svc = new AssignmentService(pool);
    const r = await svc.createAssignment({ shiftId: 10, userId: 7 } as never);
    expect(r.id).toBe(42);
    expect(conn.commit).toHaveBeenCalled();
  });

  /** The check passes, and the insert is ignored because the person already has a row on the shift. */
  const rowExists = (reopened: { insertId?: number; affectedRows: number }) => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ insertId: 0, affectedRows: 0 }, null]) // INSERT IGNORE
      .mockResolvedValueOnce([reopened, null]); // UPDATE of the cancelled row
    execute.mockResolvedValueOnce([[assignmentRow({ id: 42 })], null]); // getAssignmentById
    return { svc: new AssignmentService(pool), conn, execute };
  };

  it('reopens the cancelled row of a person assigned again (#1169)', async () => {
    const { svc, conn, execute } = rowExists({ insertId: 42, affectedRows: 1 });
    await svc.createAssignment({ shiftId: 10, userId: 7, notes: 'back', actorId: 3 });
    expect(conn.execute.mock.calls[1][1]).toEqual(['pending', 3, 'back', 10, 7]);
    expect(execute.mock.calls[0][1]).toEqual([42]);
    expect(conn.commit).toHaveBeenCalled();
  });

  it('refuses a person who already completed the shift', async () => {
    const { svc, conn } = rowExists({ affectedRows: 0 });
    await expect(svc.createAssignment({ shiftId: 10, userId: 7 })).rejects.toThrow(
      'User has already completed this shift'
    );
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('AssignmentService read paths', () => {
  it('getAssignmentById maps the row', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[assignmentRow()], null] as Tuple);
    const svc = new AssignmentService(pool);
    const r = await svc.getAssignmentById(1);
    expect(r?.userName).toBe('A B');
  });

  it('getAssignmentById bubbles DB error', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new AssignmentService(pool);
    await expect(svc.getAssignmentById(1)).rejects.toThrow(/boom/);
  });

  it('getAllAssignments builds WHERE for every filter', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[assignmentRow()], null] as Tuple);
    const svc = new AssignmentService(pool);
    await svc.getAllAssignments({
      shiftId: 1,
      userId: 1,
      scheduleId: 1,
      departmentId: 1,
      status: 'pending',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });
    const sql = execute.mock.calls[0][0] as string;
    expect(sql).toMatch(/sa\.shift_id/);
    expect(sql).toMatch(/sa\.user_id/);
    expect(sql).toMatch(/s\.schedule_id/);
    expect(sql).toMatch(/s\.department_id/);
    expect(sql).toMatch(/sa\.status/);
    expect(sql).toMatch(/s\.date >= \?/);
    expect(sql).toMatch(/s\.date <= \?/);
  });

  it('getAllAssignments caps an unpaginated query and refuses on overflow', async () => {
    const { pool, execute } = makePool();
    const svc = new AssignmentService(pool);

    // The service fetches cap+1 rows precisely so it can tell "exactly full"
    // from "there is more"; returning cap+1 must be treated as overflow.
    const overflow = Array.from({ length: 5001 }, () => assignmentRow());
    execute.mockResolvedValueOnce([overflow, null] as Tuple);

    await expect(svc.getAllAssignments()).rejects.toThrow(/Too many assignments/);
    expect(execute.mock.calls[0][0] as string).toMatch(/LIMIT 5001/);
  });

  it('getAllAssignments returns an exactly-full unpaginated result without refusing', async () => {
    const { pool, execute } = makePool();
    const svc = new AssignmentService(pool);
    execute.mockResolvedValueOnce([Array.from({ length: 5000 }, () => assignmentRow()), null] as Tuple);
    expect((await svc.getAllAssignments()).length).toBe(5000);
  });

  it('getAllAssignments paginates with LIMIT/OFFSET and never refuses', async () => {
    const { pool, execute } = makePool();
    const svc = new AssignmentService(pool);
    execute.mockResolvedValueOnce([[assignmentRow()], null] as Tuple);

    await svc.getAllAssignments({ userId: 7 }, { limit: 25, offset: 50 });

    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    // Inlined, never bound: MySQL rejects a bound LIMIT/OFFSET under execute() (#824).
    expect(sql).toMatch(/LIMIT 25 OFFSET 50$/);
    expect(sql).not.toMatch(/LIMIT 5001/);
    expect(params).toEqual([7]);
  });

  it('countAssignments applies the same filters as the listing', async () => {
    const { pool, execute } = makePool();
    const svc = new AssignmentService(pool);
    execute.mockResolvedValueOnce([[{ total: 42 }], null] as Tuple);

    expect(await svc.countAssignments({ userId: 7, status: 'pending' })).toBe(42);

    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/COUNT\(\*\)/);
    expect(sql).toMatch(/sa\.user_id = \?/);
    expect(sql).toMatch(/sa\.status = \?/);
    expect(params).toEqual([7, 'pending']);
  });

  it('lacksSkill keeps only live assignments that the skill rules would refuse now (#1231)', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ total: 1 }], null] as Tuple);

    await new AssignmentService(pool).countAssignments({ scheduleId: 3, lacksSkill: 'true' });

    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("sa.status IN ('pending', 'confirmed')");
    expect(sql).toContain(`(${LACKS_REQUIRED_SKILL_SQL} OR ${LACKS_POLICY_SKILL_SQL})`);
    expect(params).toEqual([3]);
  });

  it('countAssignments returns 0 when the count row is missing and bubbles errors', async () => {
    const { pool, execute } = makePool();
    const svc = new AssignmentService(pool);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    expect(await svc.countAssignments()).toBe(0);

    execute.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.countAssignments()).rejects.toThrow(/boom/);
  });

  it('getAllAssignments propagates errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new AssignmentService(pool);
    await expect(svc.getAllAssignments({})).rejects.toThrow(/boom/);
  });

  it('getAssignmentsByUser/Shift/Department forward to getAllAssignments', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([[assignmentRow()], null] as Tuple);
    const svc = new AssignmentService(pool);
    expect((await svc.getAssignmentsByUser(7, { status: 'pending' })).length).toBe(1);
    expect((await svc.getAssignmentsByShift(10, 'pending')).length).toBe(1);
    expect((await svc.getAssignmentsByDepartment(1, 'pending')).length).toBe(1);
    expect((await svc.getAssignmentsByDepartment(1)).length).toBe(1);
  });

  it('getAssignmentsByDepartment bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('x'));
    const svc = new AssignmentService(pool);
    await expect(svc.getAssignmentsByDepartment(1)).rejects.toThrow(/x/);
  });
});

describe('AssignmentService.getAssignmentStatistics', () => {
  it('computes averages with non-zero employees', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [{ total: 10, unique_employees: 4, pending: 2, confirmed: 7, cancelled: 1 }],
      null,
    ] as Tuple);
    const svc = new AssignmentService(pool);
    const s = await svc.getAssignmentStatistics(1);
    expect(s.averageAssignmentsPerEmployee).toBe(2.5);
  });

  it('handles zero employees safely', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [{ total: 0, unique_employees: 0 }],
      null,
    ] as Tuple);
    const svc = new AssignmentService(pool);
    const s = await svc.getAssignmentStatistics(1);
    expect(s.averageAssignmentsPerEmployee).toBe(0);
  });

  it('bubbles DB errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new AssignmentService(pool);
    await expect(svc.getAssignmentStatistics(1)).rejects.toThrow(/boom/);
  });
});

describe('AssignmentService.bulkCreateAssignments', () => {
  it('returns empty when called with empty array', async () => {
    const { pool } = makePool();
    const svc = new AssignmentService(pool);
    expect(await svc.bulkCreateAssignments([])).toEqual([]);
  });

  it('continues past failed rows', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValue([[], null]); // make every internal createAssignment fail
    const svc = new AssignmentService(pool);
    const r = await svc.bulkCreateAssignments([
      { shiftId: 1, userId: 7 } as never,
      { shiftId: 1, userId: 8 } as never,
    ]);
    expect(r).toEqual([]);
  });

  it('returns empty when shiftId provided without userIds', async () => {
    const { pool } = makePool();
    const svc = new AssignmentService(pool);
    expect(await svc.bulkCreateAssignments(1 as unknown as number)).toEqual([]);
    expect(await svc.bulkCreateAssignments(1 as unknown as number, [])).toEqual([]);
  });

  it('processes shiftId + userIds path', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValue([[], null]);
    const svc = new AssignmentService(pool);
    const r = await svc.bulkCreateAssignments(1 as unknown as number, [7, 8]);
    expect(r).toEqual([]);
  });
});

describe('AssignmentService.updateAssignment', () => {
  it('throws when assignment missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new AssignmentService(pool);
    await expect(svc.updateAssignment(99, { notes: 'ok' })).rejects.toThrow(/not found/);
  });

  it('returns existing when no fields to update', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[assignmentRow()], null] as Tuple);
    const svc = new AssignmentService(pool);
    const r = await svc.updateAssignment(1, {});
    expect(r.id).toBe(1);
  });

  it('updates the notes and refreshes', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[assignmentRow()], null] as Tuple)          // getAssignmentById initial
      .mockResolvedValueOnce([[assignmentRow({ notes: 'ok' })], null] as Tuple); // getAssignmentById refresh
    const svc = new AssignmentService(pool);
    const r = await svc.updateAssignment(1, { notes: 'ok' });
    expect(conn.execute).toHaveBeenCalledWith(expect.stringContaining('SET notes = ?'), ['ok', 1]);
    expect(r.notes).toBe('ok');
  });

  it('throws when refresh returns null', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[assignmentRow()], null] as Tuple)  // getAssignmentById initial
      .mockResolvedValueOnce([[], null] as Tuple);                 // getAssignmentById refresh (null)
    const svc = new AssignmentService(pool);
    await expect(svc.updateAssignment(1, { notes: 'x' })).rejects.toThrow(/Failed to retrieve/);
  });
});

describe('AssignmentService.completeAssignment', () => {
  it('throws when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([[], null] as Tuple);
    const svc = new AssignmentService(pool);
    await expect(svc.completeAssignment(1)).rejects.toThrow(/not found/);
  });

  it('answers for an already completed one without a second audit row', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[assignmentRow({ status: 'completed' })], null] as Tuple);
    const svc = new AssignmentService(pool);
    const r = await svc.completeAssignment(1);
    expect(r.status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rejects non-confirmed', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([[assignmentRow({ status: 'pending' })], null] as Tuple);
    const svc = new AssignmentService(pool);
    await expect(svc.completeAssignment(1)).rejects.toThrow(/Cannot complete an assignment that is pending/);
  });

  it('completes confirmed assignment', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[assignmentRow({ status: 'confirmed' })], null] as Tuple) // service snapshot
      .mockResolvedValueOnce([[assignmentRow({ status: 'confirmed' })], null] as Tuple)
      .mockResolvedValueOnce([[assignmentRow({ status: 'completed' })], null] as Tuple);
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    const svc = new AssignmentService(pool);
    const r = await svc.completeAssignment(1);
    expect(r.status).toBe('completed');
  });

  it('does not overwrite a status that changed since it was read', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValue([[assignmentRow({ status: 'confirmed' })], null] as Tuple);
    conn.execute.mockResolvedValueOnce([{ affectedRows: 0 }, null]);
    const svc = new AssignmentService(pool);
    await expect(svc.completeAssignment(1)).rejects.toThrow(/no longer confirmed/);
    expect(conn.execute.mock.calls[0]).toEqual([
      expect.stringContaining('WHERE id = ? AND status = ?'),
      ['completed', 1, 'confirmed'],
    ]);
  });
});

describe('AssignmentService.declineAssignment', () => {
  it('cancels the assignment', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute
      .mockResolvedValueOnce([[assignmentRow()], null] as Tuple)
      .mockResolvedValueOnce([[assignmentRow({ status: 'cancelled' })], null] as Tuple);
    const svc = new AssignmentService(pool);
    const r = await svc.declineAssignment(1);
    expect(r.status).toBe('cancelled');
  });
});

describe('AssignmentService.getAvailableEmployeesForShift', () => {
  it('throws when shift missing', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    const svc = new AssignmentService(pool);
    await expect(svc.getAvailableEmployeesForShift(1)).rejects.toThrow(/Shift not found/);
  });

  it('lists the people the assignment check accepts first, then the others with the reason', async () => {
    const { pool, conn } = makePool();
    const people = [7, 8, 9].map((userId) => ({ userId, firstName: 'A', lastName: `B${userId}`, email: 'a@b' }));
    conn.execute.mockResolvedValueOnce([[shiftRow()], null]).mockResolvedValueOnce([people, null]);
    (findUnplaceable as jest.Mock).mockResolvedValueOnce([
      {
        userId: 7,
        shiftId: 1,
        message: 'A B7 cannot take the shift: they are absent at that time',
        violations: [
          { code: 'ABSENT', message: 'they are absent at that time' },
          { code: 'MAX_WEEKLY_HOURS', message: 'too many hours' },
        ],
      },
    ]);

    await expect(new AssignmentService(pool).getAvailableEmployeesForShift(1)).resolves.toEqual([
      { ...people[1], unavailableReason: null },
      { ...people[2], unavailableReason: null },
      { ...people[0], unavailableReason: 'they are absent at that time' },
    ]);
    expect(findUnplaceable).toHaveBeenCalledWith(
      conn,
      [7, 8, 9].map((userId) => ({ userId, shiftId: 1 })),
      { choices: true }
    );
  });

  /**
   * A person on an approved loan into the shift's department's bridged org
   * unit must be offered as a candidate even without a `user_departments`
   * row of their own.
   */
  it('folds the org-unit loan pool into the candidate query when the department has a bridge', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow({ org_unit_id: 55 })], null])
      .mockResolvedValueOnce([
        [{ userId: 42, firstName: 'Loaned', lastName: 'In', email: 'l@b' }],
        null,
      ]);
    execute.mockResolvedValueOnce([[{ user_id: 42, start_date: '2026-05-01', end_date: '2026-05-31' }], null]); // EmployeeLoanService.listLoansInto

    const svc = new AssignmentService(pool);
    const r = await svc.getAvailableEmployeesForShift(1);

    expect(r).toEqual([{ userId: 42, firstName: 'Loaned', lastName: 'In', email: 'l@b', unavailableReason: null }]);
    const [loanSql, loanParams] = execute.mock.calls[0];
    expect(loanSql).toMatch(/to_org_unit_id = \?/);
    expect(loanParams[0]).toBe(55);
    const [candidateSql] = conn.execute.mock.calls[1];
    expect(candidateSql).toMatch(/u\.id IN \(42\)/);
  });

  it('skips the loan pool when the shift department has no org-unit bridge', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow({ org_unit_id: null })], null])
      .mockResolvedValueOnce([[], null]);

    const svc = new AssignmentService(pool);
    await svc.getAvailableEmployeesForShift(1);

    expect(execute).not.toHaveBeenCalled();
  });
});
