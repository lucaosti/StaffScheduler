/**
 * ScheduleService unit tests.
 */

import { ScheduleService } from '../services/ScheduleService';
import { driverDate } from './helpers/driverDate';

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
  created_at: '2026-04-26',
  updated_at: '2026-04-26',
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

describe('ScheduleService.createSchedule', () => {
  it('rejects when end_date is before start_date', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ id: 3 }], null]); // department exists
    const service = new ScheduleService(pool);
    await expect(
      service.createSchedule({
        createdBy: 1,
        name: 'X',
        departmentId: 3,
        startDate: '2026-05-31',
        endDate: '2026-05-01',
      } as never)
    ).rejects.toThrow(/End date must not be before start date/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('accepts a schedule of a single day', async () => {
    const { pool, execute, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 3 }], null]) // department exists
      .mockResolvedValueOnce([[], null]) // no overlapping schedule
      .mockResolvedValueOnce([{ insertId: 7 }, null]);
    execute.mockResolvedValueOnce([[buildScheduleRow({ id: 7 })], null]);
    const created = await new ScheduleService(pool).createSchedule({
      createdBy: 1,
      name: 'One day',
      departmentId: 3,
      startDate: '2026-05-01',
      endDate: '2026-05-01',
    } as never);
    expect(created.id).toBe(7);
    expect(conn.commit).toHaveBeenCalled();
  });

  it('refuses an invalid department', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]); // department lookup empty
    const service = new ScheduleService(pool);
    await expect(
      service.createSchedule({
        createdBy: 1,
        name: 'X',
        departmentId: 999,
        startDate: '2026-05-01',
        endDate: '2026-05-31',
      } as never)
    ).rejects.toThrow(/Department not found/);
  });

  it('rolls back when an overlapping schedule already exists', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 3 }], null]) // department exists
      .mockResolvedValueOnce([[{ id: 5 }], null]); // overlapping row
    const service = new ScheduleService(pool);
    await expect(
      service.createSchedule({
        createdBy: 1,
        name: 'Overlap',
        departmentId: 3,
        startDate: '2026-05-01',
        endDate: '2026-05-31',
      } as never)
    ).rejects.toThrow(/already exists/);
  });
});

describe('ScheduleService.getScheduleById', () => {
  it('returns null when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    const service = new ScheduleService(pool);
    expect(await service.getScheduleById(99)).toBeNull();
  });
});

describe('ScheduleService.publishSchedule', () => {
  it('rolls back when the schedule has no shifts', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]).mockResolvedValueOnce([[], null]);
    const service = new ScheduleService(pool);
    await expect(service.publishSchedule(1)).rejects.toThrow(/no shifts/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('refuses a schedule that is not a draft, before pinning or telling anyone', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 0 }, null]);
    await expect(new ScheduleService(pool).publishSchedule(1)).rejects.toMatchObject({ status: 409 });
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.execute).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('marks status = published when at least one shift exists', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([[{ assignment_id: null }], null]);
    execute
      .mockResolvedValueOnce([[buildScheduleRow({ status: 'published' })], null])
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // audit.write's INSERT
      .mockResolvedValueOnce([[], null]); // assigned users for the publish notification fan-out
    const service = new ScheduleService(pool);
    const out = await service.publishSchedule(1);
    expect(out.status).toBe('published');
    expect(conn.commit).toHaveBeenCalled();
  });

  it('dispatches a schedule.published webhook event (#315)', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([[{ assignment_id: null }], null]);
    execute
      .mockResolvedValueOnce([[buildScheduleRow({ status: 'published' })], null])
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // audit.write's INSERT
      .mockResolvedValueOnce([[], null]) // assigned users for the publish notification fan-out
      .mockResolvedValueOnce([[{ id: 1, event_types: 'schedule.published' }], null]) // WebhookService.dispatch: matching subscriptions
      .mockResolvedValueOnce([{ insertId: 1 }, null]); // INSERT webhook_deliveries

    await new ScheduleService(pool).publishSchedule(1, 9);
    // Dispatch is fire-and-forget (.catch, not awaited) — flush microtasks.
    await Promise.resolve();
    await Promise.resolve();

    const dispatchInsert = execute.mock.calls.find((c) => /INSERT INTO webhook_deliveries/.test(c[0]));
    expect(dispatchInsert).toBeDefined();
    expect(dispatchInsert![1][1]).toBe('schedule.published');
    expect(JSON.parse(dispatchInsert![1][2])).toMatchObject({ scheduleId: 1 });
  });

  it('does not let a webhook dispatch failure surface — publishSchedule already resolved (#315)', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([[{ assignment_id: null }], null]);
    execute
      .mockResolvedValueOnce([[buildScheduleRow({ status: 'published' })], null])
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // audit.write's INSERT
      .mockResolvedValueOnce([[], null]) // assigned users for the publish notification fan-out
      .mockRejectedValueOnce(new Error('subscriptions table unavailable')); // WebhookService.dispatch's own SELECT

    const result = await new ScheduleService(pool).publishSchedule(1, 9);
    // Dispatch is fire-and-forget (.catch, not awaited) — flush microtasks so
    // the rejection is observed by dispatch's own .catch, not by Jest as an
    // unhandled rejection.
    await Promise.resolve();
    await Promise.resolve();

    expect(result.status).toBe('published');
  });

  /**
   * Publishing is what makes an assignment a COMMITMENT. The pin column was
   * added for this write and never got it: the migration backfilled schedules
   * already published, so every schedule published afterwards handed the
   * optimizer an empty pinned set — the disruption objective had nothing to
   * charge and the re-solve diff was permanently empty. Nothing failed; the
   * machinery was simply never given input.
   */
  it('pins the schedule\'s live assignments in the same transaction', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // status
      .mockResolvedValueOnce([[{ assignment_id: 30 }, { assignment_id: null }, { assignment_id: 31 }], null])
      .mockResolvedValueOnce([{ affectedRows: 2 }, null]); // pin
    execute
      .mockResolvedValueOnce([[buildScheduleRow({ status: 'published' })], null])
      .mockResolvedValueOnce([{ insertId: 1 }, null])
      .mockResolvedValueOnce([[], null]);

    await new ScheduleService(pool).publishSchedule(1);

    const [sql] = conn.execute.mock.calls[2];
    expect(sql).toContain('is_pinned = TRUE');
    expect(sql).toContain('id IN (30,31)');
    // The schedule is locked already, so the shifts may not be (#1260).
    expect(sql).not.toContain('shifts');
    // On the transaction's connection, not the pool: a crash between the
    // status change and the pin would leave a live schedule the optimizer is
    // free to reshuffle.
    expect(conn.commit).toHaveBeenCalled();
  });

  it('does not pin declined or cancelled assignments', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([[{ assignment_id: 30 }], null])
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]);
    execute
      .mockResolvedValueOnce([[buildScheduleRow({ status: 'published' })], null])
      .mockResolvedValueOnce([{ insertId: 1 }, null])
      .mockResolvedValueOnce([[], null]);

    await new ScheduleService(pool).publishSchedule(1);

    // Nobody is relying on an assignment they declined, and pinning it would
    // ask the optimizer to preserve work nobody is doing. Asked twice, as one
    // may be declined between the read and the update.
    expect(conn.execute.mock.calls[1][0]).toContain("sa.status IN ('pending', 'confirmed')");
    expect(conn.execute.mock.calls[2][0]).toContain("status IN ('pending', 'confirmed')");
  });
});

/**
 * Choosing which schedule this one continues from.
 *
 * The default — the most recent published schedule for the department — covers
 * the ordinary case. The column exists for the case it cannot decide: several
 * generations covering the same period, where which one actually happened is a
 * manager's judgement.
 */
describe('ScheduleService predecessor', () => {
  it('records an explicit choice on create', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 3 }], null]) // department exists
      .mockResolvedValueOnce([[], null]) // no overlap
      .mockResolvedValueOnce([[{ department_id: 3, start_date: '2026-04-01' }], null]) // predecessor
      .mockResolvedValueOnce([{ insertId: 9 }, null]);
    execute.mockResolvedValueOnce([[buildScheduleRow({ id: 9 })], null]);

    await new ScheduleService(pool).createSchedule({
      name: 'May',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
      departmentId: 3,
      createdBy: 1,
      previousScheduleId: 5,
    });

    const [, params] = conn.execute.mock.calls[3];
    expect(params[params.length - 1]).toBe(5);
  });

  it('refuses a predecessor in another department', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 3 }], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([[{ department_id: 99, start_date: '2026-04-01' }], null]);

    // Continuity is about the same people; another department's schedule says
    // nothing about how this one's month ended.
    await expect(
      new ScheduleService(pool).createSchedule({
        name: 'May',
        startDate: '2026-05-01',
        endDate: '2026-05-31',
        departmentId: 3,
        createdBy: 1,
        previousScheduleId: 5,
      })
    ).rejects.toThrow(/same department/);
  });

  it('refuses a predecessor that starts after this schedule', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 3 }], null])
      .mockResolvedValueOnce([[], null])
      .mockResolvedValueOnce([[{ department_id: 3, start_date: '2026-06-01' }], null]);

    await expect(
      new ScheduleService(pool).createSchedule({
        name: 'May',
        startDate: '2026-05-01',
        endDate: '2026-05-31',
        departmentId: 3,
        createdBy: 1,
        previousScheduleId: 5,
      })
    ).rejects.toThrow(/cannot start after/);
  });

  it('refuses a schedule continuing from itself', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'draft', department_id: 3, start_date: '2026-05-01' }], null]);

    await expect(
      new ScheduleService(pool).updateSchedule(9, { previousScheduleId: 9 })
    ).rejects.toThrow(/cannot continue from itself/);
  });

  it('treats an explicit null as restoring the default, not as a rejection', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'draft' }], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValueOnce([[buildScheduleRow({ id: 9 })], null]);

    await new ScheduleService(pool).updateSchedule(9, { previousScheduleId: null });

    // Null is written without validation: there is nothing to validate, and
    // the server resolves the default from then on.
    const [sql, params] = conn.execute.mock.calls[1];
    expect(sql).toContain('previous_schedule_id = ?');
    expect(params[0]).toBeNull();
  });
});

describe('ScheduleService.getPredecessorCandidates', () => {
  const candidateRows = [
    { id: 7, name: 'April (abandoned)', start_date: driverDate('2026-04-01'), end_date: driverDate('2026-04-30'), status: 'archived' },
    { id: 6, name: 'April', start_date: driverDate('2026-04-01'), end_date: driverDate('2026-04-30'), status: 'published' },
  ];

  it('flags the default and the recorded choice', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ department_id: 3, start_date: driverDate('2026-05-01'), previous_schedule_id: null }], null])
      .mockResolvedValueOnce([candidateRows, null]);

    const out = await new ScheduleService(pool).getPredecessorCandidates(9);

    // Archived generations are listed on purpose: an abandoned one for the
    // period is precisely what the choice may be between.
    expect(out.map((c) => c.id)).toEqual([7, 6]);
    expect(out.find((c) => c.id === 6)?.isDefault).toBe(true);
    expect(out.find((c) => c.id === 7)?.isDefault).toBe(false);
    expect(out.every((c) => !c.isCurrent)).toBe(true);
  });

  it('marks nothing as default once a choice has been recorded', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ department_id: 3, start_date: driverDate('2026-05-01'), previous_schedule_id: 7 }], null])
      .mockResolvedValueOnce([candidateRows, null]);

    const out = await new ScheduleService(pool).getPredecessorCandidates(9);
    expect(out.find((c) => c.id === 7)?.isCurrent).toBe(true);
    // The default is what would be used if nothing were chosen; showing it
    // alongside an actual choice would suggest two answers.
    expect(out.every((c) => !c.isDefault)).toBe(true);
  });

  it('throws for an unknown schedule', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    await expect(new ScheduleService(pool).getPredecessorCandidates(99)).rejects.toThrow(
      /Schedule not found/
    );
  });
});

describe('ScheduleService.archiveSchedule', () => {
  it('marks a draft/published schedule with no open assignments as archived', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'published', is_over: 0 }], null]) // SELECT status ... FOR UPDATE
      .mockResolvedValueOnce([[], null]) // open assignments
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]) // undecided plans
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // UPDATE
    execute.mockResolvedValueOnce([[buildScheduleRow({ status: 'archived' })], null]);
    const service = new ScheduleService(pool);
    const out = await service.archiveSchedule(1);
    expect(out.status).toBe('archived');
  });

  it('refuses to archive a schedule with open assignments before it is over', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'published', is_over: 0 }], null])
      .mockResolvedValueOnce([[{ id: 1 }, { id: 2 }], null]);
    const service = new ScheduleService(pool);
    await expect(service.archiveSchedule(1)).rejects.toThrow(/2 assignment\(s\) on it are still open/);
    expect(conn.rollback).toHaveBeenCalled();
    expect(conn.execute).toHaveBeenCalledTimes(2);
  });

  it('closes the open assignments of a schedule that is over, and records how many', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ status: 'published', is_over: 1 }], null])
      .mockResolvedValueOnce([[{ id: 1 }, { id: 2 }, { id: 3 }], null])
      .mockResolvedValueOnce([{ affectedRows: 2 }, null]) // completed
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // expired
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]) // undecided plans
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // UPDATE
    execute.mockResolvedValueOnce([[buildScheduleRow({ status: 'archived' })], null]);
    await new ScheduleService(pool).archiveSchedule(1, 9);
    const audit = execute.mock.calls.find((c) => /INSERT INTO audit_logs/.test(c[0]))!;
    expect(audit[1]).toContain(JSON.stringify({ id: 1, status: 'archived', completed: 2, expired: 1 }));
  });

  it('refuses to archive an already-archived schedule', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ status: 'archived' }], null]);
    const service = new ScheduleService(pool);
    await expect(service.archiveSchedule(1)).rejects.toThrow("Cannot archive schedule in 'archived' status");
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('throws not found when the schedule does not exist', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    const service = new ScheduleService(pool);
    await expect(service.archiveSchedule(999)).rejects.toThrow('Schedule not found');
  });
});

describe('ScheduleService.getAllSchedules', () => {
  it('layers filters', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildScheduleRow()], null]);
    const service = new ScheduleService(pool);
    await service.getAllSchedules({
      departmentId: 3,
      status: 'draft',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });
    const [, params] = execute.mock.calls[0];
    expect(params).toEqual([3, 'draft', '2026-05-01', '2026-05-31']);
  });
});

describe('ScheduleService.deleteSchedule', () => {
  it('refuses to delete a published schedule', async () => {
    const { pool, conn, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]); // no shifts
    conn.execute.mockResolvedValueOnce([[{ status: 'published' }], null]);
    const service = new ScheduleService(pool);
    await expect(service.deleteSchedule(1)).rejects.toThrow(/Only draft schedules can be deleted/);
  });
});

describe('ScheduleService.generateOptimizedSchedule', () => {
  it('delegates to AutoScheduleService.generate', async () => {
    const { pool } = makePool();
    // The lazy require pattern in the service makes mocking via jest.mock
    // tricky; we use a property override to inject a fake AutoScheduleService.
    const fakeAuto = {
      generate: jest.fn().mockResolvedValue({
        scheduleId: 1,
        assignmentsCreated: 25,
        totalShifts: 30,
        coveragePercentage: 83,
        status: 'completed',
      }),
    };
    jest.doMock('../services/AutoScheduleService', () => ({
      AutoScheduleService: jest.fn().mockImplementation(() => fakeAuto),
    }));
    // Re-import to pick up the mock.
    jest.resetModules();

    const { ScheduleService: Reloaded } = require('../services/ScheduleService');
    const service = new Reloaded(pool);
    const out = await service.generateOptimizedSchedule(1, 99);
    expect(out.assignmentsCreated).toBe(25);
  });
});
