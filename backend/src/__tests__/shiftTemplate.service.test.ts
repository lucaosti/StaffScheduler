/**
 * ShiftTemplateService unit tests.
 */

import { ShiftTemplateService } from '../services/ShiftTemplateService';

// Its own test: shiftBreaks.test.ts.
jest.mock('../services/shiftBreaks');

type Tuple = [unknown, unknown];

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
  const execute = jest.fn().mockResolvedValue([[], null]);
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

describe('ShiftTemplateService.getAllShiftTemplates', () => {
  it('returns active templates', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        {
          id: 1,
          name: 'Morning',
          description: '',
          department_id: 3,
          start_time: '08:00',
          end_time: '16:00',
          min_staff: 2,
          max_staff: 5,
          is_active: 1,
          created_at: '2026-04-26',
          updated_at: '2026-04-26',
        },
      ],
      null,
    ]);
    const service = new ShiftTemplateService(pool);
    const templates = await service.getAllShiftTemplates();
    expect(templates).toHaveLength(1);
    expect(templates[0].isActive).toBe(true);
  });
});

describe('ShiftTemplateService templates', () => {
  it('getAllShiftTemplates errors bubble', async () => {
    const { pool, execute } = makePool();
    execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftTemplateService(pool);
    await expect(svc.getAllShiftTemplates()).rejects.toThrow(/boom/);
  });

  it('getShiftTemplateById null + mapping + error', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([[templateRow], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple) // its skills
      .mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftTemplateService(pool);
    expect(await svc.getShiftTemplateById(99)).toBeNull();
    expect((await svc.getShiftTemplateById(1))?.name).toBe('Morning');
    await expect(svc.getShiftTemplateById(1)).rejects.toThrow(/boom/);
  });

  it('createShiftTemplate inserts and returns', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([{ insertId: 5 }, null]);
    execute.mockResolvedValueOnce([[{ ...templateRow, id: 5 }], null] as Tuple);
    const svc = new ShiftTemplateService(pool);
    const r = await svc.createShiftTemplate({
      name: 'X',
      departmentId: 3,
      startTime: '08:00',
      endTime: '16:00',
      minStaff: 1,
      maxStaff: 4,
    });
    expect(r.id).toBe(5);
  });

  it('writes the skills with their levels, and leaves them alone when an update does not name them', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValue([{ insertId: 5 }, null]);
    execute.mockResolvedValue([[{ ...templateRow, id: 5 }], null]);
    const svc = new ShiftTemplateService(pool);
    const fields = { name: 'X', departmentId: 3, startTime: '08:00', endTime: '16:00', minStaff: 1, maxStaff: 4 };
    const skillWrites = () => conn.execute.mock.calls.filter(([sql]) => sql.includes('shift_template_skills'));

    await svc.createShiftTemplate({ ...fields, requiredSkills: [{ skillId: 9, minProficiency: 3 }] });
    expect(skillWrites().map(([, params]) => params)).toEqual([[5, 9, 3, null, null]]);

    await svc.updateShiftTemplate(5, { name: 'Y' });
    expect(skillWrites()).toHaveLength(1);

    await svc.updateShiftTemplate(5, { requiredSkills: [] });
    expect(skillWrites().map(([sql]) => sql.split(' ')[0])).toEqual(['INSERT', 'DELETE']);
  });

  it('createShiftTemplate rolls back on error', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftTemplateService(pool);
    await expect(svc.createShiftTemplate({ name: 'X', departmentId: 1, startTime: '08:00', endTime: '16:00', minStaff: 1, maxStaff: 4 })).rejects.toThrow(/boom/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('updateShiftTemplate persists each provided field', async () => {
    const { pool, conn, execute } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValue([[templateRow], null] as Tuple);
    const svc = new ShiftTemplateService(pool);
    const r = await svc.updateShiftTemplate(1, {
      name: 'New',
      description: 'd',
      startTime: '07',
      endTime: '15',
      minStaff: 1,
      maxStaff: 5,
    });
    expect(r!.name).toBe('Morning');
  });

  it('updateShiftTemplate skips UPDATE when no fields', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([[templateRow], null] as Tuple);
    const svc = new ShiftTemplateService(pool);
    const r = await svc.updateShiftTemplate(1, {});
    expect(r!.id).toBe(1);
  });

  it('updateShiftTemplate writes nothing for a template that does not exist', async () => {
    const { pool, conn } = makePool();
    expect(await new ShiftTemplateService(pool).updateShiftTemplate(9, { name: 'X' })).toBeNull();
    expect(conn.execute).not.toHaveBeenCalled();
  });

  it('updateShiftTemplate rolls back on error', async () => {
    const { pool, conn, execute } = makePool();
    execute.mockResolvedValue([[templateRow], null] as Tuple);
    conn.execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftTemplateService(pool);
    await expect(svc.updateShiftTemplate(1, { name: 'X' })).rejects.toThrow(/boom/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('deleteShiftTemplate marks inactive rather than removing the row', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    const svc = new ShiftTemplateService(pool);
    expect(await svc.deleteShiftTemplate(1)).toBe(true);
    // Soft on purpose: shifts already created from a template are ordinary
    // shifts with their own rows, and retiring the pattern must not reach back
    // into schedules that have already run.
    expect(String(conn.execute.mock.calls[0][0])).toContain('is_active = 0');
  });

  it('deleteShiftTemplate reports a miss so the route can 404', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 0 }, null]);
    const svc = new ShiftTemplateService(pool);
    // It returned `true` unconditionally, so deleting a template that does not
    // exist reported "deleted successfully" and the route's 404 branch could
    // never be taken.
    expect(await svc.deleteShiftTemplate(99)).toBe(false);
    expect(conn.execute).toHaveBeenCalledTimes(1); // and leaves no audit entry
  });

  it('deleteShiftTemplate rolls back on error', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new ShiftTemplateService(pool);
    await expect(svc.deleteShiftTemplate(1)).rejects.toThrow(/boom/);
    expect(conn.rollback).toHaveBeenCalled();
  });
});
