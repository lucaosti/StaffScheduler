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
  return { service: new OnCallService(pool), execute, conn, statement };
};

const CLASH = { shift_date: driverDate('2026-05-02'), start_time: '07:00:00', end_time: '15:00:00' };

describe('OnCallService.assign', () => {
  const saved = [[{ id: 5, period_id: 1, user_id: 7, user_name: 'Ada Lovelace', assigned_at: '2026-04-26', assigned_by: 99, notes: null }], null];

  it('puts the person on call and tells them', async () => {
    const { service, execute, conn, statement } = transactionOn({ assigned: [8] });
    execute.mockResolvedValueOnce(saved);
    expect(await service.assign(1, 7, 99)).toMatchObject({ userId: 7, userName: 'Ada Lovelace' });
    expect(statement('INSERT INTO notifications')![1]).toEqual([
      7, 'on_call.assigned', 'You are on call', 'Assigned to you: on call 2026-05-01 20:00–08:00.', '/on-call',
    ]);
    expect(conn.commit).toHaveBeenCalled();
  });

  it('locks the period, then the person, before it reads anything', async () => {
    const { service, execute, conn } = transactionOn({});
    execute.mockResolvedValueOnce(saved);
    await service.assign(1, 7, 99);
    const [first, second] = conn.execute.mock.calls.map(([sql]) => String(sql));
    expect(first).toMatch(/on_call_periods WHERE id = \? FOR UPDATE/);
    expect(second).toMatch(/FROM users WHERE id IN \(7\) AND is_active = 1 ORDER BY id FOR UPDATE/);
  });

  it.each<[string, State]>([
    ['is on the period already', { assigned: [7] }],
    ['is put on a draft schedule', { period: lockedPeriod({ schedule_id: 3 }), draft: true }],
  ])('sends no notice to someone who %s', async (_case, state) => {
    const { service, execute, statement } = transactionOn(state);
    execute.mockResolvedValueOnce(saved);
    await service.assign(1, 7, 99);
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
    await expect(service.assign(1, 7, 99)).rejects.toThrow(message);
    expect(statement('INSERT INTO on_call_assignments')).toBeUndefined();
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('OnCallService.updatePeriod', () => {
  it('changes only the fields it is given', async () => {
    const { service, execute, statement } = transactionOn({});
    execute.mockResolvedValueOnce([[buildPeriodRow({ notes: 'Pager 2' })], null]);
    expect((await service.updatePeriod(1, { notes: 'Pager 2' })).notes).toBe('Pager 2');
    expect(statement('UPDATE on_call_periods')![1]).toEqual(['2026-05-01', '20:00:00', '08:00:00', 2, 4, 'Pager 2', 1]);
  });

  it.each<[string, State, RegExp]>([
    ['is absent on the new day', { absent: true }, /Ada Lovelace is absent on 2026-05-02/],
    ['works a shift at the new time', { clash: CLASH }, /Ada Lovelace works a shift/],
  ])('does not move a period when someone on it %s', async (_case, state, message) => {
    const { service, statement } = transactionOn({ ...state, assigned: [7] });
    await expect(service.updatePeriod(1, { date: '2026-05-02' })).rejects.toThrow(message);
    expect(statement('UPDATE on_call_periods')).toBeUndefined();
  });

  it('checks nobody when the time stays the same', async () => {
    const { service, execute, statement } = transactionOn({ assigned: [7], absent: true });
    execute.mockResolvedValueOnce([[buildPeriodRow()], null]);
    await service.updatePeriod(1, { date: '2026-05-01', startTime: '20:00', endTime: '08:00', maxStaff: 3 });
    expect(statement('FROM user_unavailability')).toBeUndefined();
  });

  it('refuses a minimum above the stored maximum, and a period that does not exist', async () => {
    await expect(transactionOn({}).service.updatePeriod(1, { minStaff: 5 })).rejects.toThrow(/maxStaff must be >= minStaff/);
    await expect(transactionOn({ period: null }).service.updatePeriod(1, {})).rejects.toThrow(/not found/);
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

describe('OnCallService.deletePeriod', () => {
  it('throws when no row matched', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([{ affectedRows: 0 }, null]);
    const service = new OnCallService(pool);
    await expect(service.deletePeriod(99)).rejects.toThrow(/not found/);
  });

  it('returns true on a successful delete', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    const service = new OnCallService(pool);
    expect(await service.deletePeriod(1)).toBe(true);
  });
});
