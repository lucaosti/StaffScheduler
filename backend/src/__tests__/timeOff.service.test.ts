/**
 * TimeOffService unit tests (F02).
 *
 * Uses a queueable mysql2 Pool fake. Each test queues the result tuples the
 * service is expected to consume (via `pool.execute` / `pool.getConnection`)
 * and asserts the surfaced behaviour: validation, listing, approve/reject
 * state machine, and cancel ownership rules.
 *
 * create()/approve()/reject() now also drive the shared
 * ApprovalDecisionService (pending_approvals) — see approvalDecision.service.test.ts
 * for that engine's own unit tests. `stubWorkflow` stands in for the workflow
 * in tests that are not about it.
 */

import { stubCancel } from './helpers/stubCancel';
import { stubWorkflow } from './helpers/stubWorkflow';
import { TimeOffService } from '../services/TimeOffService';
import { contextOf } from './helpers/approvalContext';
import { WebhookService } from '../services/WebhookService';

const requester = contextOf(7, { orgUnitId: 3 });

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
  created_at: '2026-04-25T12:00:00.000Z',
  updated_at: '2026-04-25T12:00:00.000Z',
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
  created_at: '2026-04-25T12:00:00.000Z',
  updated_at: '2026-04-25T12:00:00.000Z',
  ...overrides,
});

const makePool = () => {
  const execute = jest.fn().mockResolvedValue([[], null]);
  const fakeConn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
  };
  const getConnection = jest.fn().mockResolvedValue(fakeConn);
  return { pool: { execute, getConnection } as never, execute, conn: fakeConn };
};

describe('TimeOffService.create', () => {
  it('rejects when endDate is before startDate', async () => {
    const { pool } = makePool();
    const service = new TimeOffService(pool);
    await expect(
      service.create({ userId: 1, startDate: '2026-05-10', endDate: '2026-05-09' })
    ).rejects.toThrow(/endDate must be on or after/);
  });

  it('is refused, and saves nothing, while the type has no workflow', async () => {
    const { pool, execute } = makePool(); // every read is empty
    await expect(
      new TimeOffService(pool).create({ userId: 7, startDate: '2026-05-10', endDate: '2026-05-15' })
    ).rejects.toThrow(/No approval workflow configured/);
    expect(execute).not.toHaveBeenCalledWith(expect.stringContaining('INSERT'), expect.anything());
  });

  it('inserts a pending request', async () => {
    const { pool, execute } = makePool();
    stubWorkflow();
    execute
      .mockResolvedValueOnce([{ insertId: 42 }, null] as Tuple) // INSERT time_off_requests
      .mockResolvedValueOnce([[buildRow({ id: 42 })], null] as Tuple) // getById
      .mockResolvedValueOnce([{ insertId: 1, affectedRows: 1 }, null] as Tuple); // audit insert

    const service = new TimeOffService(pool);
    const created = await service.create({
      userId: 7,
      startDate: '2026-05-10',
      endDate: '2026-05-15',
      type: 'vacation',
      reason: 'Beach',
    });

    expect(created.id).toBe(42);
    expect(created.status).toBe('pending');
    expect(execute.mock.calls[0][0]).toMatch(/INSERT INTO time_off_requests/);
  });

  it('rejects creation when the workflow exists but no approver can be resolved', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ id: 10, change_type: 'TimeOff.Request', description: null }], null] as Tuple) // getWorkflowByChangeType
      .mockResolvedValueOnce([
        [
          {
            id: 20,
            workflow_id: 10,
            step_order: 1,
            approver_scope: 'unit_manager',
            approver_role_id: null,
            approver_user_id: null,
            approver_permission_code: null,
            auto_approve_for_owner: 1,
            escalate_after_hours: 48,
          },
        ],
        null,
      ] as Tuple) // hydrate workflow steps
      .mockResolvedValue([[], null]); // subjectContext: no unit, department or role

    const service = new TimeOffService(pool);
    await expect(
      service.create({ userId: 7, startDate: '2026-05-10', endDate: '2026-05-15' })
    ).rejects.toThrow(/No approver could be resolved/);
    // The entity row must never have been inserted.
    const insertCalls = execute.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO time_off_requests'));
    expect(insertCalls).toHaveLength(0);
  });
});

describe('TimeOffService.approve', () => {
  it('refuses to approve a request that is not pending', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildRow({ status: 'approved' })], null] as Tuple); // getById

    const service = new TimeOffService(pool);
    await expect(service.approve(1, 99)).rejects.toThrow(/Cannot approve request in status 'approved'/);
  });

  it('throws when no pending_approval row exists for the request', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null] as Tuple) // getById
      .mockResolvedValueOnce([[], null] as Tuple); // findPendingApprovalId -> none

    const service = new TimeOffService(pool);
    await expect(service.approve(1, 99)).rejects.toThrow(/No pending approval found/);
  });

  it('refuses when the caller is not the assignee', async () => {
    const { pool, conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null] as Tuple) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple); // findPendingApprovalId
    conn.execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person's lock
      .mockResolvedValueOnce([[buildPendingApprovalRow({ assigned_to_user_id: 5 })], null] as Tuple) // locked read
      .mockResolvedValueOnce([[], null] as Tuple) // no delegations
      .mockResolvedValueOnce([[], null] as Tuple); // may not decide

    const service = new TimeOffService(pool);
    await expect(service.approve(1, 99)).rejects.toThrow(/Not authorized/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('writes the unavailability row and links it back to the request', async () => {
    const { pool, conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null] as Tuple) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([[buildRow({ status: 'approved', unavailability_id: 555 })], null] as Tuple); // final getById
    conn.execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person's lock
      .mockResolvedValueOnce([[buildPendingApprovalRow()], null] as Tuple) // locked pending_approvals read
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // guarded UPDATE pending_approvals
      .mockResolvedValueOnce([[], null] as Tuple) // next-step lookup -> none
      .mockResolvedValueOnce([[buildPendingApprovalRow({ status: 'approved', decided_by_user_id: 99 })], null] as Tuple) // getPendingApprovalById (post-decision)
      .mockResolvedValueOnce([[buildRow()], null] as Tuple) // SELECT ... FOR UPDATE
      .mockResolvedValueOnce([[], null] as Tuple) // checkNoDuplicateUnavailability -> none
      .mockResolvedValueOnce([{ insertId: 555 }, null] as Tuple) // INSERT user_unavailability
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE time_off_requests
      .mockResolvedValueOnce([[], null] as Tuple) // not on call on those days
      .mockResolvedValueOnce([[], null] as Tuple); // no shifts on those days

    const service = new TimeOffService(pool);
    const result = await service.approve(1, 99, 'OK');

    expect(result.status).toBe('approved');
    expect(result.unavailabilityId).toBe(555);
    expect(conn.commit).toHaveBeenCalled();
    expect(conn.rollback).not.toHaveBeenCalled();
  });
});

describe('TimeOffService.reject', () => {
  it('rejects only when status is pending', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildRow({ status: 'approved' })], null] as Tuple); // getById

    const service = new TimeOffService(pool);
    await expect(service.reject(1, 99)).rejects.toThrow(/Cannot reject request in status 'approved'/);
  });

  it('rejects a pending request end to end', async () => {
    const { pool, conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null] as Tuple) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([[buildRow({ status: 'rejected' })], null] as Tuple); // final getById
    conn.execute
      .mockResolvedValueOnce([[buildPendingApprovalRow()], null] as Tuple) // locked pending_approvals read
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // guarded UPDATE pending_approvals
      .mockResolvedValueOnce([[buildPendingApprovalRow({ status: 'rejected', decided_by_user_id: 99 })], null] as Tuple) // post-decision fetch
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple); // UPDATE time_off_requests

    const service = new TimeOffService(pool);
    const result = await service.reject(1, 99);
    expect(result.status).toBe('rejected');
  });
});

describe('TimeOffService.cancel', () => {
  it('forbids cancelling a request belonging to a different user', async () => {
    const { pool, execute } = makePool();
    stubCancel(false);
    execute.mockResolvedValueOnce([[buildRow({ user_id: 7, status: 'pending' })], null] as Tuple);

    const service = new TimeOffService(pool);
    await expect(service.cancel(1, 999)).rejects.toThrow(/Forbidden/);
  });
});

// ── Workflow attachment, non-final steps and diagnosis arms ──────────────────
// Mirrors the ShiftSwapService companion suite: engine interactions are spied
// at the instance boundary so each test pins TimeOffService's orchestration
// (the engine's own behaviour has a dedicated suite).

const engineOf = (service: TimeOffService) =>
  service as unknown as {
    workflows: { getWorkflowByChangeType: (t: string) => unknown };
    resolution: {
      subjectContext: (u: number) => unknown;
      canCreatePendingApprovalForStep: (s: unknown, c: unknown) => unknown;
    };
    decisions: {
      createPendingApprovalForStep: (w: number, s: unknown, l: unknown, c: unknown) => unknown;
      decidePendingApproval: (...a: unknown[]) => unknown;
    };
  };

const timeOffWorkflow = {
  id: 10,
  changeType: 'TimeOff.Request',
  description: null,
  steps: [{ id: 20, workflowId: 10, stepOrder: 1, approverScope: 'unit_structure' }],
};

const spyWorkflowCreation = (service: TimeOffService, paResult: unknown) => {
  const engine = engineOf(service);
  jest.spyOn(engine.workflows, 'getWorkflowByChangeType').mockResolvedValue(timeOffWorkflow as never);
  jest.spyOn(engine.resolution, 'subjectContext').mockResolvedValue(requester as never);
  jest.spyOn(engine.resolution, 'canCreatePendingApprovalForStep').mockResolvedValue(true as never);
  return jest.spyOn(engine.decisions, 'createPendingApprovalForStep').mockResolvedValue(paResult as never);
};

describe('TimeOffService.create — workflow attachment', () => {
  it('attaches the first-step pending approval', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ insertId: 42 }, null]) // INSERT
      .mockResolvedValueOnce([[buildRow({ id: 42 })], null]) // getById
      .mockResolvedValueOnce([{ insertId: 1 }, null]); // audit

    const service = new TimeOffService(pool);
    const createPa = spyWorkflowCreation(service, { id: 501 });

    const created = await service.create({
      userId: 7,
      startDate: '2026-05-10',
      endDate: '2026-05-15',
      type: 'vacation',
    });

    expect(created.id).toBe(42);
    expect(createPa).toHaveBeenCalledWith(
      10,
      timeOffWorkflow.steps[0],
      { timeOffRequestId: 42 },
      requester
    );
  });

  it('approves at once, in the name of the requester, a step that is their own', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ insertId: 42 }, null]) // INSERT
      .mockResolvedValueOnce([[buildRow({ id: 42 })], null]) // getById
      .mockResolvedValueOnce([{ insertId: 1 }, null]); // audit
    const service = new TimeOffService(pool);
    spyWorkflowCreation(service, { id: 501, autoApprove: true });
    const approve = jest.spyOn(service, 'approve').mockResolvedValue({ id: 42, status: 'approved' } as never);

    const created = await service.create({ userId: 7, startDate: '2026-05-10', endDate: '2026-05-15', type: 'vacation' });

    expect(created.status).toBe('approved');
    expect(approve).toHaveBeenCalledWith(42, 7, expect.stringContaining('auto-approved'));
  });

  it('deletes the stranded request when approver resolution changes mid-flight', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ insertId: 42 }, null]) // INSERT
      .mockResolvedValueOnce([[buildRow({ id: 42 })], null]) // getById
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // audit
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // cleanup DELETE

    const service = new TimeOffService(pool);
    spyWorkflowCreation(service, null);

    await expect(
      service.create({ userId: 7, startDate: '2026-05-10', endDate: '2026-05-15', type: 'vacation' })
    ).rejects.toThrow(/approver resolution changed during creation/);

    const deleteCall = execute.mock.calls[execute.mock.calls.length - 1];
    expect(deleteCall[0]).toContain('DELETE FROM time_off_requests');
    expect(deleteCall[1]).toEqual([42]);
  });
});

describe('TimeOffService.approve — steps and diagnosis', () => {
  it('refuses when no pending approval row exists', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null]) // getById
      .mockResolvedValueOnce([[], null]); // findPendingApprovalId -> none

    await expect(new TimeOffService(pool).approve(1, 99)).rejects.toThrow(
      'No pending approval found for this time-off request'
    );
  });

  it('records a non-final decision without touching unavailability', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null]) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null]) // findPendingApprovalId
      .mockResolvedValueOnce([[buildRow()], null]); // refreshed getById

    const service = new TimeOffService(pool);
    const engine = engineOf(service);
    jest.spyOn(engine.resolution, 'subjectContext').mockResolvedValue(requester as never);
    const decide = jest
      .spyOn(engine.decisions, 'decidePendingApproval')
      .mockImplementation(async (...args: unknown[]) => {
        const ctx = await (args[5] as () => Promise<unknown>)();
        expect(ctx).toEqual(requester); // the requester's unit decides the next step
        return { isFinalStep: false } as never;
      });

    const result = await service.approve(1, 99, 'first sign-off');

    expect(result.status).toBe('pending');
    expect(decide).toHaveBeenCalledWith(conn, 501, 99, 'approved', 'first sign-off', expect.any(Function));
    expect(conn.execute).toHaveBeenCalledTimes(1); // the person's lock
  });

  it('non-final approve throws when the refreshed row cannot be re-read', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null])
      .mockResolvedValueOnce([[{ id: 501 }], null])
      .mockResolvedValueOnce([[], null]); // refreshed getById: gone

    const service = new TimeOffService(pool);
    jest.spyOn(engineOf(service).decisions, 'decidePendingApproval').mockResolvedValue({ isFinalStep: false } as never);

    await expect(service.approve(1, 99)).rejects.toThrow('Failed to retrieve approved request');
  });

  it('throws 409 when the row was decided between the auth check and the lock', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null])
      .mockResolvedValueOnce([[{ id: 501 }], null]);
    conn.execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person's lock
      .mockResolvedValueOnce([[buildRow({ status: 'approved' })], null]);

    const service = new TimeOffService(pool);
    jest.spyOn(engineOf(service).decisions, 'decidePendingApproval').mockResolvedValue({ isFinalStep: true } as never);

    await expect(service.approve(1, 99)).rejects.toThrow(/Cannot approve request in status 'approved'/);
  });

  it('blocks approval when the user already has unavailability for the same dates', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null])
      .mockResolvedValueOnce([[{ id: 501 }], null]);
    conn.execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person's lock
      .mockResolvedValueOnce([[buildRow()], null]) // FOR UPDATE
      .mockResolvedValueOnce([[{ id: 77 }], null]); // duplicate unavailability

    const service = new TimeOffService(pool);
    jest.spyOn(engineOf(service).decisions, 'decidePendingApproval').mockResolvedValue({ isFinalStep: true } as never);

    await expect(service.approve(1, 99)).rejects.toThrow(/already has unavailability recorded/);
    expect(conn.rollback).toHaveBeenCalled();
  });
});

describe('TimeOffService.reject — diagnosis arms', () => {
  const rejectWith = (updateResult: unknown, refetchRows: unknown[]) => {
    const { pool, conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null]) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null]); // findPendingApprovalId
    conn.execute.mockResolvedValueOnce([updateResult, null]); // guarded UPDATE
    for (const rows of refetchRows) execute.mockResolvedValueOnce([rows, null]);
    const service = new TimeOffService(pool);
    jest.spyOn(engineOf(service).resolution, 'subjectContext').mockResolvedValue(requester as never);
    jest.spyOn(engineOf(service).decisions, 'decidePendingApproval').mockImplementation(async (...args: unknown[]) => {
      await (args[5] as () => Promise<unknown>)();
      return undefined as never;
    });
    return service;
  };

  it('refuses a request that stopped being pending meanwhile', async () => {
    const service = rejectWith({ affectedRows: 0 }, []);
    await expect(service.reject(1, 99)).rejects.toThrow(/no longer pending/);
  });

  it('throws an internal error when the rejected row cannot be re-read', async () => {
    const service = rejectWith({ affectedRows: 1 }, [[]]);
    await expect(service.reject(1, 99)).rejects.toThrow('Failed to retrieve rejected request');
  });
});

describe('TimeOffService — residual arms', () => {
  it('final approve materializes unavailability and scopes the decision to the reviewer', async () => {
    const { pool, execute, conn } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null]) // getById (auth check)
      .mockResolvedValueOnce([[{ id: 501 }], null]); // findPendingApprovalId
    conn.execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person's lock
      .mockResolvedValueOnce([[buildRow()], null]) // FOR UPDATE
      .mockResolvedValueOnce([[], null]) // duplicate unavailability -> none
      .mockResolvedValueOnce([{ insertId: 88 }, null]) // INSERT user_unavailability
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE time_off_requests
      .mockResolvedValueOnce([[], null]) // not on call on those days
      .mockResolvedValueOnce([[], null]); // no shifts on those days
    execute
      .mockResolvedValueOnce([[buildRow({ status: 'approved', unavailability_id: 88 })], null]) // final getById
      .mockResolvedValueOnce([{ insertId: 1 }, null]); // audit

    const service = new TimeOffService(pool);
    const engine = engineOf(service);
    const decide = jest.spyOn(engine.decisions, 'decidePendingApproval').mockResolvedValue({ isFinalStep: true } as never);

    const approved = await service.approve(1, 99, 'enjoy');

    expect(approved.status).toBe('approved');
    expect(decide).toHaveBeenCalledWith(conn, 501, 99, 'approved', 'enjoy', expect.any(Function));
    expect(conn.commit).toHaveBeenCalled();
  });

  it('record takes the person off the covered shifts and tells the planner', async () => {
    const { pool, execute, conn } = makePool();
    const shift = {
      id: 300, shift_id: 30, date: '2026-05-10', start_time: '08:00:00', end_time: '16:00:00',
      department_name: 'Ward', first_name: 'Ada', last_name: 'Byron',
    };
    conn.execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person exists
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // INSERT time_off_requests
      .mockResolvedValueOnce([[], null]) // duplicate unavailability -> none
      .mockResolvedValueOnce([{ insertId: 88 }, null]) // INSERT user_unavailability
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE time_off_requests
      .mockResolvedValueOnce([[], null]) // not on call on those days
      .mockResolvedValueOnce([[shift], null]) // shifts on those days
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE shift_assignments
      .mockResolvedValueOnce([{ insertId: 5 }, null]); // INSERT notifications
    execute.mockResolvedValueOnce([[buildRow({ status: 'approved' })], null]); // getById

    const recorded = await new TimeOffService(pool).record({ userId: 7, startDate: '2026-05-10', endDate: '2026-05-15' }, 99);

    expect(recorded.uncoveredShifts).toEqual([
      { shiftId: 30, date: '2026-05-10', startTime: '08:00:00', endTime: '16:00:00', departmentName: 'Ward' },
    ]);
    expect(conn.execute.mock.calls[7]).toEqual([expect.stringContaining(`status = 'cancelled'`), [300]]);
    expect(conn.execute.mock.calls[8][1]).toEqual([
      99,
      'shift.uncovered',
      'Shifts to cover',
      'Ada Byron is absent and no longer works: 2026-05-10 08:00-16:00 Ward.',
      '/shifts?staff=30',
    ]);
  });

  it('record keeps the hours of an absence that takes a part of a day', async () => {
    const { pool, execute, conn } = makePool();
    const hours = { start_time: '08:00:00', end_time: '12:00:00' };
    conn.execute
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // the person exists
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // INSERT time_off_requests
      .mockResolvedValueOnce([[], null]) // duplicate unavailability -> none
      .mockResolvedValueOnce([{ insertId: 88 }, null]) // INSERT user_unavailability
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE time_off_requests
      .mockResolvedValueOnce([[], null]) // not on call in that time
      .mockResolvedValueOnce([[], null]); // no shifts in that time
    execute.mockResolvedValueOnce([[buildRow({ status: 'approved', end_date: '2026-05-10', ...hours })], null]); // getById
    const service = new TimeOffService(pool);
    const notify = jest.spyOn((service as any).notifications, 'notify').mockResolvedValue(undefined);

    const recorded = await service.record(
      { userId: 7, startDate: '2026-05-10', endDate: '2026-05-10', startTime: '08:00', endTime: '12:00' },
      99
    );

    expect(recorded).toMatchObject({ startTime: '08:00:00', endTime: '12:00:00' });
    expect(conn.execute.mock.calls[1][1]).toEqual([7, '2026-05-10', '2026-05-10', '08:00', '12:00', 'vacation', null]);
    expect(conn.execute.mock.calls[3][1].slice(0, 5)).toEqual([7, '2026-05-10', '2026-05-10', '08:00', '12:00']);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'An absence from 2026-05-10 08:00 to 2026-05-10 12:00 was recorded for you.' })
    );
  });

  it('list adds the leave of pending vacation requests for someone who may decide them', async () => {
    const { pool, execute } = makePool();
    const service = new TimeOffService(pool);
    jest.spyOn((service as any).authority, 'openStep').mockResolvedValue({ sql: 'NULL', params: [] });
    execute.mockResolvedValueOnce([
      [
        buildRow({ id: 1 }),
        buildRow({ id: 2, type: 'sick' }),
        buildRow({ id: 3, status: 'approved' }),
        buildRow({ id: 4, end_date: '2026-05-10', start_time: '08:00:00', end_time: '12:00:00' }),
      ],
      null,
    ]);

    const list = await service.list({ callerId: 99 });

    expect(list.map((r) => r.leave)).toEqual([
      [{ year: 2026, entitlement: null, taken: 0, requested: 6 }],
      undefined,
      undefined,
      [{ year: 2026, entitlement: null, taken: 0, requested: 0.5 }],
    ]);
  });

  it('record refuses an unknown person', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]);
    await expect(
      new TimeOffService(pool).record({ userId: 404, startDate: '2026-05-10', endDate: '2026-05-10' }, 99)
    ).rejects.toThrow('User not found');
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('reject refuses when no pending approval row exists', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildRow()], null]) // getById
      .mockResolvedValueOnce([[], null]); // findPendingApprovalId -> none

    await expect(new TimeOffService(pool).reject(1, 99)).rejects.toThrow(
      'No pending approval found for this time-off request'
    );
  });
});
