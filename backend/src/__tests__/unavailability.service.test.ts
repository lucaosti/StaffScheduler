/**
 * Declared unavailability: who is told, and what is refused.
 *
 * @author Luca Ostinelli
 */

import { AuditLogService } from '../services/AuditLogService';
import { NotificationService } from '../services/NotificationService';
import { UnavailabilityService } from '../services/UnavailabilityService';
import { driverDate } from './helpers/driverDate';

const DAYS = { startDate: '2033-04-01', endDate: '2033-04-02' };

interface State {
  manager?: number | null;
  unavailable?: boolean;
  planned?: boolean;
  reason?: string;
}

/** Runs `declare` for person 7 over the given state; `inserted` tells whether a row was written. */
const declare = async ({ manager = 9, unavailable, planned, reason }: State = {}) => {
  const inserted = jest.fn();
  const conn = {
    beginTransaction: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    release: jest.fn(),
    execute: jest.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('INSERT INTO user_unavailability')) {
        inserted(params);
        return [{ insertId: 3 }, null];
      }
      if (sql.includes('FROM users')) return [[{ name: 'Ada Byron', manager_user_id: manager }], null];
      return [(sql.includes('FROM user_unavailability') ? unavailable : planned) ? [{}] : [], null];
    }),
  };
  const result = new UnavailabilityService({ getConnection: async () => conn } as never).declare(7, { ...DAYS, reason });
  return { result, inserted };
};

let notify: jest.SpyInstance;
let audit: jest.SpyInstance;
beforeEach(() => {
  notify = jest.spyOn(NotificationService.prototype, 'notifyWithin').mockResolvedValue(undefined as never);
  audit = jest.spyOn(AuditLogService.prototype, 'write').mockResolvedValue(undefined as never);
});
afterEach(() => jest.restoreAllMocks());

describe('UnavailabilityService.declare', () => {
  it.each([
    ['', undefined, null],
    [' with the reason', 'Exam', 'Exam'],
  ])('records the days and tells the unit manager%s', async (_name, reason, stored) => {
    const { result, inserted } = await declare({ reason });
    expect(await result).toEqual({ id: 3, userId: 7, userName: 'Ada Byron', ...DAYS, reason: stored });
    expect(inserted).toHaveBeenCalledWith([7, DAYS.startDate, DAYS.endDate, stored]);
    expect(notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: 9,
        body: `Ada Byron cannot work from 2033-04-01 to 2033-04-02${reason ? ': Exam' : ''}.`,
      })
    );
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'unavailability.declare', entityId: 3 }));
  });

  it.each([
    ['there is no manager', null],
    ['the person is the manager', 7],
  ])('tells nobody when %s', async (_name, manager) => {
    await (await declare({ manager })).result;
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([
    ['overlap other unavailable days', { unavailable: true }, /already unavailable/],
    ['have a shift on them', { planned: true }, /ask for time off instead/],
  ])('refuses days that %s', async (_name, state, message) => {
    const { result, inserted } = await declare(state);
    await expect(result).rejects.toThrow(message);
    expect(inserted).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('UnavailabilityService.list', () => {
  it.each([
    ['nobody else', [], /un\.user_id = \? OR 1 = 0/, [7]],
    ['the people of some units', [4], /un\.user_id = \? OR un\.user_id IN/, [7, 4]],
    ['everyone', undefined, /un\.user_id = \? OR 1 = 1/, [7]],
  ])('returns calendar days of the caller and of %s', async (_name, units, where, params) => {
    const row = {
      id: 3, user_id: 7, user_name: 'Ada Byron', reason: null,
      start_date: driverDate(DAYS.startDate), end_date: driverDate(DAYS.endDate),
    };
    const execute = jest.fn().mockResolvedValue([[row], null]);
    expect(await new UnavailabilityService({ execute } as never).list(7, units)).toEqual([
      { id: 3, userId: 7, userName: 'Ada Byron', ...DAYS, reason: null },
    ]);
    expect(execute).toHaveBeenCalledWith(expect.stringMatching(where), params);
  });
});

describe('UnavailabilityService.remove', () => {
  const remove = (actorId: number, affectedRows = 1) => {
    const row = { user_id: 7, start_date: driverDate(DAYS.startDate), end_date: driverDate(DAYS.endDate) };
    const conn = {
      beginTransaction: jest.fn(),
      commit: jest.fn(),
      rollback: jest.fn(),
      release: jest.fn(),
      execute: jest.fn().mockResolvedValue([{ affectedRows }, null]),
    };
    const execute = jest.fn().mockResolvedValue([[row], null]);
    return new UnavailabilityService({ execute, getConnection: async () => conn } as never).remove(3, actorId);
  };

  it('removes a declaration, silently when it is their own', async () => {
    await remove(7);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'unavailability.remove', actorId: 7, entityId: 3 }));
    expect(notify).not.toHaveBeenCalled();
  });

  it('tells the person when somebody else removes it', async () => {
    await remove(9);
    expect(notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 7, body: 'You can be planned again from 2033-04-01 to 2033-04-02.' })
    );
  });

  it('answers not found when there is no declaration to remove', async () => {
    await expect(remove(9, 0)).rejects.toThrow('Unavailability not found');
    expect(notify).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});
