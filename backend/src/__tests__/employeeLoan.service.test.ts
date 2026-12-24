/**
 * EmployeeLoanService unit tests.
 *
 * The service composes ApproverResolutionService, ApprovalDecisionService,
 * and NotificationService, so the
 * mock pool needs to satisfy queries from both.
 */

import { EmployeeLoanService } from '../services/EmployeeLoanService';
import { WebhookService } from '../services/WebhookService';

// Webhooks have their own tests; their query would shift the queued answers here.
beforeEach(() => {
  jest.spyOn(WebhookService.prototype, 'dispatch').mockResolvedValue();
});

type Tuple = [unknown, unknown];

const loanRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  user_id: 7,
  from_org_unit_id: 1,
  to_org_unit_id: 2,
  start_date: '2026-05-10',
  end_date: '2026-05-15',
  reason: 'cover',
  status: 'pending',
  requested_by: 99,
  approver_user_id: 99,
  reviewed_at: null,
  review_notes: null,
  created_at: '2026-04-25T12:00:00.000Z',
  updated_at: '2026-04-25T12:00:00.000Z',
  ...overrides,
});

const makePool = () => {
  const execute = jest.fn();
  const conn = { execute, beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn() };
  return { pool: { execute, getConnection: jest.fn().mockResolvedValue(conn) } as never, execute };
};

describe('EmployeeLoanService.create', () => {
  it('rejects when start/end are inverted', async () => {
    const { pool } = makePool();
    const service = new EmployeeLoanService(pool);
    await expect(
      service.create({
        userId: 7,
        fromOrgUnitId: 1,
        toOrgUnitId: 2,
        startDate: '2026-05-15',
        endDate: '2026-05-10',
        requestedBy: 99,
      })
    ).rejects.toThrow(/endDate must be on or after/);
  });

  it('refuses lending a person who does not belong to the source unit', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    await expect(new EmployeeLoanService(pool).create({
      userId: 7, fromOrgUnitId: 1, toOrgUnitId: 2, startDate: '2026-05-10', endDate: '2026-05-15', requestedBy: 5,
    })).rejects.toThrow('The person does not belong to the lending org unit');
    expect(execute.mock.calls[0][1]).toEqual([7, 1]);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('EmployeeLoanService.isOnLoan', () => {
  it('returns true when an approved loan covers the date', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ c: 1 }], null] as Tuple);
    const service = new EmployeeLoanService(pool);
    const ok = await service.isOnLoan(7, 2, '2026-05-12');
    expect(ok).toBe(true);
  });

  it('returns false otherwise', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ c: 0 }], null] as Tuple);
    const service = new EmployeeLoanService(pool);
    const ok = await service.isOnLoan(7, 2, '2026-05-12');
    expect(ok).toBe(false);
  });
});

describe('EmployeeLoanService.listLoanedInUserIds', () => {
  it('returns the distinct user ids from the query', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ user_id: 7 }, { user_id: 8 }], null] as Tuple);
    const service = new EmployeeLoanService(pool);
    const ids = await service.listLoanedInUserIds(2, '2026-05-01', '2026-05-31');
    expect(ids).toEqual([7, 8]);
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toMatch(/to_org_unit_id = \?/);
    expect(sql).toMatch(/status = 'approved'/);
    expect(params).toEqual([2, '2026-05-31', '2026-05-01']);
  });

  it('returns an empty array when nothing matches', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const service = new EmployeeLoanService(pool);
    expect(await service.listLoanedInUserIds(2, '2026-05-01', '2026-05-31')).toEqual([]);
  });
});

describe('EmployeeLoanService.listActiveLoansInto', () => {
  it('returns active loans with normalized date strings', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [{ user_id: 9, start_date: '2026-08-01', end_date: '2026-08-14' }],
      null,
    ] as Tuple);
    const service = new EmployeeLoanService(pool);
    const loans = await service.listActiveLoansInto(2);
    expect(loans).toEqual([{ userId: 9, startDate: '2026-08-01', endDate: '2026-08-14' }]);
    expect(execute.mock.calls[0][0]).toMatch(/CURDATE\(\)/);
  });
});

// ── Workflow attachment and decision arms (engine spied) ─────────────────────
// Same instance-boundary spying as the time-off and shift-swap suites: the
// engine has its own suite, so these tests pin only the loan
// service's orchestration decisions.

const internalsOf = (service: EmployeeLoanService) =>
  service as unknown as {
    resolution: {
      resolveFirstStep: (t: string, c: unknown) => unknown;
      canCreatePendingApprovalForStep: (s: unknown, c: unknown) => unknown;
    };
    decisions: {
      createPendingApprovalForStep: (w: number, s: unknown, l: unknown, c: unknown) => unknown;
      decidePendingApproval: (...a: unknown[]) => unknown;
    };
  };

const loanWorkflow = {
  id: 10,
  changeType: 'Loan.Request',
  description: null,
  steps: [{ id: 20, workflowId: 10, stepOrder: 1, approverScope: 'unit_structure' }],
};

const spyLoanCreation = (service: EmployeeLoanService) => {
  const internals = internalsOf(service);
  jest
    .spyOn(internals.resolution, 'resolveFirstStep')
    .mockResolvedValue({ workflow: loanWorkflow, approverUserId: 99 } as never);
  jest.spyOn(internals.resolution, 'canCreatePendingApprovalForStep').mockResolvedValue(true as never);
  return internals;
};

describe('EmployeeLoanService.create — workflow attachment', () => {
  const queueCreate = (execute: jest.Mock) => {
    execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person belongs to the lending unit
      .mockResolvedValueOnce([{ insertId: 42 }, null]) // INSERT employee_loans
      .mockResolvedValueOnce([[loanRow({ id: 42 })], null]) // getById
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // audit
      // fanOutNotifications unit lookup + notification inserts fall through
      // to a permissive default.
      .mockResolvedValue([[], null]);
  };

  it('refuses upfront when the first step cannot resolve an approver', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ 1: 1 }], null]); // the person belongs to the lending unit
    const service = new EmployeeLoanService(pool);
    const internals = spyLoanCreation(service);
    (internals.resolution.canCreatePendingApprovalForStep as jest.Mock).mockResolvedValue(false);

    await expect(
      service.create({ userId: 7, fromOrgUnitId: 1, toOrgUnitId: 2, startDate: '2026-05-10', endDate: '2026-05-15', requestedBy: 5 })
    ).rejects.toThrow(/target organizational unit has no manager/);
  });

  it('attaches the first-step pending approval', async () => {
    const { pool, execute } = makePool();
    queueCreate(execute);
    const service = new EmployeeLoanService(pool);
    const internals = spyLoanCreation(service);
    const createPa = jest
      .spyOn(internals.decisions, 'createPendingApprovalForStep')
      .mockResolvedValue({ id: 501 } as never);

    const created = await service.create({
      userId: 7, fromOrgUnitId: 1, toOrgUnitId: 2,
      startDate: '2026-05-10', endDate: '2026-05-15', requestedBy: 5,
    });

    expect(created.id).toBe(42);
    expect(createPa).toHaveBeenCalledWith(
      10,
      loanWorkflow.steps[0],
      { employeeLoanId: 42 },
      { actorUserId: 5, orgUnitId: 2 }
    );
  });

  it('approves at once, in the name of the requester, a step that is their own', async () => {
    const { pool, execute } = makePool();
    queueCreate(execute);
    const service = new EmployeeLoanService(pool);
    const internals = spyLoanCreation(service);
    jest.spyOn(internals.decisions, 'createPendingApprovalForStep').mockResolvedValue({ id: 501, autoApprove: true } as never);
    const approve = jest.spyOn(service, 'approve').mockResolvedValue({ id: 42, status: 'approved' } as never);

    const created = await service.create({
      userId: 7, fromOrgUnitId: 1, toOrgUnitId: 2,
      startDate: '2026-05-10', endDate: '2026-05-15', requestedBy: 5,
    });

    expect(created.status).toBe('approved');
    expect(approve).toHaveBeenCalledWith(42, 5, expect.stringContaining('auto-approved'));
  });

  it('deletes the stranded loan when approver resolution changes mid-flight', async () => {
    const { pool, execute } = makePool();
    queueCreate(execute); // the permissive default also serves the cleanup DELETE
    const service = new EmployeeLoanService(pool);
    const internals = spyLoanCreation(service);
    jest.spyOn(internals.decisions, 'createPendingApprovalForStep').mockResolvedValue(null as never);

    await expect(
      service.create({ userId: 7, fromOrgUnitId: 1, toOrgUnitId: 2, startDate: '2026-05-10', endDate: '2026-05-15', requestedBy: 5 })
    ).rejects.toThrow(/approver resolution changed during creation/);

    const deleteCall = execute.mock.calls.find((c) => String(c[0]).includes('DELETE FROM employee_loans'));
    expect(deleteCall?.[1]).toEqual([42]);
  });
});

describe('EmployeeLoanService.approve/reject — decision arms', () => {
  const spyDecide = (service: EmployeeLoanService, result: unknown) =>
    jest
      .spyOn(internalsOf(service).decisions, 'decidePendingApproval')
      .mockImplementation(async (...args: unknown[]) => {
        const ctx = await (args[5] as () => Promise<{ orgUnitId: number }>)();
        expect(ctx.orgUnitId).toBe(2); // decisions are scoped to the receiving unit
        return result as never;
      });

  it('approve refuses when no pending approval row exists', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow()], null]) // getById
      .mockResolvedValueOnce([[], null]); // findPendingApprovalId

    await expect(new EmployeeLoanService(pool).approve(1, 99)).rejects.toThrow(
      'No pending approval found for this loan'
    );
  });

  it('approve returns after a non-final decision without touching the loan row', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow()], null]) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null]) // findPendingApprovalId
      .mockResolvedValueOnce([[loanRow()], null]); // refresh

    const service = new EmployeeLoanService(pool);
    spyDecide(service, { isFinalStep: false });

    const result = await service.approve(1, 99);
    expect(result.status).toBe('pending');
    const updates = execute.mock.calls.filter((c) => String(c[0]).includes('UPDATE employee_loans'));
    expect(updates).toHaveLength(0);
  });

  it('approve diagnoses a concurrent decision on the final step', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow()], null])
      .mockResolvedValueOnce([[{ id: 501 }], null])
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]); // guarded UPDATE misses

    const service = new EmployeeLoanService(pool);
    spyDecide(service, { isFinalStep: true });

    await expect(service.approve(1, 99)).rejects.toThrow(/Cannot approve a loan that is no longer pending/);
  });

  it('approve throws when the refreshed loan cannot be re-read', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow()], null])
      .mockResolvedValueOnce([[{ id: 501 }], null])
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // guarded UPDATE
      .mockResolvedValueOnce([[], null]); // refresh gone

    const service = new EmployeeLoanService(pool);
    spyDecide(service, { isFinalStep: true });

    await expect(service.approve(1, 99)).rejects.toThrow('Failed to refresh loan');
  });

  it('reject records the decision and diagnoses a concurrent change', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow()], null])
      .mockResolvedValueOnce([[{ id: 501 }], null])
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]); // guarded UPDATE misses

    const service = new EmployeeLoanService(pool);
    spyDecide(service, undefined);

    await expect(service.reject(1, 99)).rejects.toThrow(/Cannot reject a loan that is no longer pending/);
  });

  it('reject succeeds end to end', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow()], null]) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null]) // findPendingApprovalId
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // guarded UPDATE
      .mockResolvedValueOnce([[loanRow({ status: 'rejected' })], null]) // refresh
      .mockResolvedValueOnce([{ insertId: 1 }, null]); // audit

    const service = new EmployeeLoanService(pool);
    spyDecide(service, undefined);

    const rejected = await service.reject(1, 99, 'not needed');
    expect(rejected.status).toBe('rejected');
  });
});
