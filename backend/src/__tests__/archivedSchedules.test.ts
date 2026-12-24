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
  it('locks the shifts, and their schedules against being archived', async () => {
    const { conn, execute } = answering('draft', 'published');
    await expect(lockOpenShifts(conn, [4, 5])).resolves.toBeUndefined();
    expect(execute.mock.calls[0][0]).toMatch(/s\.id IN \(4,5\)[\s\S]*FOR UPDATE OF s FOR SHARE OF sc/);
  });

  it('refuses when one of the shifts is on an archived schedule', async () => {
    await expect(lockOpenShifts(answering('published', 'archived').conn, [4, 5])).rejects.toMatchObject({ status: 409 });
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
