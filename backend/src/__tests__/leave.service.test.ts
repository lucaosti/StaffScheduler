/**
 * LeaveService: what a period uses of a year's leave, and the entitlements and
 * public holidays it is counted from.
 *
 * @author Luca Ostinelli
 */

import { LeavePeriod, LeaveService } from '../services/LeaveService';
import { driverDate } from './helpers/driverDate';

const makeService = (...results: unknown[]) => {
  const execute = jest.fn();
  results.forEach((result) => execute.mockResolvedValueOnce([result, null]));
  return { service: new LeaveService({ execute } as never), execute };
};

const period = (startDate: string, endDate = startDate, over: Partial<LeavePeriod> = {}): LeavePeriod => ({
  userId: 7,
  startDate,
  endDate,
  partOfDay: false,
  ...over,
});

const taken = (start: string, end: string, over: Record<string, unknown> = {}) => ({
  user_id: 7,
  start_date: driverDate(start),
  end_date: driverDate(end),
  start_time: null,
  ...over,
});

const holiday = (date: string, userId = 7) => ({ user_id: userId, date: driverDate(date) });

const requested = async (p: LeavePeriod, holidays: unknown[] = []) => {
  const [years] = await makeService([], holidays, []).service.usage([p]);
  return years.map((y) => y.requested);
};

describe('the days a period uses', () => {
  it('counts every day of the period, the first and the last included', async () => {
    expect(await requested(period('2026-05-04', '2026-05-10'))).toEqual([7]);
  });

  it('leaves out the public holidays inside it', async () => {
    const holidays = [holiday('2026-04-30'), holiday('2026-05-01'), holiday('2026-05-04')];
    expect(await requested(period('2026-05-01', '2026-05-03'), holidays)).toEqual([2]);
  });

  it('counts a part of a day as half, and as nothing on a public holiday', async () => {
    const morning = period('2026-05-01', '2026-05-01', { partOfDay: true });
    expect(await requested(morning)).toEqual([0.5]);
    expect(await requested(morning, [holiday('2026-05-01')])).toEqual([0]);
  });

  it('gives each year its own days', async () => {
    expect(await requested(period('2026-12-30', '2027-01-03'))).toEqual([2, 3]);
  });

  it('counts a day across a change of the clock once', async () => {
    expect(await requested(period('2026-03-28', '2026-03-30'))).toEqual([3]);
  });
});

describe('the leave of a year', () => {
  it('takes the approved vacation of the year from the entitlement in force', async () => {
    const { service, execute } = makeService(
      [
        taken('2025-12-30', '2026-01-02'),
        taken('2026-02-02', '2026-02-02', { start_time: '08:00:00' }),
        taken('2026-02-02', '2026-02-06', { user_id: 8 }),
      ],
      [holiday('2026-01-01'), holiday('2026-01-02', 8)],
      [
        { user_id: 7, year: 2028, days: '30.0' },
        { user_id: 8, year: 2026, days: '10.0' },
        { user_id: 7, year: 2025, days: '25.5' },
        { user_id: 7, year: 2020, days: '20.0' },
      ]
    );

    expect(await service.usage([period('2026-05-04', '2026-05-05')])).toEqual([
      [{ year: 2026, entitlement: 25.5, taken: 1.5, requested: 2 }],
    ]);
    expect(execute.mock.calls[0][1]).toEqual(['2026-12-31', '2026-01-01']);
  });

  it('has no entitlement before the first one', async () => {
    const { service } = makeService([], [], [{ user_id: 7, year: 2027, days: '25.0' }]);
    const [years] = await service.usage([period('2026-12-31', '2027-01-01')]);
    expect(years.map((y) => y.entitlement)).toEqual([null, 25]);
  });

  it('answers each period in its place', async () => {
    const { service, execute } = makeService([], [], []);
    const usage = await service.usage([period('2026-05-04'), period('2027-05-04', '2027-05-05', { userId: 8 })]);
    expect(usage.map(([y]) => [y.year, y.requested])).toEqual([[2026, 1], [2027, 2]]);
    expect(execute.mock.calls[1][1]).toEqual(['2026-01-01', '2027-12-31']);
  });

  it('reads nothing for no periods', async () => {
    const { service, execute } = makeService();
    expect(await service.usage([])).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('entitlements', () => {
  it('lists them as numbers', async () => {
    const { service } = makeService([{ year: 2026, days: '25.5' }]);
    expect(await service.entitlements(7)).toEqual([{ year: 2026, days: 25.5 }]);
  });

  it('saves one', async () => {
    const { service, execute } = makeService({ affectedRows: 1 });
    await service.setEntitlement(7, { year: 2026, days: 25 });
    expect(execute.mock.calls[0][1]).toEqual([7, 2026, 25]);
  });
});

describe('public holidays', () => {
  it('lists them with the unit they come from', async () => {
    const { service } = makeService([
      { id: 1, org_unit_id: 3, org_unit_name: 'Hospital', date: driverDate('2026-12-25'), name: 'Christmas' },
    ]);
    expect(await service.holidays(4)).toEqual([
      { id: 1, orgUnitId: 3, orgUnitName: 'Hospital', date: '2026-12-25', name: 'Christmas' },
    ]);
  });

  it('adds one and returns its id', async () => {
    const { service, execute } = makeService({ insertId: 9 });
    expect(await service.addHoliday(4, '2026-12-25', 'Christmas')).toBe(9);
    expect(execute.mock.calls[0][1]).toEqual([4, '2026-12-25', 'Christmas']);
  });

  it('removes one, and refuses an unknown one', async () => {
    await expect(makeService({ affectedRows: 1 }).service.removeHoliday(9)).resolves.toBeUndefined();
    await expect(makeService({ affectedRows: 0 }).service.removeHoliday(9)).rejects.toThrow('Public holiday not found');
  });
});
