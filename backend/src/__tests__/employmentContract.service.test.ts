/**
 * Employment contracts: effective-dated working-time limits.
 *
 * The behaviour worth testing here is the RESOLUTION, not the CRUD. A schedule
 * spans weeks, so a contract change can fall inside its period, and the answer
 * to "which limits applied?" is what decides whether a generated schedule is
 * legal. Getting it wrong in the permissive direction produces schedules that
 * breach a limit which was in force while they ran.
 *
 * @author Luca Ostinelli
 */

import { EmploymentContractService } from '../services/EmploymentContractService';
import { NotFoundError, ValidationError } from '../errors';
import { driverDate } from './helpers/driverDate';

export {};

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute } as never, execute };
};

const contractRow = (over: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'Full time',
  description: null,
  is_active: 1,
  max_hours_per_week: 40,
  min_hours_per_week: 0,
  max_hours_per_day: 8,
  max_consecutive_days: 5,
  min_hours_between_shifts: 11,
  min_consecutive_days_off: 2,
  min_days_off_per_period: 3,
  ...over,
});

describe('resolveLimitsForPeriod', () => {
  it('returns the contract in force over the period', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ user_id: 7, ...contractRow() }], []]);

    const { limits } = await new EmploymentContractService(pool).resolveForPeriod(
      [7],
      '2033-04-01',
      '2033-04-30'
    );

    expect(limits.get(7)).toEqual({
      maxHoursPerWeek: 40,
      maxConsecutiveDays: 5,
      minHoursBetweenShifts: 11,
    });
  });

  it('returns each contract with its own dates and limits, not merged (#934)', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        {
          user_id: 7,
          ...contractRow({ max_hours_per_day: 6 }),
          assignment_from: driverDate('2033-01-01'),
          assignment_to: driverDate('2033-04-15'),
        },
        {
          user_id: 7,
          ...contractRow({ id: 2, max_hours_per_day: null, min_consecutive_days_off: null, min_days_off_per_period: null }),
          assignment_from: driverDate('2033-04-16'),
          assignment_to: null,
        },
      ],
      [],
    ]);

    const { contracts } = await new EmploymentContractService(pool).resolveForPeriod(
      [7],
      '2033-04-01',
      '2033-04-30'
    );

    expect(contracts.get(7)).toEqual([
      expect.objectContaining({
        from: '2033-01-01',
        to: '2033-04-15',
        minHoursPerWeek: 0,
        maxHoursPerDay: 6,
        minConsecutiveDaysOff: 2,
        minDaysOffPerPeriod: 3,
      }),
      expect.objectContaining({
        from: '2033-04-16',
        to: '9999-12-31',
        maxHoursPerDay: null,
        minConsecutiveDaysOff: null,
        minDaysOffPerPeriod: null,
      }),
    ]);
  });

  /**
   * The case the whole design exists for. Someone moving from full-time to
   * part-time mid-period must not be scheduled all period under whichever
   * contract happens to be picked. Taking the tightest bound in force at any
   * point is conservative in the direction that matters: it can under-schedule
   * someone whose limits ROSE, but never produces a schedule breaching a limit
   * that applied while it ran.
   */
  it('takes the tightest upper bound when the period spans a contract change', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        { user_id: 7, ...contractRow({ id: 1, max_hours_per_week: 40, max_consecutive_days: 5 }) },
        { user_id: 7, ...contractRow({ id: 2, max_hours_per_week: 20, max_consecutive_days: 3 }) },
      ],
      [],
    ]);

    const { limits } = await new EmploymentContractService(pool).resolveForPeriod(
      [7],
      '2033-04-01',
      '2033-04-30'
    );

    expect(limits.get(7)).toMatchObject({ maxHoursPerWeek: 20, maxConsecutiveDays: 3 });
  });

  /**
   * A MINIMUM is tightened by RAISING it, not lowering it. Getting this
   * backwards would relax a rest requirement — the direction that produces an
   * illegal schedule rather than a merely inconvenient one.
   */
  it('tightens lower bounds upward, not downward', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        { user_id: 7, ...contractRow({ id: 1, min_hours_between_shifts: 8 }) },
        { user_id: 7, ...contractRow({ id: 2, min_hours_between_shifts: 12 }) },
      ],
      [],
    ]);

    const { limits } = await new EmploymentContractService(pool).resolveForPeriod(
      [7],
      '2033-04-01',
      '2033-04-30'
    );

    expect(limits.get(7)).toMatchObject({ minHoursBetweenShifts: 12 });
  });

  /**
   * `null` means "this contract does not constrain it", which must LOSE to any
   * number: a contract silent on a limit cannot loosen one that another
   * contract in the same period does set.
   */
  it('lets a stated limit win over an unstated one', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        { user_id: 7, ...contractRow({ id: 1, max_hours_per_week: null, max_consecutive_days: null }) },
        { user_id: 7, ...contractRow({ id: 2, max_hours_per_week: 24, max_consecutive_days: 3 }) },
      ],
      [],
    ]);

    const { limits } = await new EmploymentContractService(pool).resolveForPeriod(
      [7],
      '2033-04-01',
      '2033-04-30'
    );

    expect(limits.get(7)).toMatchObject({ maxHoursPerWeek: 24, maxConsecutiveDays: 3 });
  });

  it('maps every unstated limit to null, not just the ones other tests happen to null', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        {
          user_id: 7,
          ...contractRow({
            min_hours_per_week: null,
            max_consecutive_days: null,
            min_hours_between_shifts: null,
            min_consecutive_days_off: null,
            min_days_off_per_period: null,
          }),
        },
      ],
      [],
    ]);

    const { limits, contracts } = await new EmploymentContractService(pool).resolveForPeriod(
      [7],
      '2033-04-01',
      '2033-04-30'
    );

    expect(limits.get(7)).toMatchObject({ maxConsecutiveDays: null, minHoursBetweenShifts: null });
    expect(contracts.get(7)).toEqual([
      expect.objectContaining({
        minHoursPerWeek: null,
        minConsecutiveDaysOff: null,
        minDaysOffPerPeriod: null,
      }),
    ]);
  });

  it('lets an earlier stated limit win over a later unstated one', async () => {
    // The reverse of "lets a stated limit win over an unstated one": here the
    // FIRST contract in force states the limit and the SECOND is silent on it,
    // exercising the other side of `tighter`/`tighterLowerBound`'s null checks.
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        { user_id: 7, ...contractRow({ id: 1, max_hours_per_week: 40, min_hours_between_shifts: 11 }) },
        { user_id: 7, ...contractRow({ id: 2, max_hours_per_week: null, min_hours_between_shifts: null }) },
      ],
      [],
    ]);

    const { limits } = await new EmploymentContractService(pool).resolveForPeriod(
      [7],
      '2033-04-01',
      '2033-04-30'
    );

    expect(limits.get(7)).toMatchObject({ maxHoursPerWeek: 40, minHoursBetweenShifts: 11 });
  });

  it('omits users with no contract rather than inventing limits', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], []]);

    const { limits } = await new EmploymentContractService(pool).resolveForPeriod(
      [7, 8],
      '2033-04-01',
      '2033-04-30'
    );

    // "No contract" is not the same as "a contract with no limits"; callers
    // apply their own defaults, and conflating the two here would hide which
    // employees are actually unconstrained.
    expect(limits.size).toBe(0);
  });

  it('does not query at all for an empty user list', async () => {
    const { pool, execute } = makePool();
    const { limits } = await new EmploymentContractService(pool).resolveForPeriod(
      [],
      '2033-04-01',
      '2033-04-30'
    );
    expect(limits.size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('inlines only integer ids', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], []]);
    await new EmploymentContractService(pool).resolveForPeriod(
      [7, NaN, 9] as number[],
      '2033-04-01',
      '2033-04-30'
    );
    // An IN list cannot be a single bound parameter, so the ids are
    // interpolated — which is only safe because non-integers are dropped
    // first. The dates remain bound.
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toContain('IN (7,9)');
    expect(params).toEqual(['2033-04-30', '2033-04-01']);
  });

  it('does not query when every id is non-integer', async () => {
    const { pool, execute } = makePool();
    const { limits } = await new EmploymentContractService(pool).resolveForPeriod(
      [NaN, 1.5] as number[],
      '2033-04-01',
      '2033-04-30'
    );
    expect(limits.size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('assign', () => {
  it('rejects a period overlapping an existing assignment', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ id: 3 }], []]); // an overlapping row exists

    await expect(
      new EmploymentContractService(pool).assign({
        userId: 7,
        contractId: 2,
        effectiveFrom: '2033-04-01',
        effectiveTo: null,
      })
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects an end before the start', async () => {
    const { pool } = makePool();
    await expect(
      new EmploymentContractService(pool).assign({
        userId: 7,
        contractId: 2,
        effectiveFrom: '2033-04-30',
        effectiveTo: '2033-04-01',
      })
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('treats an open-ended assignment as overlapping anything after it', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ id: 3 }], []]);

    await expect(
      new EmploymentContractService(pool).assign({
        userId: 7,
        contractId: 2,
        effectiveFrom: '2040-01-01',
      })
    ).rejects.toBeInstanceOf(ValidationError);

    // `effective_to IS NULL` means still in force, so the comparison has to
    // substitute a far-future date rather than treating NULL as "ended".
    const [sql] = execute.mock.calls[0];
    expect(sql).toContain("COALESCE(effective_to, '9999-12-31')");
  });
});

describe('contract CRUD', () => {
  const row = contractRow();

  it('lists contracts', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[row], []]);
    const all = await new EmploymentContractService(pool).list();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: 1, name: 'Full time', isActive: true });
  });

  it('throws NotFoundError for an unknown id', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], []]);
    await expect(new EmploymentContractService(pool).getById(99)).rejects.toBeInstanceOf(
      NotFoundError
    );
  });

  it('creates a contract, defaulting unstated limits to null', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ insertId: 5 }, []])
      .mockResolvedValueOnce([[contractRow({ id: 5 })], []]);

    await new EmploymentContractService(pool).create({ name: 'Casual' });

    const [, params] = execute.mock.calls[0];
    // `null` is "this contract does not constrain it" — distinct from zero, so
    // an unstated limit must not become one.
    expect(params).toEqual(['Casual', null, null, null, null, null, null, null, null]);
  });

  it('keeps current values for fields an update omits', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[row], []]) // current
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([[contractRow({ max_hours_per_week: 24 })], []]);

    await new EmploymentContractService(pool).update(1, { maxHoursPerWeek: 24 });

    const [, params] = execute.mock.calls[1];
    // name, description, isActive, weekly, minWeekly, daily, consecutive,
    // rest-between-shifts, consecutive-days-off, days-off-per-period, id
    expect(params).toEqual(['Full time', null, true, 24, 0, 8, 5, 11, 2, 3, 1]);
  });

  it('applies an override for every other limit field the patch supplies', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[row], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([[contractRow()], []]);

    await new EmploymentContractService(pool).update(1, {
      minHoursPerWeek: 10,
      maxConsecutiveDays: 6,
      minHoursBetweenShifts: 12,
      minConsecutiveDaysOff: 3,
      minDaysOffPerPeriod: 4,
    });

    const [, params] = execute.mock.calls[1];
    expect(params).toEqual(['Full time', null, true, 40, 10, 8, 6, 12, 3, 4, 1]);
  });

  it('distinguishes clearing a limit from omitting it', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[row], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([[contractRow({ max_hours_per_day: null })], []]);

    await new EmploymentContractService(pool).update(1, { maxHoursPerDay: null });

    const [, params] = execute.mock.calls[1];
    // Explicit null must clear the daily cap, not be treated as "unchanged" —
    // `?? current` would have kept 8 and made the field impossible to unset.
    expect(params[5]).toBeNull();
  });

  it('returns a user contract history with dates normalised to YYYY-MM-DD', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        {
          id: 3,
          user_id: 7,
          contract_id: 1,
          contract_name: 'Full time',
          effective_from: driverDate('2033-01-01'),
          effective_to: null,
        },
      ],
      [],
    ]);

    const history = await new EmploymentContractService(pool).assignmentsForUser(7);
    expect(history[0]).toEqual({
      id: 3,
      userId: 7,
      contractId: 1,
      contractName: 'Full time',
      effectiveFrom: '2033-01-01',
      effectiveTo: null,
    });
  });

  it('assigns a contract when the period is free', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], []]) // no overlap
      .mockResolvedValueOnce([{ insertId: 4 }, []])
      .mockResolvedValueOnce([
        [
          {
            id: 4,
            user_id: 7,
            contract_id: 2,
            contract_name: 'Part time',
            effective_from: '2033-04-01',
            effective_to: '2033-06-30',
          },
        ],
        [],
      ]);

    const created = await new EmploymentContractService(pool).assign({
      userId: 7,
      contractId: 2,
      effectiveFrom: '2033-04-01',
      effectiveTo: '2033-06-30',
    });
    expect(created).toMatchObject({ id: 4, contractId: 2 });
  });

  it('throws when the newly created assignment cannot be found in the re-read history', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], []]) // no overlap
      .mockResolvedValueOnce([{ insertId: 4 }, []])
      .mockResolvedValueOnce([[], []]); // re-read comes back empty — no id 4

    await expect(
      new EmploymentContractService(pool).assign({
        userId: 7,
        contractId: 2,
        effectiveFrom: '2033-04-01',
        effectiveTo: '2033-06-30',
      })
    ).rejects.toThrow('Failed to retrieve contract assignment after insert');
  });
});
