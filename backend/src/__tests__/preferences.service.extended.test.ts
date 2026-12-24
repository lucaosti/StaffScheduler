/**
 * Extended PreferencesService tests: `minHoursPerWeek < 0` → 'must be non-negative'.
 */

import { PreferencesService } from '../services/PreferencesService';

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute } as never, execute };
};

const buildRow = (overrides: Record<string, unknown> = {}) => ({
  user_id: 7,
  max_hours_per_week: 40,
  min_hours_per_week: 0,
  max_consecutive_days: 5,
  notes: null,
  updated_at: '2026-04-26T12:00:00.000Z',
  ...overrides,
});

describe('PreferencesService.upsert — minHoursPerWeek validation', () => {
  it('rejects a negative minHoursPerWeek', async () => {
    const { pool } = makePool();
    const service = new PreferencesService(pool);
    await expect(service.upsert(7, { minHoursPerWeek: -1 })).rejects.toThrow(/must be non-negative/);
  });

  it('accepts minHoursPerWeek of 0 (boundary)', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null])
      .mockResolvedValueOnce([[buildRow({ min_hours_per_week: 0 })], null]);

    const service = new PreferencesService(pool);
    const result = await service.upsert(7, { minHoursPerWeek: 0 });
    expect(result.minHoursPerWeek).toBe(0);
  });
});
