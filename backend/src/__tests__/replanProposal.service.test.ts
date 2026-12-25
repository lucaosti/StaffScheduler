/**
 * Replanning proposals: the decision boundary for a published schedule.
 *
 * What matters here is that applying a plan is ALL OR NOTHING, in both
 * directions. The removals and the inserts share one transaction, because a
 * half-applied plan leaves shifts unstaffed that the approved plan staffs with
 * no record of which half took effect. And a plan whose shifts or people have
 * changed underneath it is refused whole, because a plan that is 95% still
 * valid is not 95% approved.
 *
 * @author Luca Ostinelli
 */

import { ReplanProposalService } from '../services/ReplanProposalService';
import { AuditLogService } from '../services/AuditLogService';
import { assertPlaceable, lockPersons } from '../services/placement';
import { lockOpenShifts } from '../services/archivedSchedules';
import { ConflictError, NotFoundError, PlacementRefusedError } from '../errors';

// The refusal of an archived schedule is archivedSchedules.test.ts's subject.
jest.mock('../services/archivedSchedules', () => ({ lockOpenSchedule: async () => undefined, lockOpenShifts: jest.fn() }));

// Who is told about a change is shiftNotices.test.ts's subject; here the change just runs.
jest.mock('../services/shiftNotices', () => ({
  withShiftNotices: (_pool: unknown, _conn: unknown, _shiftIds: unknown, _actorId: unknown, change: () => unknown) => change(),
}));

// What fits a person is placement.test.ts's subject; here the check is told what to answer.
jest.mock('../services/placement', () => ({ lockPersons: jest.fn(), assertPlaceable: jest.fn() }));

jest.mock('../services/AuditLogService');

export {};

const makePool = () => {
  const execute = jest.fn();
  const conn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
  };
  return {
    pool: { execute, getConnection: jest.fn().mockResolvedValue(conn) } as never,
    execute,
    conn,
  };
};

const payload = {
  assignments: [
    { shiftId: 10, userId: 1 },
    { shiftId: 11, userId: 2 },
  ],
  brokenCommitments: [{ userId: 3, shiftId: 10 }],
  keptCommitments: 1,
  totalShifts: 2,
};

const proposalRow = (over: Record<string, unknown> = {}) => ({
  id: 5,
  schedule_id: 9,
  proposed_by: 7,
  status: 'pending',
  engine: 'or-tools',
  payload: JSON.stringify(payload),
  decided_by: null,
  decision_reason: null,
  created_at: '2033-01-01 00:00:00',
  ...over,
});

beforeEach(() => {
  (lockPersons as jest.Mock).mockImplementation(async (_conn: unknown, userIds: number[]) => userIds);
});

describe('propose', () => {
  it('supersedes any pending proposal for the same schedule', async () => {
    const { pool, execute, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]) // supersede
      .mockResolvedValueOnce([{ insertId: 5 }, []]); // insert
    execute.mockResolvedValueOnce([[proposalRow()], []]);

    const created = await new ReplanProposalService(pool).propose({
      scheduleId: 9,
      proposedBy: 7,
      engine: 'or-tools',
      payload,
    });

    expect(created.id).toBe(5);
    // Keeping both would let a planner approve a diff computed against inputs
    // that have since changed, and make "the pending proposal" ambiguous.
    expect(conn.execute.mock.calls[0][0]).toContain("status = 'superseded'");
    expect(conn.commit).toHaveBeenCalled();
  });

  it('rolls back if the insert fails', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, []])
      .mockRejectedValueOnce(new Error('boom'));

    await expect(
      new ReplanProposalService(pool).propose({
        scheduleId: 9,
        proposedBy: 7,
        engine: 'greedy',
        payload,
      })
    ).rejects.toThrow('boom');
    // Otherwise a failed proposal would leave the previous one superseded and
    // nothing to replace it.
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('reading', () => {
  it('parses a payload the driver hands back as a string', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[proposalRow()], []]);
    const p = await new ReplanProposalService(pool).getById(5);
    expect(p.payload.assignments).toHaveLength(2);
  });

  it('accepts a payload the driver has already parsed', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[proposalRow({ payload })], []]);
    // mysql2 parses JSON columns itself; a TEXT fallback or an older driver
    // does not. Both shapes appear, so neither is assumed.
    const p = await new ReplanProposalService(pool).getById(5);
    expect(p.payload.keptCommitments).toBe(1);
  });

  it('throws NotFoundError for an unknown proposal', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], []]);
    await expect(new ReplanProposalService(pool).getById(99)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('lists a schedule\'s proposals newest first', async () => {
    const { pool, execute } = makePool();
    const people = [{ id: 1, name: 'Ada Lovelace' }];
    execute.mockResolvedValueOnce([[proposalRow()], []]).mockResolvedValueOnce([people, []]);
    const [proposal] = await new ReplanProposalService(pool).listForSchedule(9);
    expect(execute.mock.calls[0][0]).toContain('ORDER BY id DESC');
    expect(execute.mock.calls[1][0]).toContain('IN (1,2,3)');
    expect(proposal.people).toEqual(people);
  });

  it('asks for no names when the proposals name nobody', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], []]);
    expect(await new ReplanProposalService(pool).listForSchedule(9)).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('reject', () => {
  it('records the decision', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[proposalRow()], []])
      .mockResolvedValueOnce([[proposalRow({ status: 'rejected' })], []]);
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, []]);

    const p = await new ReplanProposalService(pool).reject(5, 3, 'Too disruptive');
    expect(p.status).toBe('rejected');
    expect(conn.execute.mock.calls[0][1]).toEqual([3, 'Too disruptive', 5]);
  });

  it('refuses to re-decide a decided proposal', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValue([[proposalRow({ status: 'applied' })], []]);
    conn.execute.mockResolvedValueOnce([{ affectedRows: 0 }, []]);

    await expect(new ReplanProposalService(pool).reject(5, 3)).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('apply', () => {
  /** Mocks a full successful application. */
  const arrange = (existing: Array<{ id: number; shift_id: number; user_id: number }>) => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[proposalRow()], []]); // getById pre-check
    conn.execute
      .mockResolvedValueOnce([[{ id: 10 }, { id: 11 }], []]) // the schedule's shifts, locked
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]) // claim
      .mockResolvedValueOnce([existing, []]) // current assignments
      .mockResolvedValueOnce([{ affectedRows: 0 }, []]) // cancel those with records
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]) // delete
      .mockResolvedValueOnce([{ affectedRows: 2 }, []]); // insert
    execute.mockResolvedValueOnce([[proposalRow({ status: 'applied' })], []]); // getById after
    return { pool, execute, conn };
  };

  it('removes what the approved plan leaves out and adds what it introduces', async () => {
    const { pool, conn } = arrange([
      { id: 100, shift_id: 10, user_id: 3 }, // broken commitment: not in the plan
      { id: 101, shift_id: 10, user_id: 1 }, // kept
    ]);

    const out = await new ReplanProposalService(pool).apply(5, 3, 'Approved');

    expect(lockOpenShifts).toHaveBeenCalledWith(conn, [10, 11]);
    expect(out.removed).toBe(1);
    expect(out.inserted).toBe(2);
    // The deletion is the whole point: without it `brokenCommitments` names
    // people who are still assigned, and a schedule solved twice is the union
    // of both solves.
    expect(conn.execute.mock.calls[4][0]).toContain('DELETE FROM shift_assignments WHERE id IN (100)');
    expect(conn.commit).toHaveBeenCalled();
  });

  it('writes the new assignments pinned', async () => {
    const { pool, conn } = arrange([]);
    await new ReplanProposalService(pool).apply(5, 3);
    // The schedule is published, so an assignment in the approved plan is a
    // commitment the moment it exists — the same rule publishing applies.
    const insert = conn.execute.mock.calls.map((c) => String(c[0])).find((sql) => sql.includes('INSERT'));
    expect(insert).toContain('is_pinned');
    expect(insert).toContain('TRUE');
  });

  it('deletes nothing when the plan keeps everything', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[proposalRow()], []]);
    conn.execute
      .mockResolvedValueOnce([[{ id: 10 }, { id: 11 }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([[{ id: 101, shift_id: 10, user_id: 1 }], []])
      .mockResolvedValueOnce([{ affectedRows: 2 }, []]); // insert, no delete
    execute.mockResolvedValueOnce([[proposalRow({ status: 'applied' })], []]);

    const out = await new ReplanProposalService(pool).apply(5, 3);
    expect(out.removed).toBe(0);
    // A `DELETE ... IN ()` with an empty list is a syntax error, so the
    // statement must not be issued at all rather than issued with no ids.
    expect(conn.execute.mock.calls.every((c) => !String(c[0]).startsWith('DELETE'))).toBe(true);
  });

  it('refuses a proposal that is not pending, before touching anything', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[proposalRow({ status: 'superseded' })], []]);

    await expect(new ReplanProposalService(pool).apply(5, 3)).rejects.toBeInstanceOf(ConflictError);
    expect(conn.beginTransaction).not.toHaveBeenCalled();
  });

  it('loses the race rather than applying the same plan twice', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[proposalRow()], []]); // read says pending
    conn.execute
      .mockResolvedValueOnce([[{ id: 10 }, { id: 11 }], []])
      .mockResolvedValueOnce([{ affectedRows: 0 }, []]); // by now it is not

    // Two approvers clicking at once would otherwise both pass the read, and
    // the second application would delete assignments the first just wrote.
    await expect(new ReplanProposalService(pool).apply(5, 3)).rejects.toBeInstanceOf(ConflictError);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('refuses the whole plan when a shift it names has gone', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[proposalRow()], []]);
    conn.execute.mockResolvedValueOnce([[{ id: 10 }], []]); // one of the two shifts is missing

    await expect(new ReplanProposalService(pool).apply(5, 3)).rejects.toThrow(/deleted or moved/);
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  it('refuses the whole plan when someone no longer fits, checking it as a replacement of the schedule', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[proposalRow()], []]);
    conn.execute
      .mockResolvedValueOnce([[{ id: 10 }, { id: 11 }], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]); // claim
    (assertPlaceable as jest.Mock).mockRejectedValueOnce(new PlacementRefusedError('Ann is booked elsewhere', 1, []));

    await expect(new ReplanProposalService(pool).apply(5, 3)).rejects.toThrow(/Ann is booked elsewhere/);
    expect(assertPlaceable).toHaveBeenCalledWith(conn, payload.assignments, { plan: { scheduleId: 9, replaces: true } });
    // The claim is rolled back too: a refused plan must not leave the
    // proposal marked applied.
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.commit).not.toHaveBeenCalled();
  });

  it('refuses the whole plan when someone it assigns is no longer active', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[proposalRow()], []]);
    conn.execute.mockResolvedValueOnce([[{ id: 10 }, { id: 11 }], []]);
    (lockPersons as jest.Mock).mockResolvedValueOnce([1]); // user 2 deactivated

    await expect(new ReplanProposalService(pool).apply(5, 3)).rejects.toThrow(/no longer active/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('skips verification for an empty plan', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([
      [proposalRow({ payload: JSON.stringify({ ...payload, assignments: [] }) })],
      [],
    ]);
    conn.execute
      .mockResolvedValueOnce([[{ id: 10 }], []]) // the schedule's shifts, locked
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]) // claim
      .mockResolvedValueOnce([[{ id: 100, shift_id: 10, user_id: 3 }], []]) // current
      .mockResolvedValueOnce([{ affectedRows: 0 }, []]) // cancel those with records
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]); // delete
    execute.mockResolvedValueOnce([[proposalRow({ status: 'applied' })], []]);

    // An empty plan names no shifts and no people, so there is nothing to
    // verify — and `IN ()` would be a syntax error. It still removes: an
    // approved empty plan means the schedule should be empty.
    const out = await new ReplanProposalService(pool).apply(5, 3);
    expect(out.inserted).toBe(0);
    expect(out.removed).toBe(1);
  });
});

/** What the plan took from someone who had been told about it. */
describe('auditing broken commitments', () => {
  let auditWrite: jest.Mock;

  beforeEach(() => {
    auditWrite = jest.fn().mockResolvedValue(undefined);
    (AuditLogService as unknown as jest.Mock).mockImplementation(() => ({ write: auditWrite }));
  });

  const breaks = () => auditWrite.mock.calls.filter(([entry]) => entry.action === 'schedule.commitment_broken');

  const lost = (over: Record<string, unknown> = {}) => ({
    id: 100,
    shift_id: 10,
    user_id: 3,
    is_pinned: 1,
    date: '2033-04-01',
    ...over,
  });

  const applyWith = async (existing: Array<Record<string, unknown>>): Promise<void> => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[proposalRow()], []]);
    conn.execute
      .mockResolvedValueOnce([[{ id: 10 }, { id: 11 }], []]) // the schedule's shifts, locked
      .mockResolvedValueOnce([{ affectedRows: 1 }, []]) // claim
      .mockResolvedValueOnce([existing, []]) // current
      .mockResolvedValue([{ affectedRows: 1 }, []]); // delete, insert
    execute.mockResolvedValueOnce([[proposalRow({ status: 'applied' })], []]);
    await new ReplanProposalService(pool).apply(5, 42);
  };

  it('writes one row per removed commitment', async () => {
    await applyWith([lost({ id: 100, shift_id: 10 }), lost({ id: 101, shift_id: 11 })]);
    expect(breaks()).toHaveLength(2);
  });

  it('skips an unpinned assignment, which nobody had been told about', async () => {
    await applyWith([lost({ is_pinned: 0 })]);
    expect(breaks()).toEqual([]);
  });

  it('attributes the break to the approver, not to the machine', async () => {
    await applyWith([lost()]);
    // The optimizer produced the plan, but a person decided to apply it —
    // which is the point of the proposal step. Recording a machine actor would
    // now be the synthetic attribution, hiding a real decision behind one.
    expect(auditWrite.mock.calls[0][0]).toMatchObject({
      actorId: 42,
      action: 'schedule.commitment_broken',
      entityId: 100,
    });
  });

  it('formats a date the driver hands back as a Date', async () => {
    await applyWith([lost({ date: '2033-04-01' })]);
    expect(auditWrite.mock.calls[0][0].description).toContain('2033-04-01');
  });

  it('writes nothing when the plan keeps every commitment', async () => {
    await applyWith([lost({ user_id: 1 })]);
    expect(breaks()).toEqual([]);
  });
});
