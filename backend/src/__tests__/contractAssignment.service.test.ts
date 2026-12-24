/**
 * Which contract a person is on: a new one ends the open one, any other
 * overlap is refused, and every change is audited in its own transaction.
 *
 * @author Luca Ostinelli
 */

import { ContractAssignmentService } from '../services/ContractAssignmentService';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { driverDate } from './helpers/driverDate';

const row = (id: number, from: string, to: string | null, name = 'Full time') => ({
  id,
  user_id: 7,
  contract_id: 1,
  contract_name: name,
  effective_from: driverDate(from),
  effective_to: to && driverDate(to),
});

/** Answers the reads of the history in turn, and every write with row 9. Contract 8 is the inactive one. */
const setup = (...histories: Array<Array<ReturnType<typeof row>>>) => {
  const execute = jest.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('SELECT uec.id')) return [histories.shift(), []];
    if (sql.includes('is_active = 0')) return [params?.[0] === 8 ? [{ name: 'Old' }] : [], []];
    return [{ insertId: 9 }, []];
  });
  const conn = {
    execute,
    beginTransaction: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    release: jest.fn(),
  };
  const pool = { execute, getConnection: jest.fn().mockResolvedValue(conn) };
  const params = (fragment: string) =>
    execute.mock.calls.filter(([sql]) => sql.includes(fragment)).map((call) => call[1]);
  return { service: new ContractAssignmentService(pool as never), conn, params };
};

const partTime = { contractId: 2, effectiveFrom: '2033-04-01' };

describe('assign', () => {
  it('ends the open contract that started earlier, in the same transaction', async () => {
    const { service, conn, params } = setup(
      [row(3, '2030-01-01', null)],
      [row(9, '2033-04-01', null, 'Part time'), row(3, '2030-01-01', '2033-03-31')]
    );

    await expect(service.assign(7, partTime, 1)).resolves.toMatchObject({ id: 9, contractName: 'Part time' });

    expect(conn.execute.mock.calls[0]).toEqual([expect.stringContaining('FOR UPDATE'), [7]]);
    expect(params('DATE_SUB')).toEqual([['2033-04-01', 3]]);
    expect(params('INSERT INTO user_employment_contracts')).toEqual([[7, 2, '2033-04-01', null]]);
    const [audit] = params('INSERT INTO audit_logs') as unknown[][];
    expect(audit).toEqual(expect.arrayContaining([1, 'contract_assignment.create', 'user', 7]));
    expect(conn.commit).toHaveBeenCalledTimes(1);
  });

  it('writes only the new contract when the period is free', async () => {
    const { service, params } = setup(
      [row(3, '2030-01-01', '2033-03-31')],
      [row(9, '2033-04-01', '2033-06-30')]
    );
    await service.assign(7, { ...partTime, effectiveTo: '2033-06-30' }, 1);
    expect(params('DATE_SUB')).toEqual([]);
    expect(params('INSERT INTO user_employment_contracts')).toEqual([[7, 2, '2033-04-01', '2033-06-30']]);
  });

  it.each([
    ['a contract with an end inside the period', row(3, '2030-01-01', '2033-04-01'), /in force from 2030-01-01 to 2033-04-01/],
    ['an open contract from the same day', row(3, '2033-04-01', null), /in force from 2033-04-01\. /],
    ['an open contract that starts later', row(3, '2034-01-01', null), /in force from 2034-01-01\. /],
  ])('refuses %s, and says which', async (_case, existing, message) => {
    const { service, conn, params } = setup([existing]);
    const refused = service.assign(7, partTime, 1);
    await expect(refused).rejects.toBeInstanceOf(ValidationError);
    await expect(refused).rejects.toThrow(message);
    expect(params('user_employment_contracts (')).toEqual([]);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('refuses a contract that is no longer active', async () => {
    const { service, params } = setup([]);
    const refused = service.assign(7, { ...partTime, contractId: 8 }, 1);
    await expect(refused).rejects.toBeInstanceOf(ConflictError);
    await expect(refused).rejects.toThrow('"Old" is no longer active');
    expect(params('INSERT INTO user_employment_contracts')).toEqual([]);
  });

  it('refuses an end before the start', async () => {
    const { service } = setup([]);
    await expect(service.assign(7, { ...partTime, effectiveTo: '2033-03-31' }, 1)).rejects.toThrow(
      'effectiveTo must not be before effectiveFrom'
    );
  });
});

describe('correct', () => {
  it('ends an assignment without counting it as its own overlap', async () => {
    const { service, params } = setup([row(3, '2030-01-01', null)], [row(3, '2030-01-01', '2033-03-31')]);
    const ended = { contractId: 1, effectiveFrom: '2030-01-01', effectiveTo: '2033-03-31' };
    await expect(service.correct(7, 3, ended, 1)).resolves.toMatchObject({ id: 3, effectiveTo: '2033-03-31' });
    expect(params('SET contract_id')).toEqual([[1, '2030-01-01', '2033-03-31', 3]]);
  });

  it('refuses a change to a contract that is no longer active, not staying on one', async () => {
    const period = { contractId: 8, effectiveFrom: '2030-01-01', effectiveTo: '2033-03-31' };
    await expect(setup([row(3, '2030-01-01', null)]).service.correct(7, 3, period, 1)).rejects.toBeInstanceOf(ConflictError);

    const onIt = (to: string | null) => [{ ...row(3, '2030-01-01', to, 'Old'), contract_id: 8 }];
    const { service } = setup(onIt(null), onIt('2033-03-31'));
    await expect(service.correct(7, 3, period, 1)).resolves.toMatchObject({ contractId: 8, effectiveTo: '2033-03-31' });
  });

  it('refuses a period that reaches the next contract', async () => {
    const { service } = setup([row(9, '2033-04-01', null), row(3, '2030-01-01', '2033-03-31')]);
    await expect(service.correct(7, 3, { contractId: 1, effectiveFrom: '2030-01-01' }, 1)).rejects.toThrow(/overlaps/);
  });

  it('does not find an assignment of someone else', async () => {
    const { service } = setup([row(3, '2030-01-01', null)]);
    await expect(service.correct(7, 4, partTime, 1)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('remove', () => {
  it('deletes the assignment and audits it', async () => {
    const { service, params } = setup([row(3, '2030-01-01', null)], []);
    await service.remove(7, 3, 1);
    expect(params('DELETE FROM user_employment_contracts')).toEqual([[3]]);
    const [audit] = params('INSERT INTO audit_logs') as unknown[][];
    expect(audit).toContain('contract_assignment.delete');
  });

  it('does not find an assignment of someone else', async () => {
    const { service, params } = setup([]);
    await expect(service.remove(7, 3, 1)).rejects.toBeInstanceOf(NotFoundError);
    expect(params('DELETE')).toEqual([]);
  });
});

it('lists the history with dates as YYYY-MM-DD', async () => {
  const { service } = setup([row(3, '2033-01-01', null)]);
  await expect(service.listForUser(7)).resolves.toEqual([
    { id: 3, userId: 7, contractId: 1, contractName: 'Full time', effectiveFrom: '2033-01-01', effectiveTo: null },
  ]);
});
