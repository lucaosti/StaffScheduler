/**
 * TimesheetService unit tests: what is counted and what closing refuses. The
 * SQL itself runs against MySQL in the integration suite.
 *
 * @author Luca Ostinelli
 */

import type { Pool } from 'mysql2/promise';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { TimesheetService } from '../services/TimesheetService';
import { driverDate } from './helpers/driverDate';

const PERIOD = { orgUnitId: 3, startDate: '2026-07-06', endDate: '2026-07-12' };

const row = (overrides: Record<string, unknown> = {}) => ({
  user_id: 7,
  full_name: 'Anna Demo',
  clock_in: new Date(2026, 6, 6, 8),
  clock_out: new Date(2026, 6, 6, 16),
  status: 'approved',
  week: 202628,
  in_period: 1,
  weekly_limit: 40,
  already_closed: 0,
  ...overrides,
});

const periodRow = {
  id: 5,
  org_unit_id: 3,
  org_unit_name: 'Emergency',
  start_date: driverDate('2026-07-06'),
  end_date: driverDate('2026-07-12'),
  closed_by: 9,
  closed_at: 'x',
};

/** Answers each query by the first fragment its SQL contains. */
const setup = (answers: Array<[string, unknown]>) => {
  const execute = jest.fn(async (sql: string, _params?: unknown[]) => [
    answers.find(([fragment]) => sql.includes(fragment))?.[1] ?? [],
    null,
  ]);
  const conn = {
    execute,
    query: jest.fn().mockResolvedValue([{}, null]),
    beginTransaction: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    release: jest.fn(),
  };
  const pool = { execute, getConnection: jest.fn().mockResolvedValue(conn) } as unknown as Pool;
  return { service: new TimesheetService(pool), conn, execute };
};

describe('TimesheetService.getTimesheet', () => {
  it('sums the approved records of each person and counts the pending ones', async () => {
    const { service } = setup([
      ['YEARWEEK', [
        row(),
        row({ clock_in: new Date(2026, 6, 7, 8), clock_out: null, status: 'pending' }),
        row({ user_id: 8, full_name: 'Zero Hours', clock_in: null, clock_out: null, status: null, in_period: null }),
      ]],
    ]);

    expect(await service.getTimesheet(PERIOD)).toEqual({
      closedPeriodId: null,
      pendingRecords: 1,
      lines: [
        { userId: 7, fullName: 'Anna Demo', totalHours: 8, ordinaryHours: 8, overtimeHours: 0, nightHours: 0, sundayHours: 0 },
        { userId: 8, fullName: 'Zero Hours', totalHours: 0, ordinaryHours: 0, overtimeHours: 0, nightHours: 0, sundayHours: 0 },
      ],
    });
  });

  it('does not count again hours closed in another unit', async () => {
    const { service } = setup([['YEARWEEK', [row({ already_closed: 1 })]]]);
    expect((await service.getTimesheet(PERIOD)).lines[0].totalHours).toBe(0);
  });

  it('answers with the stored hours of a closed period', async () => {
    const { service } = setup([
      ['FROM attendance_period_lines l\n         JOIN users', [
        { user_id: 7, full_name: 'Anna Demo', total_hours: '45.50', overtime_hours: '5.50', night_hours: '0.00', sunday_hours: '3.00' },
      ]],
      ['SELECT id FROM attendance_periods', [{ id: 5 }]],
    ]);

    expect(await service.getTimesheet(PERIOD)).toEqual({
      closedPeriodId: 5,
      pendingRecords: 0,
      lines: [{ userId: 7, fullName: 'Anna Demo', totalHours: 45.5, ordinaryHours: 40, overtimeHours: 5.5, nightHours: 0, sundayHours: 3 }],
    });
  });
});

describe('TimesheetService.close', () => {
  const unit: [string, unknown] = ['FROM org_units WHERE', [{ id: 3 }]];

  it('stores the hours and the audit entry in one transaction', async () => {
    const { service, conn, execute } = setup([
      unit,
      ['YEARWEEK', [row()]],
      ['INSERT INTO attendance_periods', { insertId: 5 }],
      ['WHERE p.id = ?', [periodRow]],
    ]);

    const period = await service.close(PERIOD, 9);

    expect(period).toEqual({ id: 5, ...PERIOD, orgUnitName: 'Emergency', closedBy: 9, closedAt: 'x' });
    expect(conn.query.mock.calls[0][1]).toEqual([[[5, 7, 8, 0, 0, 0]]]);
    expect(execute.mock.calls.some(([, params]) => params?.includes('attendance.period_close'))).toBe(true);
    expect(conn.commit).toHaveBeenCalled();
  });

  it('refuses a period that has not ended', async () => {
    const { service } = setup([unit]);
    await expect(service.close({ ...PERIOD, endDate: '2099-01-01' }, 9)).rejects.toThrow(ValidationError);
  });

  it('refuses an unknown unit', async () => {
    const { service } = setup([]);
    await expect(service.close(PERIOD, 9)).rejects.toThrow(NotFoundError);
  });

  it.each<[string, Array<[string, unknown]>, RegExp]>([
    ['a closed period in the same days', [['SELECT id FROM attendance_periods', [{ id: 1 }]]], /already has a closed period/],
    ['a pending record', [['YEARWEEK', [row({ status: 'pending' })]]], /1 pending/],
    ['a unit without people', [], /no people/],
  ])('refuses %s and stores nothing', async (_name, answers, message) => {
    const { service, conn } = setup([unit, ...answers]);
    const closing = service.close(PERIOD, 9);
    await expect(closing).rejects.toThrow(ConflictError);
    await expect(closing).rejects.toThrow(message);
    expect(conn.query).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('TimesheetService.reopen', () => {
  it('deletes the period and keeps its hours in the audit entry', async () => {
    const { service, conn, execute } = setup([
      ['WHERE p.id = ?', [periodRow]],
      ['WHERE id = ? FOR UPDATE', [{ id: 5 }]],
    ]);
    await service.reopen(5, 9);
    const audit = execute.mock.calls.find(([, params]) => params?.includes('attendance.period_reopen'))!;
    expect(JSON.stringify(audit[1])).toContain('lines');
    expect(conn.commit).toHaveBeenCalled();
  });

  const line = { user_id: 7, full_name: 'Anna Demo', total_hours: '16.00', overtime_hours: '0', night_hours: '0', sunday_hours: '0' };
  const day = (date: number) => ({ user_id: 7, clock_in: new Date(2026, 6, date, 8), clock_out: new Date(2026, 6, date, 16) });
  const reopenWith = (records: object[]) =>
    setup([
      ['WHERE p.id = ?', [periodRow]],
      ['JOIN attendance_records', records],
      ['FROM attendance_period_lines', [line]],
      ['WHERE id = ? FOR UPDATE', [{ id: 5 }]],
    ]);

  it('reopens while every hour stored still has its record', async () => {
    const { service, conn } = reopenWith([day(6), day(7)]);
    await service.reopen(5, 9);
    expect(conn.commit).toHaveBeenCalled();
  });

  it.each([
    ['all', []],
    ['some', [day(7)]],
  ])('refuses once %s records of a person were deleted', async (_how, records) => {
    const { service, conn, execute } = reopenWith(records);
    await expect(service.reopen(5, 9)).rejects.toThrow(/records were deleted/);
    expect(execute.mock.calls.some(([sql]) => sql.startsWith('DELETE'))).toBe(false);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('answers 404 for a missing period, also when it disappears meanwhile', async () => {
    await expect(setup([]).service.reopen(5, 9)).rejects.toThrow(NotFoundError);
    const { service } = setup([['WHERE p.id = ?', [periodRow]]]);
    await expect(service.reopen(5, 9)).rejects.toThrow(NotFoundError);
  });
});

describe('TimesheetService.listPeriods', () => {
  it('lists every period to an unscoped caller and only their units to a scoped one', async () => {
    const { service, execute } = setup([['FROM attendance_periods', [periodRow]]]);
    expect(await service.listPeriods()).toHaveLength(1);
    expect(execute.mock.calls[0][0]).not.toContain('WHERE');
    await service.listPeriods([3]);
    expect(execute.mock.calls[1]).toEqual([expect.stringContaining('p.org_unit_id IN (?)'), [3]]);
  });
});
