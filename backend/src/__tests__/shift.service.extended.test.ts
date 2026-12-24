/**
 * Extended ShiftService coverage targeting:
 *   - getShiftById row mapping (with skills + assignments)
 *   - getAllShifts mapping
 *   - updateShift dynamic field building (incl. requiredSkills)
 *   - deleteShift happy path
 *   - createShiftsFromTemplate (refusals, day filter, skipped days, skill propagation)
 *   - getUnassignedShifts and getShiftsByDateRange
 *
 * @author Luca Ostinelli
 */

import { ShiftService } from '../services/ShiftService';
import { assertPlaceable, findUnplaceable, lockPersons } from '../services/placement';
import { lockOpenShifts } from '../services/archivedSchedules';
import { NotFoundError, PlacementRefusedError } from '../errors';
import { driverDate } from './helpers/driverDate';

// Who is told about a change is shiftNotices.test.ts's subject; here the change just runs.
jest.mock('../services/shiftNotices', () => ({
  withShiftNotices: (_pool: unknown, _conn: unknown, _shiftIds: unknown, _actorId: unknown, change: () => unknown) => change(),
}));

// The refusal of an archived schedule is archivedSchedules.test.ts's subject.
jest.mock('../services/archivedSchedules', () => ({
  ...jest.requireActual('../services/archivedSchedules'),
  lockOpenShifts: jest.fn(),
}));

// What fits a person is placement.test.ts's subject; here the check is told what to answer.
jest.mock('../services/placement', () => ({
  lockPersons: jest.fn(),
  findUnplaceable: jest.fn(async () => []),
  assertPlaceable: jest.fn(),
}));

type Tuple = [unknown, unknown];

const buildShiftRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  schedule_id: 1,
  department_id: 3,
  department_name: 'Emergency',
  template_id: null,
  date: '2026-05-01',
  start_time: '08:00',
  end_time: '16:00',
  min_staff: 1,
  max_staff: 5,
  notes: null,
  status: 'open',
  schedule_name: 'May',
  assigned_staff: 0,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const skillRow = {
  owner_id: 1,
  skill_id: 4,
  name: 'CPR',
  min_proficiency: 2,
  min_qualified_level: 5,
  min_qualified_staff: 1,
};

const assignmentRow = {
  id: 1,
  shift_id: 1,
  user_id: 7,
  status: 'pending',
  assigned_at: 't',
  confirmed_at: null,
  notes: null,
  first_name: 'A',
  last_name: 'B',
  email: 'a@b',
};

const templateRow = {
  id: 1,
  name: 'Morning',
  description: 'd',
  department_id: 3,
  start_time: '08:00',
  end_time: '16:00',
  min_staff: 1,
  max_staff: 4,
  is_active: 1,
  created_at: 't',
  updated_at: 't',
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
  const getConnection = jest.fn().mockResolvedValue(conn);
  return { pool: { execute, getConnection } as never, execute, conn };
};

describe('ShiftService.getShiftById (full mapping)', () => {
  it('returns mapped shift with skills + assignments', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildShiftRow()], null] as Tuple)
      .mockResolvedValueOnce([[skillRow], null] as Tuple)
      .mockResolvedValueOnce([[assignmentRow], null] as Tuple);
    const svc = new ShiftService(pool);
    const r = await svc.getShiftById(1);
    expect(r?.requiredSkills).toEqual([
      { skillId: 4, skillName: 'CPR', minProficiency: 2, minQualifiedLevel: 5, minQualifiedStaff: 1 },
    ]);
    expect(r?.assignments?.length).toBe(1);
  });

  it('bubbles error', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftService(pool);
    await expect(svc.getShiftById(1)).rejects.toThrow(/boom/);
  });
});

describe('ShiftService.getAllShifts', () => {
  it('returns mapped shifts when filters omitted', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildShiftRow()], null] as Tuple);
    const svc = new ShiftService(pool);
    const r = await svc.getAllShifts();
    expect(r.length).toBe(1);
  });

  it('bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftService(pool);
    await expect(svc.getAllShifts()).rejects.toThrow(/boom/);
  });
});

describe('ShiftService.updateShift', () => {
  const STORED = { schedule_id: 1, date: driverDate('2026-05-01'), start_time: '08:00:00', end_time: '16:00:00' };
  const OPEN_MAY = { status: 'draft', start_date: driverDate('2026-05-01'), end_date: driverDate('2026-05-31') };

  it('updates dynamic fields and refreshes', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[STORED], null]) // the shift, locked
      .mockResolvedValueOnce([[OPEN_MAY], null])
      .mockResolvedValueOnce([[{ id: 40, user_id: 7 }, { id: 41, user_id: 8 }], null]) // its people
      .mockResolvedValueOnce([[buildShiftRow()], null]) // the entry of the audit log
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    const before = [{ userId: 7, shiftId: 1, message: 'already absent', violations: [] }];
    (findUnplaceable as jest.Mock).mockResolvedValueOnce(before);
    execute
      .mockResolvedValueOnce([[buildShiftRow()], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ShiftService(pool);
    const r = await svc.updateShift(1, {
      date: '2026-05-02',
      startTime: '07:00',
      endTime: '15:00',
      minStaff: 2,
      maxStaff: 6,
      status: 'open',
      notes: 'note',
    } as never);
    expect(r.id).toBe(1);
    // Moved, so its people are locked before anything is read, and are judged
    // against how they fitted before the update.
    expect(lockPersons).toHaveBeenCalledWith(conn, [7, 8]);
    const locks = [lockOpenShifts, lockPersons].map((fn) => (fn as jest.Mock).mock.invocationCallOrder[0]);
    expect(locks[0]).toBeLessThan(locks[1]);
    const people = [
      { userId: 7, shiftId: 1 },
      { userId: 8, shiftId: 1 },
    ];
    expect(findUnplaceable).toHaveBeenCalledWith(conn, people, { moving: [40, 41] });
    expect(assertPlaceable).toHaveBeenCalledWith(conn, people, { moving: [40, 41], before });
    const update = conn.execute.mock.invocationCallOrder[4];
    expect((findUnplaceable as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(update);
    expect((assertPlaceable as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(update);
  });

  it.each([
    ['only the notes change', { notes: 'note' }],
    ['the form sends the stored times back', { date: '2026-05-01', startTime: '08:00', endTime: '16:00' }],
  ])('does not check the people of a shift that stays where it is: %s', async (_case, edit) => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[STORED], null])
      .mockResolvedValueOnce([[OPEN_MAY], null])
      .mockResolvedValueOnce([[buildShiftRow()], null]) // the entry of the audit log
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute
      .mockResolvedValueOnce([[buildShiftRow()], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    await new ShiftService(pool).updateShift(1, edit);
    expect(lockPersons).not.toHaveBeenCalled();
    expect(assertPlaceable).toHaveBeenCalledWith(conn, [], { moving: [], before: [] });
  });

  it('takes the move back when someone no longer fits', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[STORED], null])
      .mockResolvedValueOnce([[OPEN_MAY], null])
      .mockResolvedValueOnce([[{ id: 40, user_id: 7 }], null])
      .mockResolvedValueOnce([[buildShiftRow()], null]) // the entry of the audit log
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    (assertPlaceable as jest.Mock).mockRejectedValueOnce(new PlacementRefusedError('Ann cannot take it', 7, []));
    await expect(new ShiftService(pool).updateShift(1, { startTime: '09:00' })).rejects.toThrow(/Ann cannot take it/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('updates required skills (replace path)', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[STORED], null]) // the shift, locked
      .mockResolvedValueOnce([[OPEN_MAY], null])
      .mockResolvedValueOnce([[buildShiftRow()], null]) // the entry of the audit log
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // delete existing skills
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // insert new skill
    execute
      .mockResolvedValueOnce([[buildShiftRow()], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ShiftService(pool);
    const r = await svc.updateShift(1, {
      requiredSkills: [{ skillId: 9, minProficiency: 3 }, { skillId: 8, minQualifiedLevel: 4, minQualifiedStaff: 2 }],
    });
    expect(r.id).toBe(1);
    expect(conn.execute.mock.calls[4][1]).toEqual([1, 9, 3, null, null, 1, 8, null, 4, 2]);
  });

  it('throws when refresh returns null', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[STORED], null])
      .mockResolvedValueOnce([[OPEN_MAY], null])
      .mockResolvedValueOnce([[buildShiftRow()], null]) // the entry of the audit log
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ShiftService(pool);
    await expect(svc.updateShift(1, { status: 'open' })).rejects.toThrow(
      /Shift not found after update/
    );
  });

  it('takes everyone off a shift it cancels, unless it was worked (#1289)', async () => {
    const { pool, conn, execute } = makePool();
    const cancel = (worked: unknown[]) => {
      conn.execute
        .mockResolvedValueOnce([[STORED], null])
        .mockResolvedValueOnce([[OPEN_MAY], null])
        .mockResolvedValueOnce([[buildShiftRow()], null]) // the entry of the audit log
        .mockResolvedValueOnce([worked, null]);
      execute.mockResolvedValueOnce([[buildShiftRow({ status: 'cancelled' })], null] as Tuple).mockResolvedValue([[], null] as Tuple);
      return new ShiftService(pool).updateShift(1, { status: 'cancelled' });
    };
    const freed = () => conn.execute.mock.calls.filter(([sql]) => String(sql).startsWith('UPDATE shift_assignments'));

    await expect(cancel([{ 1: 1 }])).rejects.toThrow(/already worked this shift/);
    expect(freed()).toEqual([]);
    expect(conn.rollback).toHaveBeenCalled();

    expect((await cancel([])).status).toBe('cancelled');
    expect(freed()).toHaveLength(1);
    expect(assertPlaceable).not.toHaveBeenCalled();
  });

  it('answers 404 for a shift that is not there', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    await expect(new ShiftService(pool).updateShift(1, { notes: 'note' })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('ShiftService.deleteShift with records', () => {
  it('refuses, and deletes nothing', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ 1: 1 }], null]);
    await expect(new ShiftService(pool).deleteShift(1)).rejects.toThrow(/cannot be deleted/);
    expect(lockOpenShifts).toHaveBeenCalledWith(conn, [1]);
    expect(conn.execute).toHaveBeenCalledTimes(1);
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('ShiftService.deleteShift happy', () => {
  it('returns true', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null]) // no records
      .mockResolvedValueOnce([[buildShiftRow()], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // delete shift_assignments
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // delete shift_skills
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // delete shift
    const svc = new ShiftService(pool);
    expect(await svc.deleteShift(1)).toBe(true);
  });
});

describe('ShiftService.createShiftsFromTemplate', () => {
  const draft = {
    department_id: 3,
    status: 'draft',
    start_date: driverDate('2026-03-01'),
    end_date: driverDate('2026-05-31'),
  };
  /** The reads in the order the service makes them, then every write. */
  const poolWith = ({ schedule = {}, template = [templateRow], skills = [], taken = [] }: {
    schedule?: Partial<typeof draft>;
    template?: object[];
    skills?: object[];
    taken?: object[];
  }) => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ ...draft, ...schedule }], null])
      .mockResolvedValueOnce([template, null])
      .mockResolvedValueOnce([skills, null])
      .mockResolvedValueOnce([taken, null])
      .mockResolvedValue([{ insertId: 11 }, null]);
    return { svc: new ShiftService(pool), conn };
  };
  const inserted = (conn: ReturnType<typeof makePool>['conn'], table: string) =>
    conn.execute.mock.calls.filter(([sql]) => sql.includes(`INSERT INTO ${table} (`)).map(([, params]) => params);
  // 2026-03-23 .. 2026-04-05 spans the European daylight-saving change
  // (29 March), where a local-time walk has a 23-hour day.
  const mondays = { templateId: 1, startDate: '2026-03-23', endDate: '2026-04-05', daysOfWeek: [1] };

  it('creates a shift with its skills on each chosen weekday, both ends included', async () => {
    const { svc, conn } = poolWith({ skills: [skillRow] });
    const result = await svc.createShiftsFromTemplate(5, mondays, 9);
    expect(inserted(conn, 'shifts').map((params) => params[3])).toEqual(['2026-03-23', '2026-03-30']);
    expect(inserted(conn, 'shift_skills')).toEqual([[11, 4, 2, 5, 1], [11, 4, 2, 5, 1]]);
    expect(result).toEqual({ shiftIds: [11, 11], skippedDates: [] });
  });

  it('skips and reports a day that already has a shift of the template', async () => {
    const { svc, conn } = poolWith({ taken: [{ date: driverDate('2026-03-23') }] });
    const result = await svc.createShiftsFromTemplate(5, mondays, 9);
    expect(inserted(conn, 'shifts').map((params) => params[3])).toEqual(['2026-03-30']);
    expect(result.skippedDates).toEqual(['2026-03-23']);
  });

  it('creates nothing when no day matches', async () => {
    const { svc } = poolWith({});
    const friday = { ...mondays, startDate: '2026-05-01', endDate: '2026-05-01' };
    expect(await svc.createShiftsFromTemplate(5, friday, 9)).toEqual({ shiftIds: [], skippedDates: [] });
  });

  it.each([
    ['a missing or inactive template', { template: [] }, /template not found/],
    ["another department's template", { template: [{ ...templateRow, department_id: 4 }] }, /schedule's department/],
    ['a published schedule', { schedule: { status: 'published' } }, /draft/],
    ['an archived schedule', { schedule: { status: 'archived' } }, /draft/],
    ['a range starting before the schedule', { schedule: { start_date: driverDate('2026-03-24') } }, /schedule's period/],
    ['a range ending after the schedule', { schedule: { end_date: driverDate('2026-04-04') } }, /schedule's period/],
  ])('refuses %s and writes nothing', async (_case, rows, message) => {
    const { svc, conn } = poolWith(rows);
    await expect(svc.createShiftsFromTemplate(5, mondays, 9)).rejects.toThrow(message);
    expect(inserted(conn, 'shifts')).toEqual([]);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('refuses a missing schedule', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    await expect(new ShiftService(pool).createShiftsFromTemplate(5, mondays, 9)).rejects.toThrow(/Schedule not found/);
  });

  it('refuses more shifts than one call may create', async () => {
    const { svc } = poolWith({ schedule: { end_date: driverDate('2027-12-31') } });
    const everyDay = { ...mondays, endDate: '2027-12-31', daysOfWeek: [0, 1, 2, 3, 4, 5, 6] };
    await expect(svc.createShiftsFromTemplate(5, everyDay, 9)).rejects.toThrow(/At most 366/);
  });
});

describe('ShiftService.getUnassignedShifts', () => {
  it('with scheduleId filter', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildShiftRow()], null] as Tuple);
    const svc = new ShiftService(pool);
    const r = await svc.getUnassignedShifts(1);
    expect(r.length).toBe(1);
    expect(execute.mock.calls[0][0]).toMatch(/s\.schedule_id = \?/);
  });

  it('without scheduleId filter', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildShiftRow()], null] as Tuple);
    const svc = new ShiftService(pool);
    const r = await svc.getUnassignedShifts();
    expect(r.length).toBe(1);
  });

  it('bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftService(pool);
    await expect(svc.getUnassignedShifts()).rejects.toThrow(/boom/);
  });
});

describe('ShiftService.getShiftsByDateRange / BySchedule / ByDepartment', () => {
  it('all forward to getAllShifts', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([[buildShiftRow()], null] as Tuple);
    const svc = new ShiftService(pool);
    expect((await svc.getShiftsByDateRange('2026-05-01', '2026-05-31')).length).toBe(1);
    expect((await svc.getShiftsByDateRange('2026-05-01', '2026-05-31', 3)).length).toBe(1);
    expect((await svc.getShiftsBySchedule(1)).length).toBe(1);
    expect((await svc.getShiftsByDepartment(3)).length).toBe(1);
  });
});

describe('ShiftService.getShiftStatistics', () => {
  it('handles empty schedule (no scheduleId filter)', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [{ total: 0, assigned: 0, fully_staffed: 0, understaffed: 0, overstaffed: 0 }],
      null,
    ] as Tuple);
    const svc = new ShiftService(pool);
    const s = await svc.getShiftStatistics();
    expect(s.total).toBe(0);
  });

  it('bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftService(pool);
    await expect(svc.getShiftStatistics(1)).rejects.toThrow(/boom/);
  });
});

