/**
 * OnCallService tests (F21).
 */

import { OnCallService } from '../services/OnCallService';
import { driverDate } from './helpers/driverDate';

const buildPeriodRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  schedule_id: null,
  department_id: 3,
  department_name: 'Emergency',
  date: '2026-05-01',
  start_time: '20:00',
  end_time: '08:00',
  min_staff: 2,
  max_staff: 4,
  notes: null,
  assigned_count: 0,
  created_at: '2026-04-26',
  updated_at: '2026-04-26',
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
  return {
    pool: { execute, getConnection: jest.fn().mockResolvedValue(conn) } as never,
    execute,
    conn,
  };
};

describe('OnCallService.createPeriod', () => {
  it('rejects min_staff < 1', async () => {
    const { pool } = makePool();
    const service = new OnCallService(pool);
    await expect(
      service.createPeriod({
        departmentId: 3,
        date: '2026-05-01',
        startTime: '20:00',
        endTime: '08:00',
        minStaff: 0,
      })
    ).rejects.toThrow(/minStaff/);
  });

  it('rejects when max < min', async () => {
    const { pool } = makePool();
    const service = new OnCallService(pool);
    await expect(
      service.createPeriod({
        departmentId: 3,
        date: '2026-05-01',
        startTime: '20:00',
        endTime: '08:00',
        minStaff: 3,
        maxStaff: 1,
      })
    ).rejects.toThrow(/maxStaff/);
  });

  it('rejects malformed date / time inputs', async () => {
    const { pool } = makePool();
    const service = new OnCallService(pool);
    await expect(
      service.createPeriod({
        departmentId: 3,
        date: 'next tuesday',
        startTime: '20:00',
        endTime: '08:00',
      })
    ).rejects.toThrow(/Invalid date/);
    await expect(
      service.createPeriod({
        departmentId: 3,
        date: '2026-05-01',
        startTime: '8pm',
        endTime: '08:00',
      })
    ).rejects.toThrow(/Invalid startTime/);
  });

  it('inserts and returns the persisted period', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ insertId: 7 }, null]) // INSERT
      .mockResolvedValueOnce([[buildPeriodRow({ id: 7 })], null]); // refetch (getPeriodById)
    const service = new OnCallService(pool);
    const period = await service.createPeriod({
      departmentId: 3,
      date: '2026-05-01',
      startTime: '20:00',
      endTime: '08:00',
      minStaff: 2,
      maxStaff: 3,
    });
    expect(period.id).toBe(7);
    expect(period.minStaff).toBe(2);
  });
});

describe('OnCallService.listPeriods', () => {
  it('layers department, status, and date-range filters', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildPeriodRow()], null]);
    const service = new OnCallService(pool);
    await service.listPeriods({
      departmentId: 3,
      status: 'open',
      rangeStart: '2026-05-01',
      rangeEnd: '2026-05-31',
    });
    const sql = execute.mock.calls[0][0] as string;
    expect(sql).toMatch(/p\.department_id = \?/);
    expect(sql).toMatch(/HAVING assigned_count < p\.min_staff/);
    expect(sql).toMatch(/p\.date >= \?/);
    expect(sql).toMatch(/p\.date <= \?/);
  });
});

describe('OnCallService.getPeriodById', () => {
  it.each([
    [0, 'open'],
    [1, 'open'],
    [2, 'assigned'],
  ])('reads the status off the %i people on a period that needs two', async (assigned_count, status) => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildPeriodRow({ assigned_count })], null]);
    expect(await new OnCallService(pool).getPeriodById(1)).toMatchObject({ assignedCount: assigned_count, status });
  });
});

/** The row of a period as the driver returns it, with times in full. */
const lockedPeriod = (overrides: Record<string, unknown> = {}) =>
  buildPeriodRow({ date: driverDate('2026-05-01'), start_time: '20:00:00', end_time: '08:00:00', ...overrides });

const ACTOR = 99;

interface State {
  period?: Record<string, unknown> | null;
  people?: Array<{ id: number; name: string }>;
  assigned?: number[];
  absent?: boolean;
  clash?: Record<string, unknown>;
  draft?: boolean;
}

/** Answers each statement of a transaction from `state`, whatever their order. */
const transactionOn = (state: State) => {
  const { period = lockedPeriod(), people = [{ id: 7, name: 'Ada Lovelace' }], assigned = [], absent, clash, draft } = state;
  const { pool, execute, conn } = makePool();
  conn.execute.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM on_call_periods')) return [period ? [period] : []];
    if (sql.includes('FROM users WHERE id IN')) return [people];
    if (sql.includes('FROM on_call_assignments')) return [assigned.map((user_id) => ({ user_id }))];
    if (sql.includes('FROM user_unavailability')) return [absent ? [{ id: 1 }] : []];
    if (sql.includes('FROM shift_assignments')) return [clash ? [clash] : []];
    if (sql.includes('FROM schedules')) return [draft ? [{}] : []];
    return [{ affectedRows: 1, insertId: 5 }];
  });
  const statement = (text: string) => conn.execute.mock.calls.find(([sql]) => String(sql).includes(text));
  /** The notices written, as [person, text]. */
  const told = () =>
    conn.execute.mock.calls
      .filter(([sql]) => String(sql).includes('INSERT INTO notifications'))
      .map(([, [userId, , , body]]) => [userId, body]);
  return { service: new OnCallService(pool), execute, conn, statement, told };
};

const CLASH = { shift_date: driverDate('2026-05-02'), start_time: '07:00:00', end_time: '15:00:00' };

describe('OnCallService.assign', () => {
  const saved = [[{ id: 5, period_id: 1, user_id: 7, user_name: 'Ada Lovelace', assigned_at: '2026-04-26', assigned_by: 99, notes: null }], null];

  it('puts the person on call and tells them', async () => {
    const { service, execute, conn, statement } = transactionOn({ assigned: [8] });
    execute.mockResolvedValueOnce(saved);
    expect(await service.assign(1, 7, ACTOR)).toMatchObject({ userId: 7, userName: 'Ada Lovelace' });
    expect(statement('INSERT INTO notifications')![1]).toEqual([
      7, 'on_call.assigned', 'You are on call', 'Assigned to you: on call 2026-05-01 20:00–08:00.', '/on-call',
    ]);
    expect(conn.commit).toHaveBeenCalled();
  });

  it('locks the period, its people, then the person, before it reads anything', async () => {
    const { service, execute, conn } = transactionOn({});
    execute.mockResolvedValueOnce(saved);
    await service.assign(1, 7, ACTOR);
    const [first, second, third] = conn.execute.mock.calls.map(([sql]) => String(sql));
    expect(first).toMatch(/on_call_periods WHERE id = \? FOR UPDATE/);
    expect(second).toMatch(/on_call_assignments WHERE period_id = \? ORDER BY user_id FOR UPDATE/);
    expect(third).toMatch(/FROM users WHERE id IN \(7\) AND is_active = 1 ORDER BY id FOR UPDATE/);
  });

  it.each<[string, State]>([
    ['is on the period already', { assigned: [7] }],
    ['is put on a draft schedule', { period: lockedPeriod({ schedule_id: 3 }), draft: true }],
  ])('sends no notice to someone who %s', async (_case, state) => {
    const { service, execute, statement } = transactionOn(state);
    execute.mockResolvedValueOnce(saved);
    await service.assign(1, 7, ACTOR);
    expect(statement('INSERT INTO on_call_assignments')).toBeDefined();
    expect(statement('INSERT INTO notifications')).toBeUndefined();
  });

  it.each<[string, State, RegExp]>([
    ['the period does not exist', { period: null }, /On-call period not found/],
    ['the person is not active', { people: [] }, /User not found or inactive/],
    ['the period is full', { assigned: [1, 2, 3, 4] }, /max capacity/],
    ['the person is absent that day', { absent: true }, /Ada Lovelace is absent on 2026-05-01/],
    ['the person works a shift then', { clash: CLASH }, /Ada Lovelace works a shift at that time: 2026-05-02 07:00–15:00/],
  ])('refuses when %s', async (_case, state, message) => {
    const { service, conn, statement } = transactionOn(state);
    await expect(service.assign(1, 7, ACTOR)).rejects.toThrow(message);
    expect(statement('INSERT INTO on_call_assignments')).toBeUndefined();
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('OnCallService.updatePeriod', () => {
  it('changes only the fields it is given', async () => {
    const { service, execute, statement } = transactionOn({});
    execute.mockResolvedValueOnce([[buildPeriodRow({ notes: 'Pager 2' })], null]);
    expect((await service.updatePeriod(1, { notes: 'Pager 2' }, ACTOR)).notes).toBe('Pager 2');
    expect(statement('UPDATE on_call_periods')![1]).toEqual(['2026-05-01', '20:00:00', '08:00:00', 2, 4, 'Pager 2', 1]);
  });

  it.each<[string, State, RegExp]>([
    ['is absent on the new day', { absent: true }, /Ada Lovelace is absent on 2026-05-02/],
    ['works a shift at the new time', { clash: CLASH }, /Ada Lovelace works a shift/],
  ])('does not move a period when someone on it %s', async (_case, state, message) => {
    const { service, statement } = transactionOn({ ...state, assigned: [7] });
    await expect(service.updatePeriod(1, { date: '2026-05-02' }, ACTOR)).rejects.toThrow(message);
    expect(statement('UPDATE on_call_periods')).toBeUndefined();
  });

  it('checks and tells nobody when the time stays the same', async () => {
    const { service, execute, statement, told } = transactionOn({ assigned: [7], absent: true });
    execute.mockResolvedValueOnce([[buildPeriodRow()], null]);
    await service.updatePeriod(1, { date: '2026-05-01', startTime: '20:00', endTime: '08:00', maxStaff: 3 }, ACTOR);
    expect(statement('FROM user_unavailability')).toBeUndefined();
    expect(told()).toEqual([]);
  });

  it('refuses a minimum above the stored maximum, and a period that does not exist', async () => {
    await expect(transactionOn({}).service.updatePeriod(1, { minStaff: 5 }, ACTOR)).rejects.toThrow(/maxStaff must be >= minStaff/);
    await expect(transactionOn({ period: null }).service.updatePeriod(1, {}, ACTOR)).rejects.toThrow(/not found/);
  });
});

describe('OnCallService.listForUser', () => {
  it('joins on assignments and filters by date range', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildPeriodRow()], null]);
    const service = new OnCallService(pool);
    const out = await service.listForUser(7, {
      rangeStart: '2026-05-01',
      rangeEnd: '2026-05-31',
    });
    expect(out).toHaveLength(1);
    expect(execute.mock.calls[0][1]).toEqual([7, '2026-05-01', '2026-05-31']);
  });
});

describe('what the people on a period are told', () => {
  const people = [{ id: 7, name: 'Ada Lovelace' }, { id: ACTOR, name: 'The Actor' }];
  const changes: Array<[string, (service: OnCallService) => Promise<unknown>, string]> = [
    ['moved', (s) => s.updatePeriod(1, { startTime: '21:00' }, ACTOR), 'Moved: on call 2026-05-01 20:00–08:00 is now on call 2026-05-01 21:00–08:00.'],
    ['deleted', (s) => s.deletePeriod(1, ACTOR), 'No longer assigned to you: on call 2026-05-01 20:00–08:00.'],
    ['taken from them', (s) => s.unassign(1, 7, ACTOR), 'No longer assigned to you: on call 2026-05-01 20:00–08:00.'],
  ];

  it.each(changes)('a period that is %s is announced to everyone but the person who did it', async (_what, change, body) => {
    const { service, execute, told } = transactionOn({ people, assigned: [7, ACTOR] });
    execute.mockResolvedValue([[buildPeriodRow()], null]);
    await change(service);
    expect(told()).toEqual([[7, body]]);
  });

  it.each(changes)('nothing is said when a period of a draft schedule is %s', async (_what, change) => {
    const { service, execute, told } = transactionOn({ people, assigned: [7], period: lockedPeriod({ schedule_id: 3 }), draft: true });
    execute.mockResolvedValue([[buildPeriodRow()], null]);
    await change(service);
    expect(told()).toEqual([]);
  });

  it('nothing is said to someone who takes themselves off', async () => {
    const { service, told } = transactionOn({ assigned: [ACTOR] });
    expect(await service.unassign(1, ACTOR, ACTOR)).toBe(true);
    expect(told()).toEqual([]);
  });

  it('nothing is said when the person was not on the period', async () => {
    const { service, conn, told } = transactionOn({});
    conn.execute
      .mockResolvedValueOnce([[lockedPeriod()]]) // the period
      .mockResolvedValueOnce([{ affectedRows: 0 }]); // DELETE
    expect(await service.unassign(1, 7, ACTOR)).toBe(false);
    expect(told()).toEqual([]);
  });

  it('a period that does not exist cannot be deleted', async () => {
    const { service, statement } = transactionOn({ period: null });
    await expect(service.deletePeriod(99, ACTOR)).rejects.toThrow(/not found/);
    expect(statement('DELETE FROM on_call_periods')).toBeUndefined();
  });
});

const MANAGER = 50;
const covered = (overrides: Record<string, unknown> = {}) => ({
  ...lockedPeriod(),
  id: 5,
  period_id: 1,
  manager_id: MANAGER,
  user_name: 'Ada Lovelace',
  schedule_status: null,
  ...overrides,
});

describe('OnCallService.takeOffForAbsence', () => {
  /** Approves an absence that covers `rows`; returns the notices. */
  const absent = async (rows: unknown[], approver = ACTOR) => {
    const { service, conn, statement, told } = transactionOn({});
    conn.execute.mockResolvedValueOnce([rows]);
    await service.takeOffForAbsence(conn as never, 7, { startDate: '2026-05-01', endDate: '2026-05-03' }, approver);
    return { statement, told: told() };
  };

  it('takes them off, and tells the manager of each department and the person', async () => {
    const { statement, told } = await absent([
      covered(),
      covered({ id: 6, date: driverDate('2026-05-02') }),
      covered({ id: 8, department_name: 'Ward', manager_id: 51 }),
    ]);
    expect(statement('DELETE FROM on_call_assignments')![0]).toContain('IN (5,6,8)');
    expect(told).toEqual([
      [MANAGER, 'Ada Lovelace is absent and no longer on call: 2026-05-01 20:00–08:00 Emergency; 2026-05-02 20:00–08:00 Emergency.'],
      [51, 'Ada Lovelace is absent and no longer on call: 2026-05-01 20:00–08:00 Ward.'],
      [7, 'No longer assigned to you: on call 2026-05-01 20:00–08:00, on call 2026-05-02 20:00–08:00, on call 2026-05-01 20:00–08:00.'],
    ]);
  });

  it.each([
    ['the department has no manager', null],
    ['the manager is the one absent', 7],
  ])('tells the approver when %s', async (_case, manager_id) => {
    expect((await absent([covered({ manager_id })])).told[0][0]).toBe(ACTOR);
  });

  it('says nothing to the person about a draft, or about their own approval', async () => {
    expect((await absent([covered({ schedule_status: 'draft' })])).told.map(([id]) => id)).toEqual([MANAGER]);
    expect((await absent([covered()], 7)).told.map(([id]) => id)).toEqual([MANAGER]);
  });

  it('changes nothing for someone who is not on call then', async () => {
    const { statement, told } = await absent([]);
    expect(statement('DELETE')).toBeUndefined();
    expect(told).toEqual([]);
  });
});

describe('OnCallService when an account ends', () => {
  const ended = async (rows: unknown[], actor: number | null = ACTOR) => {
    const { service, conn, statement, told } = transactionOn({});
    conn.execute.mockResolvedValueOnce([rows]);
    return { freed: await service.takeOffForEndedAccount(conn as never, 7, actor), statement, told: told() };
  };

  it('takes the person off and tells the managers alone, without the name', async () => {
    const { freed, statement, told } = await ended([
      covered(),
      covered({ id: 6, period_id: 2, department_name: 'Ward', manager_id: null }),
    ]);
    expect(freed).toEqual([1, 2]);
    expect(statement('DELETE FROM on_call_assignments')![0]).toContain('IN (5,6)');
    expect(told).toEqual([
      [MANAGER, 'The account of someone on call has ended: 2026-05-01 20:00–08:00 Emergency.'],
      [ACTOR, 'The account of someone on call has ended: 2026-05-01 20:00–08:00 Ward.'],
    ]);
  });

  it('still takes the person off when there is nobody to tell', async () => {
    const { freed, told } = await ended([covered({ manager_id: null })], null);
    expect({ freed, told }).toEqual({ freed: [1], told: [] });
  });

  it('changes nothing for someone with no period ahead', async () => {
    const { freed, statement } = await ended([]);
    expect(freed).toEqual([]);
    expect(statement('DELETE')).toBeUndefined();
  });

  it('counts the periods it would free', async () => {
    const { service, execute } = transactionOn({});
    execute.mockResolvedValueOnce([[{ total: '2' }]]);
    expect(await service.countDutiesAhead(7)).toBe(2);
  });
});
