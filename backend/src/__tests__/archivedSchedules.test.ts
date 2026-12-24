/**
 * No write gets past the lock on an archived schedule.
 *
 * @author Luca Ostinelli
 */

import { lockOpenSchedule, lockOpenShifts } from '../services/archivedSchedules';

const answering = (...statuses: string[]) => {
  const execute = jest.fn().mockResolvedValue([statuses.map((status) => ({ status })), null]);
  return { conn: { execute } as never, execute };
};

describe('lockOpenShifts', () => {
  const lock = async (...statuses: string[]) => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([[{ schedule_id: 8 }, { schedule_id: 7 }, { schedule_id: 8 }], null])
      .mockResolvedValueOnce([statuses.map((status) => ({ status })), null]);
    await lockOpenShifts({ execute } as never, [4, 5, 6]);
    return execute.mock.calls.map(([sql]) => sql);
  };

  it('locks all the shifts before the first schedule, each by id', async () => {
    expect(await lock('draft', 'published')).toEqual([
      'SELECT schedule_id FROM shifts WHERE id IN (4,5,6) ORDER BY id FOR UPDATE',
      'SELECT status FROM schedules WHERE id IN (8,7) ORDER BY id FOR SHARE',
    ]);
  });

  it('refuses when one of the shifts is on an archived schedule', async () => {
    await expect(lock('published', 'archived')).rejects.toMatchObject({ status: 409 });
  });

  it('locks no schedule when the shifts are gone', async () => {
    const { conn, execute } = answering();
    await lockOpenShifts(conn, [4]);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('lockOpenSchedule', () => {
  it('locks the schedule and returns it', async () => {
    const { conn, execute } = answering('draft');
    await expect(lockOpenSchedule(conn, 7)).resolves.toEqual({ status: 'draft' });
    expect(execute.mock.calls[0]).toEqual([expect.stringContaining('FOR SHARE'), [7]]);
  });

  it('refuses an archived schedule and one that does not exist', async () => {
    await expect(lockOpenSchedule(answering('archived').conn, 7)).rejects.toMatchObject({ status: 409 });
    await expect(lockOpenSchedule(answering().conn, 7)).rejects.toMatchObject({ status: 404 });
  });
});
