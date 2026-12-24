/**
 * ShiftService unit tests.
 */

import { ShiftService } from '../services/ShiftService';
import { driverDate } from './helpers/driverDate';

// The refusal of an archived schedule is archivedSchedules.test.ts's subject.
jest.mock('../services/archivedSchedules', () => ({
  ...jest.requireActual('../services/archivedSchedules'),
  lockOpenShifts: async () => undefined,
}));

// Who is told about a change is shiftNotices.test.ts's subject; here the change just runs.
jest.mock('../services/shiftNotices', () => ({
  withShiftNotices: (_pool: unknown, _conn: unknown, _shiftIds: unknown, _actorId: unknown, change: () => unknown) => change(),
}));

const buildShiftRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  schedule_id: 1,
  department_id: 3,
  department_name: 'Emergency',
  template_id: null,
  date: '2026-05-01',
  start_time: '08:00',
  end_time: '16:00',
  min_staff: 3,
  max_staff: 6,
  notes: null,
  status: 'open',
  schedule_name: 'May 2026',
  assigned_staff: 0,
  created_at: '2026-04-26',
  updated_at: '2026-04-26',
  ...overrides,
});

/** The schedule row a shift is checked against. */
const scheduleRow = {
  department_id: 3,
  status: 'draft',
  start_date: driverDate('2026-05-01'),
  end_date: driverDate('2026-05-31'),
};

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

describe('ShiftService.createShift', () => {
  it('rolls back when the schedule does not exist', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    const service = new ShiftService(pool);
    await expect(
      service.createShift({
        scheduleId: 99,
        departmentId: 3,
        date: '2026-05-01',
        startTime: '08:00',
        endTime: '16:00',
        minStaff: 1,
        maxStaff: 5,
      } as never)
    ).rejects.toThrow(/Schedule not found/);
  });

  it('rolls back when the department does not exist', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[scheduleRow], null])
      .mockResolvedValueOnce([[], null]);
    const service = new ShiftService(pool);
    await expect(
      service.createShift({
        scheduleId: 1,
        departmentId: 3,
        date: '2026-05-01',
        startTime: '08:00',
        endTime: '16:00',
        minStaff: 1,
        maxStaff: 5,
      } as never)
    ).rejects.toThrow(/Department not found/);
  });

  const placements: Array<[string, object, { date?: string; departmentId?: number }, RegExp]> = [
    ['a day before the schedule', {}, { date: '2026-04-30' }, /schedule's period/],
    ['a day after the schedule', {}, { date: '2026-06-01' }, /schedule's period/],
    ['an archived schedule', { status: 'archived' }, { date: '2026-05-01' }, /archived schedule/],
  ];
  const elsewhere: (typeof placements)[number] = ['another department', {}, { departmentId: 4 }, /schedule's department/];

  it.each([...placements, elsewhere])('refuses %s', async (_case, schedule, data, message) => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ ...scheduleRow, ...schedule }], null]);
    await expect(
      new ShiftService(pool).createShift({
        scheduleId: 1,
        departmentId: 3,
        date: '2026-05-01',
        startTime: '08:00',
        endTime: '16:00',
        minStaff: 1,
        maxStaff: 5,
        ...data,
      })
    ).rejects.toThrow(message);
    expect(conn.execute).toHaveBeenCalledTimes(1);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it.each(placements)('refuses an edit that leaves the shift on %s', async (_case, schedule, data, message) => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ schedule_id: 1 }], null])
      .mockResolvedValueOnce([[{ ...scheduleRow, ...schedule }], null]);
    await expect(new ShiftService(pool).updateShift(1, data)).rejects.toThrow(message);
    expect(conn.execute).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a missing or retired template', [], /Shift template not found/],
    ["another department's template", [{ id: 5, department_id: 4 }], /must belong to the schedule's department/],
  ])('refuses %s', async (_case, templates, message) => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[scheduleRow], null])
      .mockResolvedValueOnce([[{ id: 3 }], null])
      .mockResolvedValueOnce([templates, null]);
    await expect(
      new ShiftService(pool).createShift({
        scheduleId: 1,
        departmentId: 3,
        date: '2026-05-01',
        startTime: '08:00',
        endTime: '16:00',
        minStaff: 1,
        maxStaff: 5,
        templateId: 5,
      })
    ).rejects.toThrow(message);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('inserts and links required skills', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ ...scheduleRow, end_date: driverDate('2026-05-01') }], null]) // a one-day schedule
      .mockResolvedValueOnce([[{ id: 3 }], null]) // department
      .mockResolvedValueOnce([{ insertId: 11 }, null]) // shift insert
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // skill link
    execute
      .mockResolvedValueOnce([[buildShiftRow({ id: 11 })], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([[], null]);
    const service = new ShiftService(pool);
    const shift = await service.createShift({
      scheduleId: 1,
      departmentId: 3,
      date: '2026-05-01',
      startTime: '08:00',
      endTime: '16:00',
      minStaff: 1,
      maxStaff: 5,
      requiredSkills: [{ skillId: 9 }],
    });
    expect(shift.id).toBe(11);
    expect(conn.commit).toHaveBeenCalled();
  });
});

describe('ShiftService.getShiftById', () => {
  it('returns null when no row matches', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    const service = new ShiftService(pool);
    expect(await service.getShiftById(99)).toBeNull();
  });
});

describe('ShiftService.getAllShifts', () => {
  it('layers schedule, department, date and status filters', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildShiftRow()], null]);
    const service = new ShiftService(pool);
    await service.getAllShifts({
      scheduleId: 1,
      departmentId: 3,
      startDate: '2026-05-01',
      endDate: '2026-05-31',
      status: 'open',
    });
    const sql = execute.mock.calls[0][0] as string;
    expect(sql).toMatch(/s\.schedule_id = \?/);
    expect(sql).toMatch(/s\.department_id = \?/);
    expect(sql).toMatch(/s\.date >= \?/);
    expect(sql).toMatch(/s\.date <= \?/);
    expect(sql).toMatch(/s\.status = \?/);
  });
});

describe('ShiftService.deleteShift', () => {
  it('throws when no row matched', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null]) // the shift's lock
      .mockResolvedValueOnce([[], null]) // no records
      .mockResolvedValue([{ affectedRows: 0 }, null]); // every delete
    const service = new ShiftService(pool);
    await expect(service.deleteShift(99)).rejects.toThrow('Shift not found');
  });
});

describe('ShiftService.getShiftStatistics', () => {
  it('returns aggregate counts for a schedule', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        {
          total: 10,
          assigned: 7,
          fully_staffed: 6,
          understaffed: 4,
          overstaffed: 0,
        },
      ],
      null,
    ]);
    const service = new ShiftService(pool);
    const stats = await service.getShiftStatistics(1);
    expect(stats.total).toBe(10);
    expect(stats.assigned).toBe(7);
    expect(stats.unassigned).toBe(3);
    expect(stats.fullyStaffed).toBe(6);
  });
});
