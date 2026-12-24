/**
 * Extended TimeOffService coverage targeting:
 *   - create input validation (missing dates, retrieval failure)
 *   - getById null path + Date-typed start/end
 *   - list with combined filters and no filters
 *   - approve "request not found" + post-commit refresh failure
 *   - reject missing record
 *   - cancel success + missing record + status-mismatch path
 *
 * @author Luca Ostinelli
 */

import { stubCancel } from './helpers/stubCancel';
import { TimeOffService } from '../services/TimeOffService';
import { driverDate } from './helpers/driverDate';
import { WebhookService } from '../services/WebhookService';

// Webhooks have their own tests; their query would shift the queued answers here.
beforeEach(() => {
  jest.spyOn(WebhookService.prototype, 'dispatch').mockResolvedValue();
});

type Tuple = [unknown, unknown];

const buildRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  user_id: 7,
  start_date: '2026-05-10',
  end_date: '2026-05-15',
  type: 'vacation',
  reason: 'Beach',
  status: 'pending',
  reviewer_id: null,
  reviewed_at: null,
  review_notes: null,
  unavailability_id: null,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const buildPendingApprovalRow = (overrides: Record<string, unknown> = {}) => ({
  id: 501,
  time_off_request_id: 1,
  employee_loan_id: null,
  shift_swap_request_id: null,
  workflow_id: 10,
  step_id: 20,
  step_order: 1,
  assigned_to_user_id: 99,
  assigned_to_org_unit_id: null,
  open_to_structure: 0,
  decided_by_user_id: null,
  status: 'pending',
  decided_at: null,
  decision_note: null,
  escalated_at: null,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const makePool = () => {
  const execute = jest.fn().mockResolvedValue([[], null]);
  const conn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
  };
  return {
    pool: { execute, getConnection: jest.fn().mockResolvedValue(conn) } as never,
    execute,
    conn,
  };
};

describe('TimeOffService.create extra branches', () => {
  it('throws when startDate or endDate are missing', async () => {
    const { pool } = makePool();
    const svc = new TimeOffService(pool);
    await expect(
      svc.create({ userId: 1, startDate: '', endDate: '2026-05-10' } as never)
    ).rejects.toThrow(/required/);
  });

  it('throws when post-insert fetch fails', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple) // getWorkflowByChangeType -> not found (checked before insert)
      .mockResolvedValueOnce([{ insertId: 42 }, null] as Tuple) // INSERT time_off_requests
      .mockResolvedValueOnce([[], null] as Tuple); // getById -> empty
    const svc = new TimeOffService(pool);
    await expect(
      svc.create({ userId: 1, startDate: '2026-05-10', endDate: '2026-05-15' })
    ).rejects.toThrow(/Failed to retrieve created time-off request/);
  });
});

describe('TimeOffService.getById', () => {
  it('returns null when missing and maps Date-typed columns', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([
        [buildRow({ start_date: driverDate('2026-05-10'), end_date: driverDate('2026-05-15') })],
        null,
      ] as Tuple);
    const svc = new TimeOffService(pool);
    expect(await svc.getById(1)).toBeNull();
    const out = await svc.getById(1);
    expect(out?.startDate).toBe('2026-05-10');
    expect(out?.endDate).toBe('2026-05-15');
  });
});

describe('TimeOffService.list', () => {
  it('handles all filters', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildRow()], null] as Tuple);
    const svc = new TimeOffService(pool);
    const out = await svc.list({
      userId: 7,
      status: 'pending',
      rangeStart: '2026-05-01',
      rangeEnd: '2026-05-31',
    });
    expect(out.length).toBe(1);
  });

  it.each([
    [{ rangeStart: '2026-05-01' }, 'WHERE r.end_date >= ? ORDER', ['2026-05-01']],
    [{ rangeEnd: '2026-05-31' }, 'WHERE r.start_date <= ? ORDER', ['2026-05-31']],
  ])('keeps the requests that overlap %j, open on the other side', async (filters, where, params) => {
    const { pool, execute } = makePool();
    await new TimeOffService(pool).list(filters);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining(where), params);
  });

  it('returns rows when no filters are provided', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildRow()], null] as Tuple);
    const svc = new TimeOffService(pool);
    expect((await svc.list()).length).toBe(1);
  });
});

describe('TimeOffService.approve extra paths', () => {
  it('throws when the request is missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple); // getById
    const svc = new TimeOffService(pool);
    await expect(svc.approve(1, 99)).rejects.toThrow(/Time-off request not found/);
  });

  it('throws when post-commit refresh fails', async () => {
    const { pool, conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null] as Tuple) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([[], null] as Tuple); // final getById -> not found
    conn.execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person's lock
      .mockResolvedValueOnce([[buildPendingApprovalRow()], null] as Tuple) // locked pending_approvals read
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // guarded UPDATE pending_approvals
      .mockResolvedValueOnce([[], null] as Tuple) // next-step lookup -> none
      .mockResolvedValueOnce([[buildPendingApprovalRow({ status: 'approved' })], null] as Tuple) // getPendingApprovalById (post)
      .mockResolvedValueOnce([[buildRow()], null]) // SELECT ... FOR UPDATE
      .mockResolvedValueOnce([[], null]) // checkNoDuplicateUnavailability -> none
      .mockResolvedValueOnce([{ insertId: 555 }, null]) // INSERT user_unavailability
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE time_off_requests
      .mockResolvedValueOnce([[], null]) // not on call on those days
      .mockResolvedValueOnce([[], null]); // no shifts on those days
    const svc = new TimeOffService(pool);
    await expect(svc.approve(1, 99)).rejects.toThrow(/Failed to retrieve approved request/);
  });
});

describe('TimeOffService.reject extra paths', () => {
  it('throws when the request does not exist', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple); // getById
    const svc = new TimeOffService(pool);
    await expect(svc.reject(1, 99)).rejects.toThrow(/Time-off request not found/);
  });
});

describe('TimeOffService.cancel extra paths', () => {
  it('throws when the request does not exist', async () => {
    const { pool, execute } = makePool();
    stubCancel(false);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new TimeOffService(pool);
    await expect(svc.cancel(1, 7)).rejects.toThrow(/Time-off request not found/);
  });

  it('throws when status is not pending', async () => {
    const { pool, execute } = makePool();
    stubCancel(false);
    execute.mockResolvedValueOnce([
        [buildRow({ user_id: 7, status: 'approved' })],
        null,
      ] as Tuple);
    const svc = new TimeOffService(pool);
    await expect(svc.cancel(1, 7)).rejects.toThrow(/Cannot cancel request in status 'approved'/);
  });

  it('returns cancelled request on success', async () => {
    const { pool, execute } = makePool();
    stubCancel(true);
    execute.mockResolvedValueOnce([[buildRow({ status: 'cancelled' })], null] as Tuple);
    const svc = new TimeOffService(pool);
    const out = await svc.cancel(1, 7);
    expect(out.status).toBe('cancelled');
  });

  it('throws when post-update refresh fails', async () => {
    const { pool, execute } = makePool();
    stubCancel(true);
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new TimeOffService(pool);
    await expect(svc.cancel(1, 7)).rejects.toThrow(/Failed to retrieve cancelled request/);
  });
});
