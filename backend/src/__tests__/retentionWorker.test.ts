/**
 * RetentionWorker: nothing is deleted until a period is set, and only records
 * of that type are. The deletes run on MySQL in integration/api.integration.test.ts.
 *
 * @author Luca Ostinelli
 */

import { deleteExpiredOnce, startRetentionWorker, stopRetentionWorker } from '../services/RetentionWorker';

const setup = (periods: Record<string, string>, requests: object[] = []) => {
  const writes: Array<[string, unknown[] | undefined]> = [];
  const execute = jest.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM system_settings')) {
      return [Object.entries(periods).map(([key, value]) => ({ key, value })), null];
    }
    if (sql.trimStart().startsWith('SELECT')) return [requests, null];
    if (!sql.includes('refresh_tokens')) writes.push([sql.replace(/\s+/g, ' ').trim(), params]);
    return [{ affectedRows: 3 }, null];
  });
  const conn = { execute, beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn() };
  return { pool: { execute, getConnection: async () => conn } as never, execute, writes };
};
const audited = (writes: Array<[string, unknown[] | undefined]>) =>
  writes.filter(([sql]) => sql.startsWith('INSERT INTO audit_logs')).map(([, params]) => params![5]);

it('deletes nothing with the periods an upgrade brings', async () => {
  const { pool, writes } = setup({ notifications_months: '0', attendance_months: '0', time_off_months: '0' });
  expect(await deleteExpiredOnce(pool)).toBe(0);
  expect(writes).toEqual([]);
});

it('deletes expired sessions whatever the periods', async () => {
  const { pool, execute } = setup({});
  await deleteExpiredOnce(pool);
  expect(execute).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM refresh_tokens WHERE expires_at < ?'), expect.anything());
});

it('deletes only the type with a period, on closed days, and says so in the audit trail', async () => {
  const { pool, writes } = setup({ attendance_months: '24' });
  expect(await deleteExpiredOnce(pool)).toBe(3);
  expect(writes[0]).toEqual([expect.stringMatching(/^DELETE FROM attendance_records AS ar WHERE ar.status <> 'pending' .*EXISTS .*attendance_period_lines/), [24]]);
  expect(audited(writes)).toEqual(['Deleted 3 attendance records older than 24 months']);
});

it('deletes delivered messages with the notifications, never the ones still waiting', async () => {
  const { pool, writes } = setup({ notifications_months: '6' });
  expect(await deleteExpiredOnce(pool)).toBe(15);
  const outboxes = writes.filter(([sql]) => /outbox|deliveries/.test(sql));
  expect(outboxes).toHaveLength(4);
  outboxes.forEach(([sql]) => expect(sql).toContain("status <> 'pending'"));
});

it('deletes a time-off request with its approvals and its absence', async () => {
  const { pool, writes } = setup({ time_off_months: '36' }, [{ id: 4, unavailability_id: 9 }, { id: 5, unavailability_id: null }]);
  expect(await deleteExpiredOnce(pool)).toBe(2);
  expect(writes.map(([sql]) => sql)).toEqual([
    expect.stringMatching(/^DELETE dr FROM decision_reassignments/),
    'DELETE FROM pending_approvals WHERE time_off_request_id IN (4,5)',
    'DELETE FROM time_off_requests WHERE id IN (4,5)',
    'DELETE FROM user_unavailability WHERE id IN (9)',
    expect.stringMatching(/^INSERT INTO audit_logs/),
  ]);
});

it('leaves the absences alone when no deleted request had one', async () => {
  const { pool, writes } = setup({ time_off_months: '36' }, [{ id: 4, unavailability_id: null }]);
  await deleteExpiredOnce(pool);
  expect(writes.some(([sql]) => sql.includes('user_unavailability'))).toBe(false);
});

it('audits nothing when nothing was old enough', async () => {
  const { pool, writes } = setup({ time_off_months: '36' });
  expect(await deleteExpiredOnce(pool)).toBe(0);
  expect(writes).toEqual([]);
});

it.each([new Error('db down'), 'db down'])('survives a failed run (%s)', async (failure) => {
  await expect(deleteExpiredOnce({ execute: jest.fn().mockRejectedValue(failure) } as never)).resolves.toBe(0);
});

it('checks every hour until it is stopped', async () => {
  jest.useFakeTimers();
  const { pool, execute } = setup({});
  const runs = () => execute.mock.calls.filter(([sql]) => sql.includes('FROM system_settings')).length;
  startRetentionWorker(pool);
  await jest.advanceTimersByTimeAsync(2 * 3_600_000);
  expect(runs()).toBe(2);
  stopRetentionWorker();
  await jest.advanceTimersByTimeAsync(3_600_000);
  expect(runs()).toBe(2);
  jest.useRealTimers();
});
