/**
 * Extended AssignmentService coverage targeting:
 *   - createAssignment guards (missing shift, capacity, missing user,
 *     conflicts, availability, missing skills, compliance, policy)
 *   - getAllAssignments / getAssignmentById row mapping
 *   - statistics math
 *   - bulk create branches (array vs shiftId+userIds)
 *   - update / decline / complete and read paths
 *
 * @author Luca Ostinelli
 */

import { AssignmentService } from '../services/AssignmentService';
import { AssignmentValidator } from '../services/AssignmentValidator';

// The refusal of an archived schedule is archivedSchedules.test.ts's subject.
jest.mock('../services/archivedSchedules', () => ({ lockOpenShifts: async () => undefined }));

// Who is told about a change is shiftNotices.test.ts's subject; here the change just runs.
jest.mock('../services/shiftNotices', () => ({
  withShiftNotices: (_pool: unknown, _conn: unknown, _shiftIds: unknown, _actorId: unknown, change: () => unknown) => change(),
  noticeDeclined: async () => undefined,
}));

jest.mock('../services/ComplianceEngine', () => ({
  __esModule: true,
  evaluateAssignmentCompliance: jest.fn().mockResolvedValue({ ok: true, violations: [] }),
  recordComplianceViolations: jest.fn(),
}));

jest.mock('../services/PolicyValidator', () => ({
  __esModule: true,
  PolicyValidator: jest.fn().mockImplementation(() => ({
    validateAssignment: jest.fn().mockResolvedValue({ ok: true, violations: [] }),
  })),
}));

import { evaluateAssignmentCompliance } from '../services/ComplianceEngine';
import { PolicyValidator } from '../services/PolicyValidator';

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
  (evaluateAssignmentCompliance as jest.Mock).mockResolvedValue({ ok: true, violations: [] });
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
    conn.execute
      .mockResolvedValueOnce([[shiftRow({ schedule_id: 9 })], null] as Tuple)
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 7 }], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple) // checkConflicts
      .mockResolvedValueOnce([[], null] as Tuple) // availability
      .mockResolvedValueOnce([[], null] as Tuple) // required skills
      .mockResolvedValueOnce([{ insertId: 55 }, null] as Tuple);
    execute.mockResolvedValueOnce([[assignmentRow({ id: 55 })], null] as Tuple);

    await new AssignmentService(pool).createAssignment({ shiftId: 10, userId: 7 });

    const [sql, params] = conn.execute.mock.calls[6];
    // Computed in SQL rather than read first and passed in: an extra
    // round-trip inside an open transaction buys nothing, and a schedule
    // published between the read and the write would produce an unpinned
    // commitment.
    expect(sql).toContain("sc.status = 'published'");
    expect(params).toEqual([10, 7, null, 10]);
  });
});

describe('AssignmentService.createAssignment guards', () => {
  it('throws when shift not found', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    const svc = new AssignmentService(pool);
    await expect(svc.createAssignment({ shiftId: 1, userId: 7 } as never)).rejects.toThrow(
      /Shift not found/
    );
  });

  it('throws when shift is full', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow({ max_staff: 5 })], null]) // shift FOR UPDATE
      .mockResolvedValueOnce([[{ current_assignments: 5 }], null]); // COUNT
    const svc = new AssignmentService(pool);
    await expect(svc.createAssignment({ shiftId: 10, userId: 7 } as never)).rejects.toThrow(
      /maximum capacity/
    );
  });

  it('throws when user inactive/missing', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null])
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null]) // COUNT
      .mockResolvedValueOnce([[], null]);
    const svc = new AssignmentService(pool);
    await expect(svc.createAssignment({ shiftId: 10, userId: 7 } as never)).rejects.toThrow(
      /User not found/
    );
  });

  it('throws on conflicting assignment', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null]) // shift FOR UPDATE
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null]) // COUNT
      .mockResolvedValueOnce([[{ id: 7 }], null]) // user
      .mockResolvedValueOnce([
        [
          {
            id: 1,
            shift_date: '2026-05-01',
            start_time: '08:00',
            end_time: '16:00',
            department_name: 'D',
          },
        ],
        null,
      ]); // checkConflicts (runs on the transaction connection)
    const svc = new AssignmentService(pool);
    await expect(svc.createAssignment({ shiftId: 10, userId: 7 } as never)).rejects.toThrow(
      /conflicting assignment/
    );
  });

  it('throws when user not available', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null])
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null]) // COUNT
      .mockResolvedValueOnce([[{ id: 7 }], null])
      .mockResolvedValueOnce([[], null]) // checkConflicts
      .mockResolvedValueOnce([[{ id: 99 }], null]); // availability hit
    const svc = new AssignmentService(pool);
    await expect(svc.createAssignment({ shiftId: 10, userId: 7 } as never)).rejects.toThrow(
      /not available/
    );
  });

  it('throws when missing required skills', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null])
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null]) // COUNT
      .mockResolvedValueOnce([[{ id: 7 }], null])
      .mockResolvedValueOnce([[], null]) // checkConflicts
      .mockResolvedValueOnce([[], null]) // availability
      .mockResolvedValueOnce([[{ 1: 1 }], null]); // lacks a required skill
    const svc = new AssignmentService(pool);
    await expect(svc.createAssignment({ shiftId: 10, userId: 7 } as never)).rejects.toThrow(
      /required skills/
    );
  });

  it('rolls back on compliance violation', async () => {
    (evaluateAssignmentCompliance as jest.Mock).mockResolvedValueOnce({
      ok: false,
      violations: [{ code: 'REST', message: 'Insufficient rest' }],
    });
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null])
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null]) // COUNT
      .mockResolvedValueOnce([[{ id: 7 }], null])
      .mockResolvedValueOnce([[], null]) // checkConflicts
      .mockResolvedValueOnce([[], null]) // availability
      .mockResolvedValueOnce([[], null]); // no required skills
    const svc = new AssignmentService(pool);
    await expect(svc.createAssignment({ shiftId: 10, userId: 7 } as never)).rejects.toThrow(
      /Compliance violation/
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
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null])
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null]) // COUNT
      .mockResolvedValueOnce([[{ id: 7 }], null])
      .mockResolvedValueOnce([[], null]) // checkConflicts
      .mockResolvedValueOnce([[], null]) // availability
      .mockResolvedValueOnce([[], null]); // no required skills
    const svc = new AssignmentService(pool);
    await expect(svc.createAssignment({ shiftId: 10, userId: 7 } as never)).rejects.toThrow(
      /Policy violation/
    );
  });

  it('inserts and returns assignment on success', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null]) // shift FOR UPDATE
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null]) // COUNT
      .mockResolvedValueOnce([[{ id: 7 }], null]) // user
      .mockResolvedValueOnce([[], null]) // checkConflicts
      .mockResolvedValueOnce([[], null]) // checkAvailability
      .mockResolvedValueOnce([[], null]) // shift_skills empty
      .mockResolvedValueOnce([{ insertId: 42 }, null]); // INSERT
    execute.mockResolvedValueOnce([[assignmentRow({ id: 42 })], null]); // getAssignmentById
    const svc = new AssignmentService(pool);
    const r = await svc.createAssignment({ shiftId: 10, userId: 7 } as never);
    expect(r.id).toBe(42);
    expect(conn.commit).toHaveBeenCalled();
  });

  /** Every check passes, and the insert is ignored because the person already has a row on the shift. */
  const rowExists = (reopened: { insertId?: number; affectedRows: number }) => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null]) // shift FOR UPDATE
      .mockResolvedValueOnce([[{ current_assignments: 0 }], null]) // COUNT
      .mockResolvedValueOnce([[{ id: 7 }], null]) // user
      .mockResolvedValueOnce([[], null]) // checkConflicts
      .mockResolvedValueOnce([[], null]) // checkAvailability
      .mockResolvedValueOnce([[], null]) // shift_skills empty
      .mockResolvedValueOnce([{ insertId: 0, affectedRows: 0 }, null]) // INSERT IGNORE
      .mockResolvedValueOnce([reopened, null]); // UPDATE of the cancelled row
    execute.mockResolvedValueOnce([[assignmentRow({ id: 42 })], null]); // getAssignmentById
    return { svc: new AssignmentService(pool), conn, execute };
  };

  it('reopens the cancelled row of a person assigned again (#1169)', async () => {
    const { svc, conn, execute } = rowExists({ insertId: 42, affectedRows: 1 });
    await svc.createAssignment({ shiftId: 10, userId: 7, notes: 'back', actorId: 3 });
    expect(conn.execute.mock.calls[7][1]).toEqual([3, 'back', 10, 7]);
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
  it('aliases cancel', async () => {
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

  it('returns rows when shift exists', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[shiftRow()], null])
      .mockResolvedValueOnce([
        [{ userId: 7, firstName: 'A', lastName: 'B', email: 'a@b' }],
        null,
      ]);
    const svc = new AssignmentService(pool);
    const r = await svc.getAvailableEmployeesForShift(1);
    expect(r.length).toBe(1);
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

    expect(r).toEqual([{ userId: 42, firstName: 'Loaned', lastName: 'In', email: 'l@b' }]);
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

describe('AssignmentValidator.checkUserAvailability', () => {
  it('returns true when no row', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const validator = new AssignmentValidator(pool);
    expect(await validator.checkUserAvailability(7, 'shifts', 1, pool)).toBe(true);
  });

  it('returns false when row present', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ id: 1 }], null] as Tuple);
    const validator = new AssignmentValidator(pool);
    expect(await validator.checkUserAvailability(7, 'shifts', 1, pool)).toBe(false);
  });

  it('bubbles DB errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const validator = new AssignmentValidator(pool);
    await expect(validator.checkUserAvailability(7, 'shifts', 1, pool)).rejects.toThrow(
      /boom/
    );
  });
});

describe('AssignmentService.checkConflicts error path', () => {
  it('bubbles DB errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new AssignmentService(pool);
    await expect(svc.checkConflicts(7, '2026-05-01', '08:00', '16:00')).rejects.toThrow(
      /boom/
    );
  });
});
