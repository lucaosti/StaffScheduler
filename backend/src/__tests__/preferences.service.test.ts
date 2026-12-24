/**
 * PreferencesService unit tests (F07).
 */

import { PreferencesService } from '../services/PreferencesService';

const buildRow = (overrides: Record<string, unknown> = {}) => ({
  user_id: 7,
  max_hours_per_week: 40,
  min_hours_per_week: 0,
  max_consecutive_days: 5,
  notes: null,
  updated_at: '2026-04-26T12:00:00.000Z',
  ...overrides,
});

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute } as never, execute };
};

describe('PreferencesService.getByUserId', () => {
  it('returns null when no row exists', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    const service = new PreferencesService(pool);
    expect(await service.getByUserId(7)).toBeNull();
  });
});

describe('PreferencesService.getWithLimits', () => {
  const withPreferences = (rows: unknown[]) => {
    const { pool, execute } = makePool();
    execute.mockImplementation(async (sql: string) => [sql.includes('FROM user_preferences') ? rows : [], null]);
    return new PreferencesService(pool).getWithLimits(7);
  };

  it('returns the stored values beside the limits they lead to', async () => {
    const { preferences, limits } = await withPreferences([buildRow({ max_hours_per_week: 24 })]);
    expect(preferences?.maxHoursPerWeek).toBe(24);
    expect(limits).toEqual({
      maxHoursPerWeek: { value: 24, source: 'person' },
      maxConsecutiveDays: { value: 5, source: 'person' },
      minRestHoursBetweenShifts: { value: 8, source: 'default' },
    });
  });

  it('gives the limits of someone with nothing stored', async () => {
    const { preferences, limits } = await withPreferences([]);
    expect(preferences).toBeNull();
    expect(limits.maxHoursPerWeek).toEqual({ value: 40, source: 'default' });
  });
});

describe('PreferencesService.upsert', () => {
  it('rejects negative max hours per week', async () => {
    const { pool } = makePool();
    const service = new PreferencesService(pool);
    await expect(service.upsert(7, { maxHoursPerWeek: -1 })).rejects.toThrow(/positive/);
  });

  it('rejects when min > max', async () => {
    const { pool } = makePool();
    const service = new PreferencesService(pool);
    await expect(
      service.upsert(7, { maxHoursPerWeek: 30, minHoursPerWeek: 40 })
    ).rejects.toThrow(/cannot exceed/);
  });

  it('rejects out-of-range maxConsecutiveDays', async () => {
    const { pool } = makePool();
    const service = new PreferencesService(pool);
    await expect(service.upsert(7, { maxConsecutiveDays: 0 })).rejects.toThrow(/between 1 and 14/);
    await expect(service.upsert(7, { maxConsecutiveDays: 99 })).rejects.toThrow(/between 1 and 14/);
  });

  it('inserts a fresh row with defaults when none exists', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null]) // first getByUserId
      .mockResolvedValueOnce([{ insertId: 1, affectedRows: 1 }, null]) // INSERT
      .mockResolvedValueOnce([[buildRow()], null]); // refreshed get

    const service = new PreferencesService(pool);
    const result = await service.upsert(7, { maxHoursPerWeek: 40 });
    expect(result.userId).toBe(7);
    expect(execute.mock.calls[1][0]).toMatch(/INSERT INTO user_preferences/);
  });

  it('updates an existing row in place', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([[buildRow({ max_hours_per_week: 36 })], null]);

    const service = new PreferencesService(pool);
    const result = await service.upsert(7, { maxHoursPerWeek: 36 });
    expect(result.maxHoursPerWeek).toBe(36);
    expect(execute.mock.calls[1][0]).toMatch(/UPDATE user_preferences/);
  });
});

describe('PreferencesService shift preferences', () => {
  const makeConn = () => {
    const conn = {
      beginTransaction: jest.fn(),
      commit: jest.fn(),
      rollback: jest.fn(),
      release: jest.fn(),
      execute: jest.fn().mockResolvedValue([[], null]),
      query: jest.fn().mockResolvedValue([{}, null]),
    };
    return { conn, service: new PreferencesService({ getConnection: async () => conn } as never) };
  };

  it('reads the list of the person', async () => {
    const { pool, execute } = makePool();
    const rows = [{ weekday: 1, timeOfDay: 'morning', wish: 'preferred' }];
    execute.mockResolvedValueOnce([rows, null]);
    expect(await new PreferencesService(pool).getShiftPreferences(7)).toEqual({ preferences: rows });
    expect(execute.mock.calls[0][1]).toEqual([7]);
  });

  it('replaces the list in one transaction', async () => {
    const { conn, service } = makeConn();
    await service.replaceShiftPreferences(7, {
      preferences: [{ weekday: 1, timeOfDay: 'morning', wish: 'preferred' }],
    });
    expect(conn.execute.mock.calls.at(-1)).toEqual([expect.stringMatching(/DELETE FROM user_shift_preferences/), [7]]);
    expect(conn.query).toHaveBeenCalledWith(expect.stringMatching(/INSERT INTO user_shift_preferences/), [
      [[7, 1, 'morning', 'preferred']],
    ]);
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });

  it('inserts nothing for an empty list, and still commits the removal', async () => {
    const { conn, service } = makeConn();
    await service.replaceShiftPreferences(7, { preferences: [] });
    expect(conn.query).not.toHaveBeenCalled();
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });

  it('keeps the old list when the new one cannot be written', async () => {
    const { conn, service } = makeConn();
    conn.query.mockRejectedValue(new Error('db'));
    await expect(
      service.replaceShiftPreferences(7, { preferences: [{ weekday: 1, timeOfDay: 'night', wish: 'avoided' }] })
    ).rejects.toThrow('db');
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.commit).not.toHaveBeenCalled();
  });
});
