/**
 * PayrollExportService unit tests.
 */

import { ConflictError } from '../errors';
import { PayrollExportService } from '../services/PayrollExportService';

type Tuple = [unknown, unknown];

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute } as never, execute };
};

describe('PayrollExportService.buildBatch', () => {
  it('sums the closed periods inside the range and omits people without hours', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        { user_id: 1, full_name: 'Anna Demo', email: 'anna@example.com', total_hours: '45.50', overtime_hours: '5.50', night_hours: '8.00', sunday_hours: '0.00' },
      ],
      null,
    ] as Tuple);

    const batch = await new PayrollExportService(pool).buildBatch('2026-05-01', '2026-05-31');

    expect(batch).toEqual({
      rangeStart: '2026-05-01',
      rangeEnd: '2026-05-31',
      lines: [
        { userId: 1, fullName: 'Anna Demo', email: 'anna@example.com', totalHours: 45.5, overtimeHours: 5.5, nightHours: 8, sundayHours: 0 },
      ],
    });
    // The zero-hours filter is a HAVING clause, not a JS-side filter.
    expect(execute.mock.calls[0][0]).toMatch(/HAVING SUM\(l\.total_hours\) > 0/);
    expect(execute.mock.calls[0][1]).toEqual(['2026-05-01', '2026-05-31']);
  });

  it('refuses a range without closed hours', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    await expect(new PayrollExportService(pool).buildBatch('2026-05-01', '2026-05-31')).rejects.toThrow(ConflictError);
  });
});

describe('PayrollExportService job CRUD', () => {
  it('creates a job and re-reads it', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ user_id: 1 }], null] as Tuple) // closed hours
      .mockResolvedValueOnce([{ insertId: 9 }, null] as Tuple)
      .mockResolvedValueOnce([
        [
          {
            id: 9,
            provider: 'gusto',
            range_start: '2026-05-01',
            range_end: '2026-05-31',
            status: 'pending',
            attempts: 0,
            provider_reference: null,
            last_error: null,
            created_by: 1,
            created_at: 'x',
            processed_at: null,
          },
        ],
        null,
      ] as Tuple);

    const job = await new PayrollExportService(pool).createJob('gusto', '2026-05-01', '2026-05-31', 1);
    expect(job).toMatchObject({ id: 9, provider: 'gusto', status: 'pending' });
  });

  it('throws when the newly inserted job cannot be re-read', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ user_id: 1 }], null] as Tuple) // closed hours
      .mockResolvedValueOnce([{ insertId: 9 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);

    await expect(
      new PayrollExportService(pool).createJob('gusto', '2026-05-01', '2026-05-31', 1)
    ).rejects.toThrow('Failed to create payroll export job');
  });

  it('getById returns null for an unknown job', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    expect(await new PayrollExportService(pool).getById(99)).toBeNull();
  });

  it('list returns jobs newest first', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        {
          id: 1,
          provider: 'gusto',
          range_start: '2026-05-01',
          range_end: '2026-05-31',
          status: 'sent',
          attempts: 1,
          provider_reference: 'run_1',
          last_error: null,
          created_by: 1,
          created_at: 'x',
          processed_at: 'y',
        },
      ],
      null,
    ] as Tuple);
    const jobs = await new PayrollExportService(pool).list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].providerReference).toBe('run_1');
  });
});
