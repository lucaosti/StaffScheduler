/**
 * Extended ScheduleService coverage targeting:
 *   - createSchedule guards (missing createdBy, happy path with mapping)
 *   - getScheduleById row mapping
 *   - updateSchedule (every branch + archived rejection + missing schedule)
 *   - deleteSchedule happy path + missing schedule
 *   - getScheduleStatistics (zero + non-zero coverage math)
 *   - getScheduleShifts mapping
 *   - duplicateSchedule happy + missing source
 *   - getSchedulesByDateRange / Department / User and getScheduleWithShifts
 *
 * @author Luca Ostinelli
 */

import { ScheduleService } from '../services/ScheduleService';
import { driverDate } from './helpers/driverDate';

type Tuple = [unknown, unknown];

const buildScheduleRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'May 2026',
  description: '',
  department_id: 3,
  department_name: 'Emergency',
  start_date: '2026-05-01',
  end_date: '2026-05-31',
  status: 'draft',
  published_at: null,
  notes: null,
  created_at: 't',
  updated_at: 't',
  total_shifts: 0,
  total_assignments: 0,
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

describe('ScheduleService.createSchedule (extended)', () => {
  it('throws when createdBy is missing', async () => {
    const { pool } = makePool();
    const svc = new ScheduleService(pool);
    await expect(
      svc.createSchedule({
        name: 'X',
        departmentId: 3,
        startDate: '2026-05-01',
        endDate: '2026-05-31',
      } as never)
    ).rejects.toThrow(/createdBy is required/);
  });

  it('inserts and returns a mapped schedule on the happy path', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 3 }], null]) // department exists
      .mockResolvedValueOnce([[], null]) // no overlap
      .mockResolvedValueOnce([{ insertId: 11 }, null]); // INSERT
    execute.mockResolvedValueOnce([[buildScheduleRow({ id: 11 })], null] as Tuple);
    const svc = new ScheduleService(pool);
    const out = await svc.createSchedule({
      createdBy: 1,
      name: 'May',
      departmentId: 3,
      startDate: '2026-05-01',
      endDate: '2026-05-31',
      notes: 'note',
    } as never);
    expect(out.id).toBe(11);
  });

  it('throws when post-insert lookup returns nothing', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 3 }], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([{ insertId: 12 }, null]);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ScheduleService(pool);
    await expect(
      svc.createSchedule({
        createdBy: 1,
        name: 'X',
        departmentId: 3,
        startDate: '2026-05-01',
        endDate: '2026-05-31',
      } as never)
    ).rejects.toThrow(/Failed to retrieve created schedule/);
  });
});

describe('ScheduleService.getScheduleById', () => {
  it('returns mapped schedule when found', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildScheduleRow({ total_shifts: 5, total_assignments: 4 })], null] as Tuple);
    const svc = new ScheduleService(pool);
    const out = await svc.getScheduleById(1);
    expect(out?.totalShifts).toBe(5);
    expect(out?.totalAssignments).toBe(4);
  });

  it('bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ScheduleService(pool);
    await expect(svc.getScheduleById(1)).rejects.toThrow(/boom/);
  });
});

describe('ScheduleService.updateSchedule', () => {
  it('throws when schedule does not exist', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    const svc = new ScheduleService(pool);
    await expect(svc.updateSchedule(1, { name: 'X' } as never)).rejects.toThrow(/Schedule not found/);
  });

  it('blocks editing of archived schedules', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ status: 'archived' }], null]);
    const svc = new ScheduleService(pool);
    await expect(svc.updateSchedule(1, { name: 'X' } as never)).rejects.toThrow(/archived/);
  });

  it('persists each provided field', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'draft', department_id: 3 }], null])
      .mockResolvedValueOnce([[], null]) // no overlap
      .mockResolvedValueOnce([[{ outside: 0 }], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValueOnce([[buildScheduleRow({ name: 'New' })], null] as Tuple);
    const svc = new ScheduleService(pool);
    const out = await svc.updateSchedule(1, {
      name: 'New',
      startDate: '2026-05-02',
      endDate: '2026-05-30',
      notes: 'n',
    });
    expect(conn.execute.mock.calls[3][1]).toEqual(['New', '2026-05-02', '2026-05-30', 'n', 1]);
    expect(out.name).toBe('New');
  });

  it('does not check the period again when the dates are the stored ones', async () => {
    const { pool, conn, execute } = makePool();
    const stored = { start_date: driverDate('2026-05-01'), end_date: driverDate('2026-05-31') };
    conn.execute
      .mockResolvedValueOnce([[{ status: 'draft', department_id: 3, ...stored }], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValueOnce([[buildScheduleRow({ name: 'New' })], null] as Tuple);
    await new ScheduleService(pool).updateSchedule(1, { name: 'New', startDate: '2026-05-01', endDate: '2026-05-31' });
    expect(conn.execute).toHaveBeenCalledTimes(3); // the read, the update and its audit entry
  });

  it('refuses a period that leaves shifts outside', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'draft', department_id: 3, start_date: driverDate('2026-05-01') }], null])
      .mockResolvedValueOnce([[], null]) // no overlap
      .mockResolvedValueOnce([[{ outside: 2 }], null]);
    await expect(new ScheduleService(pool).updateSchedule(1, { endDate: '2026-05-10' })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('2 shift(s)'),
    });
    expect(conn.execute.mock.calls[2][1]).toEqual([1, '2026-05-01', '2026-05-10']);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('throws when schedule disappears after update', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'draft' }], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ScheduleService(pool);
    await expect(svc.updateSchedule(1, { name: 'X' } as never)).rejects.toThrow(
      /Schedule not found after update/
    );
  });
});

describe('ScheduleService.deleteSchedule', () => {
  it('throws when schedule does not exist', async () => {
    const { pool, conn, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    conn.execute.mockResolvedValueOnce([[], null]);
    const svc = new ScheduleService(pool);
    await expect(svc.deleteSchedule(1)).rejects.toThrow(/Schedule not found/);
  });

  it('deletes a draft schedule, once its shifts and then the schedule are locked', async () => {
    const { pool, conn, execute } = makePool();
    execute.mockResolvedValueOnce([[{ id: 10 }, { id: 11 }], null]);
    conn.execute
      .mockResolvedValueOnce([[{ schedule_id: 1 }, { schedule_id: 1 }], null])
      .mockResolvedValueOnce([[{ status: 'draft' }], null])
      .mockResolvedValueOnce([[{ status: 'draft' }], null])
      .mockResolvedValueOnce([[], null]) // no records
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // DELETE assignments
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // DELETE skills
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // DELETE shifts
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // DELETE schedule
    const svc = new ScheduleService(pool);
    expect(await svc.deleteSchedule(1)).toBe(true);
    expect(conn.execute.mock.calls.slice(0, 2).map(([sql]) => sql)).toEqual([
      'SELECT schedule_id FROM shifts WHERE id IN (10,11) ORDER BY id FOR UPDATE',
      'SELECT status FROM schedules WHERE id IN (1) ORDER BY id FOR UPDATE',
    ]);
  });
});

describe('ScheduleService.getScheduleStatistics', () => {
  it('returns 0 coverage when totals are 0', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [{ total_shifts: 0, total_staff_needed: 0, total_assignments: 0 }],
      null,
    ] as Tuple);
    const svc = new ScheduleService(pool);
    const s = await svc.getScheduleStatistics(1);
    expect(s.coveragePercentage).toBe(0);
  });

  it('computes coverage percentage and bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            total_shifts: 10,
            total_staff_needed: 20,
            total_assignments: 10,
            fully_staffed: 4,
            understaffed: 5,
            overstaffed: 1,
            empty_shifts: 0,
          },
        ],
        null,
      ] as Tuple)
      .mockRejectedValueOnce(new Error('boom'));
    const svc = new ScheduleService(pool);
    expect((await svc.getScheduleStatistics(1)).coveragePercentage).toBe(50);
    await expect(svc.getScheduleStatistics(1)).rejects.toThrow(/boom/);
  });
});

describe('ScheduleService.getScheduleShifts', () => {
  it('groups the assignment rows under their shift and bubbles errors', async () => {
    const { pool, execute } = makePool();
    const shift = {
      schedule_id: 1,
      date: driverDate('2026-08-06'),
      start_time: '09:00:00',
      end_time: '17:00:00',
      min_staff: 1,
      max_staff: 2,
      status: 'open',
      department_id: 3,
      department_name: 'X',
    };
    const ada = { assignment_id: 50, user_id: 7, assignment_status: 'pending', first_name: 'Ada', last_name: 'Lovelace' };
    const grace = { assignment_id: 51, user_id: 8, assignment_status: 'confirmed', first_name: 'Grace', last_name: 'Hopper' };
    execute
      .mockResolvedValueOnce([
        [
          { id: 1, ...shift, ...grace },
          { id: 1, ...shift, ...ada },
          { id: 2, ...shift, assignment_id: null },
        ],
        null,
      ] as Tuple)
      .mockRejectedValueOnce(new Error('boom'));
    const svc = new ScheduleService(pool);
    expect(await svc.getScheduleShifts(1)).toEqual([
      expect.objectContaining({
        id: 1,
        date: '2026-08-06',
        assignedStaff: 2,
        assignments: [
          { id: 51, shiftId: 1, userId: 8, userName: 'Grace Hopper', shiftDate: '2026-08-06', status: 'confirmed' },
          { id: 50, shiftId: 1, userId: 7, userName: 'Ada Lovelace', shiftDate: '2026-08-06', status: 'pending' },
        ],
      }),
      expect.objectContaining({ id: 2, assignedStaff: 0, assignments: [] }),
    ]);
    await expect(svc.getScheduleShifts(1)).rejects.toThrow(/boom/);
  });
});

describe('ScheduleService.duplicateSchedule', () => {
  const JUNE = { name: 'New', startDate: '2026-06-01', endDate: '2026-06-30' };

  it('rolls back when source is missing', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    const svc = new ScheduleService(pool);
    await expect(svc.duplicateSchedule(1, JUNE, 7)).rejects.toThrow(
      /Source schedule not found/
    );
  });

  it('clones and returns the new schedule', async () => {
    const { pool, conn, execute } = makePool();
    const source = {
      id: 1,
      name: 'Old',
      department_id: 3,
      created_by: 1,
      start_date: '2026-05-01',
    };
    conn.execute
      .mockResolvedValueOnce([[source], null]) // source schedule
      .mockResolvedValueOnce([[{ id: 3 }], null]) // department exists
      .mockResolvedValueOnce([[], null]) // no overlap
      .mockResolvedValueOnce([{ insertId: 99 }, null]) // new schedule insert
      .mockResolvedValueOnce([
        [
          {
            id: 5,
            department_id: 3,
            template_id: null,
            date: '2026-05-01',
            start_time: '08:00',
            end_time: '16:00',
            min_staff: 1,
            max_staff: 4,
            notes: null,
          },
        ],
        null,
      ]) // shifts
      .mockResolvedValueOnce([{ insertId: 100 }, null]) // new shift insert
      .mockResolvedValueOnce([[{ skill_id: 1 }], null]) // shift skills
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // INSERT shift_skills
    execute.mockResolvedValueOnce([[buildScheduleRow({ id: 99 })], null] as Tuple);
    const svc = new ScheduleService(pool);
    const out = await svc.duplicateSchedule(1, JUNE, 7);
    expect(out.id).toBe(99);
  });

  // The happy-path test above only checks the returned id, and its fixture
  // hands DATE columns back as strings — a shape mysql2 never produces. Both
  // together hid a shift landing one day early on every server not running in
  // UTC: the offset was a difference between a UTC-midnight instant and a
  // local-midnight one, and the result was rendered with `toISOString()`.
  describe('date shifting', () => {
    const cloneWith = async (
      sourceStart: string,
      shiftDay: string,
      newStart: string
    ): Promise<unknown> => {
      const { pool, conn, execute } = makePool();
      conn.execute
        .mockResolvedValueOnce([
          [{ id: 1, name: 'Old', department_id: 3, created_by: 1, start_date: driverDate(sourceStart) }],
          null,
        ])
        .mockResolvedValueOnce([[{ id: 3 }], null]) // department exists
        .mockResolvedValueOnce([[], null]) // no overlap
        .mockResolvedValueOnce([{ insertId: 99 }, null])
        .mockResolvedValueOnce([
          [
            {
              id: 5,
              department_id: 3,
              template_id: null,
              date: driverDate(shiftDay),
              start_time: '08:00',
              end_time: '16:00',
              min_staff: 1,
              max_staff: 4,
              notes: null,
            },
          ],
          null,
        ])
        .mockResolvedValueOnce([{ insertId: 100 }, null])
        .mockResolvedValueOnce([[], null]);
      execute.mockResolvedValueOnce([[buildScheduleRow({ id: 99 })], null] as Tuple);
      await new ScheduleService(pool).duplicateSchedule(1, { name: 'New', startDate: newStart, endDate: '2026-12-31' }, 7);
      // 6th statement on the connection is the shift INSERT; its 4th bound
      // value is the shifted date.
      return conn.execute.mock.calls[5][1][3];
    };

    it('keeps a shift the same number of days after the new start', async () => {
      // Third day of May becomes the third day of June.
      expect(await cloneWith('2026-05-01', '2026-05-03', '2026-06-01')).toBe('2026-06-03');
    });

    it('leaves the date untouched when the period does not move', async () => {
      expect(await cloneWith('2026-05-01', '2026-05-01', '2026-05-01')).toBe('2026-05-01');
    });

    it('shifts backwards when the copy starts earlier than the source', async () => {
      expect(await cloneWith('2026-05-10', '2026-05-12', '2026-05-03')).toBe('2026-05-05');
    });

    it('counts calendar days across a daylight-saving change', async () => {
      // Both the European (29 March) and the North American (8 March) spring
      // transitions fall inside this span, so one day in it is 23 hours long
      // wherever the suite runs. Whole days must still be whole days.
      expect(await cloneWith('2026-03-01', '2026-03-30', '2026-04-01')).toBe('2026-04-30');
    });
  });

  it('throws when post-clone lookup fails', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 1, name: 'Old', department_id: 3, created_by: 1, start_date: '2026-05-01' }], null])
      .mockResolvedValueOnce([[{ id: 3 }], null]) // department exists
      .mockResolvedValueOnce([[], null]) // no overlap
      .mockResolvedValueOnce([{ insertId: 99 }, null])
      .mockResolvedValueOnce([[], null]); // no shifts to clone
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ScheduleService(pool);
    await expect(svc.duplicateSchedule(1, JUNE, 7)).rejects.toThrow(
      /Failed to retrieve cloned schedule/
    );
  });
});

describe('ScheduleService convenience helpers', () => {
  it('getSchedulesByDateRange / Department forward', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([[buildScheduleRow()], null] as Tuple);
    const svc = new ScheduleService(pool);
    expect((await svc.getSchedulesByDateRange('2026-05-01', '2026-05-31')).length).toBe(1);
    expect((await svc.getSchedulesByDateRange('2026-05-01', '2026-05-31', 3)).length).toBe(1);
    expect((await svc.getSchedulesByDepartment(3)).length).toBe(1);
  });

  it('getSchedulesByUser returns mapped schedules; bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildScheduleRow({ id: 1 })], null] as Tuple) // single batched query
      .mockRejectedValueOnce(new Error('boom'));
    const svc = new ScheduleService(pool);
    const out = await svc.getSchedulesByUser(7);
    expect(out.length).toBe(1);
    await expect(svc.getSchedulesByUser(7)).rejects.toThrow(/boom/);
  });

  it('getScheduleWithShifts returns null when not found, returns shifts otherwise, bubbles errors', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ScheduleService(pool);
    expect(await svc.getScheduleWithShifts(99)).toBeNull();

    execute
      .mockResolvedValueOnce([[buildScheduleRow()], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const out = await svc.getScheduleWithShifts(1);
    expect(out?.shifts).toEqual([]);

    execute.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.getScheduleWithShifts(1)).rejects.toThrow(/boom/);
  });
});

describe('ScheduleService.archiveSchedule error path', () => {
  it('throws when schedule disappears after archiving', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'published' }], null])
      .mockResolvedValueOnce([[], null]) // open assignments
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]) // undecided plans
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ScheduleService(pool);
    await expect(svc.archiveSchedule(1)).rejects.toThrow(/Schedule not found after archiving/);
  });
});

describe('ScheduleService.publishSchedule error path', () => {
  it('throws when schedule disappears after publishing', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([[{ assignment_id: null }], null]);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ScheduleService(pool);
    await expect(svc.publishSchedule(1)).rejects.toThrow(/Schedule not found after publishing/);
  });
});
