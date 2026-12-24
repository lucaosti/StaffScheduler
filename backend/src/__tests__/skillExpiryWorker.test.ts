/**
 * SkillExpiryWorker unit tests: what the person is told, the interval and the
 * failure path. That nobody is warned twice is proven on MySQL in
 * integration/api.integration.test.ts.
 */

import { NotificationService } from '../services/NotificationService';
import { startSkillExpiryWorker, stopSkillExpiryWorker, warnOfExpiringSkillsOnce } from '../services/SkillExpiryWorker';
import { driverDate } from './helpers/driverDate';

const execute = jest.fn();
const conn = {
  execute,
  beginTransaction: jest.fn(),
  commit: jest.fn(),
  rollback: jest.fn(),
  release: jest.fn(),
};
const pool = { getConnection: jest.fn().mockResolvedValue(conn) } as never;
let notify: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  execute.mockReset();
  conn.commit.mockClear();
  notify = jest.spyOn(NotificationService.prototype, 'notifyWithin').mockResolvedValue(1);
});

afterEach(() => {
  stopSkillExpiryWorker();
  jest.useRealTimers();
  notify.mockRestore();
});

it('tells the person the last day of the skill and records which date it was about', async () => {
  execute.mockResolvedValueOnce([[{ id: 3, user_id: 7, valid_until: driverDate('2027-01-31'), name: 'Triage' }]]);
  execute.mockResolvedValueOnce([{ affectedRows: 1 }]);

  await expect(warnOfExpiringSkillsOnce(pool)).resolves.toBe(1);
  expect(notify).toHaveBeenCalledWith(
    conn,
    expect.objectContaining({ userId: 7, type: 'skill.expiring', title: 'Your skill "Triage" expires on 2027-01-31' })
  );
  expect(execute).toHaveBeenLastCalledWith(expect.stringContaining('SET expiry_notified_for = valid_until'), [3]);
});

it.each([new Error('db down'), 'db down'])('survives a failed run (%s)', async (failure) => {
  execute.mockRejectedValue(failure);
  await expect(warnOfExpiringSkillsOnce(pool)).resolves.toBe(0);
  expect(conn.commit).not.toHaveBeenCalled();
});

it('checks every hour until it is stopped', async () => {
  execute.mockResolvedValue([[]]);
  startSkillExpiryWorker(pool);
  await jest.advanceTimersByTimeAsync(3_600_000);
  expect(execute).toHaveBeenCalledTimes(1);

  stopSkillExpiryWorker();
  await jest.advanceTimersByTimeAsync(3_600_000);
  expect(execute).toHaveBeenCalledTimes(1);
});
