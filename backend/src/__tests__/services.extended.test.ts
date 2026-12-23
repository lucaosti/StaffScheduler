/**
 * Extended service-layer tests targeting uncovered branches in:
 *   - PolicyService (CRUD, listApplicable for all scopes)
 *   - PolicyExceptionService (approve/reject/cancel and forbidden flows)
 *   - PolicyValidator (manual_assignment_locked, skill_required, no shift, applicable filtering)
 *   - ApprovalMatrixService (all approver scopes, update flow)
 *   - EmployeeLoanService (approve/reject/cancel, list filters)
 *   - OrgUnitService (CRUD, memberships)
 *
 * @author Luca Ostinelli
 */

import { ApprovalMatrixService } from '../services/ApprovalMatrixService';
import { EmployeeLoanService } from '../services/EmployeeLoanService';
import { OrgUnitService } from '../services/OrgUnitService';
import { PolicyExceptionService } from '../services/PolicyExceptionService';
import { PolicyService } from '../services/PolicyService';
import { PolicyValidator } from '../services/PolicyValidator';

type Tuple = [unknown, unknown];

const makePool = () => {
  const execute = jest.fn();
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

const policyRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  scope_type: 'global',
  scope_id: null,
  policy_key: 'min_rest_hours',
  policy_value: '{"hours":11}',
  description: null,
  imposed_by_user_id: 1,
  is_active: 1,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const matrixRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  change_type: 'Policy.Exception',
  approver_scope: 'policy_owner',
  approver_role_id: null,
  approver_user_id: null,
  auto_approve_for_owner: 1,
  description: null,
  ...overrides,
});

const exceptionRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  policy_id: 1,
  target_type: 'shift_assignment',
  target_id: 100,
  reason: null,
  status: 'pending',
  requested_by_user_id: 7,
  reviewer_user_id: null,
  reviewed_at: null,
  review_notes: null,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const loanRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  user_id: 7,
  from_org_unit_id: 1,
  to_org_unit_id: 2,
  start_date: '2026-05-10',
  end_date: '2026-05-15',
  reason: null,
  status: 'pending',
  requested_by: 99,
  approver_user_id: 99,
  reviewed_at: null,
  review_notes: null,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const loanPendingApprovalRow = (overrides: Record<string, unknown> = {}) => ({
  id: 501,
  change_request_id: null,
  time_off_request_id: null,
  employee_loan_id: 1,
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

const orgUnitRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'Unit',
  description: null,
  parent_id: null,
  manager_user_id: 10,
  is_active: 1,
  created_at: 't',
  updated_at: 't',
  ...overrides,
});

const memberRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  user_id: 7,
  org_unit_id: 1,
  is_primary: 1,
  assigned_at: 't',
  ...overrides,
});

/* ---------------- PolicyService ---------------- */

describe('PolicyService extended', () => {
  it('list (active only) appends WHERE clause', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[policyRow()], null] as Tuple);
    const svc = new PolicyService(pool);
    await svc.list(true);
    expect(execute.mock.calls[0][0]).toMatch(/WHERE is_active = 1/);
  });

  it('getById returns null when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new PolicyService(pool);
    expect(await svc.getById(99)).toBeNull();
  });

  it('listApplicable matches schedule and shift_template scopes', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        policyRow({ id: 1, scope_type: 'global' }),
        policyRow({ id: 2, scope_type: 'schedule', scope_id: 9 }),
        policyRow({ id: 3, scope_type: 'shift_template', scope_id: 4 }),
        policyRow({ id: 4, scope_type: 'org_unit', scope_id: 5 }),
      ],
      null,
    ] as Tuple);
    const svc = new PolicyService(pool);
    const r = await svc.listApplicable({
      scheduleId: 9,
      shiftTemplateId: 4,
      orgUnitIds: [],
    });
    const ids = r.map((p) => p.id).sort();
    expect(ids).toEqual([1, 2, 3]);
  });

  it('parses non-string policy_value as-is and falls back on bad JSON', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [
        policyRow({ id: 1, policy_value: 'not-json' }),
        policyRow({ id: 2, policy_value: { foo: 'bar' } }),
        policyRow({ id: 3, policy_value: null }),
      ],
      null,
    ] as Tuple);
    const svc = new PolicyService(pool);
    const all = await svc.list();
    expect(all[0].policyValue).toBe('not-json');
    expect(all[1].policyValue).toEqual({ foo: 'bar' });
    expect(all[2].policyValue).toBeNull();
  });

  it('create rejects empty key, persists otherwise', async () => {
    const { pool, execute } = makePool();
    const svc = new PolicyService(pool);
    await expect(
      svc.create({
        scopeType: 'global',
        policyKey: '   ',
        policyValue: {},
        imposedByUserId: 1,
      })
    ).rejects.toThrow(/policyKey is required/);

    execute
      .mockResolvedValueOnce([{ insertId: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[policyRow()], null] as Tuple);
    const created = await svc.create({
      scopeType: 'global',
      policyKey: 'k',
      policyValue: { hours: 11 },
      imposedByUserId: 1,
    });
    expect(created.id).toBe(1);
  });

  it('create rejects staffing_min — it has no per-assignment enforcement path', async () => {
    const { pool, execute } = makePool();
    const svc = new PolicyService(pool);
    await expect(
      svc.create({
        scopeType: 'global',
        policyKey: 'staffing_min',
        policyValue: { staff: 3 },
        imposedByUserId: 1,
      })
    ).rejects.toThrow(/not enforced/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('update rejects renaming a policy to staffing_min', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[policyRow({ id: 5, policy_key: 'min_rest_hours' })], null] as Tuple);
    const svc = new PolicyService(pool);
    await expect(svc.update(5, { policyKey: 'staffing_min' })).rejects.toThrow(/not enforced/);
  });

  it('create throws when refresh returns no row', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ insertId: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new PolicyService(pool);
    await expect(
      svc.create({ scopeType: 'global', policyKey: 'k', policyValue: 1, imposedByUserId: 1 })
    ).rejects.toThrow(/Failed to create/);
  });

  it('update/remove guard against missing rows', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new PolicyService(pool);
    await expect(svc.update(1, { policyKey: 'x' })).rejects.toThrow(/not found/);

    execute.mockResolvedValueOnce([[], null] as Tuple);
    await expect(svc.remove(1)).rejects.toThrow(/not found/);
  });

  it('update merges patch and persists', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[policyRow({ id: 5 })], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[policyRow({ id: 5, description: 'changed' })], null] as Tuple);
    const svc = new PolicyService(pool);
    const updated = await svc.update(5, {
      description: 'changed',
      isActive: false,
      scopeId: 7,
      policyValue: { hours: 12 },
    });
    expect(updated.description).toBe('changed');
  });

  it('remove deletes when present', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[policyRow()], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple);
    const svc = new PolicyService(pool);
    await svc.remove(1);
    expect(execute.mock.calls[1][0]).toMatch(/DELETE FROM policies/);
  });
});

/* ---------------- PolicyExceptionService extended ---------------- */

// Same instance-boundary spying as EmployeeLoanService's "workflow
// attachment" and "decision arms" suites: ApproverResolutionService and
// ApprovalDecisionService have their own suites, so these tests pin only
// PolicyExceptionService's own orchestration decisions rather than their
// internal SQL shape.
const policyExceptionInternalsOf = (service: PolicyExceptionService) =>
  service as unknown as {
    resolution: {
      resolveFirstStepAutoApprove: (t: string, c: unknown) => unknown;
      canCreatePendingApprovalForStep: (s: unknown, c: unknown) => unknown;
    };
    decisions: {
      createPendingApprovalForStep: (w: number, s: unknown, l: unknown, c: unknown) => unknown;
      decidePendingApproval: (...a: unknown[]) => unknown;
    };
  };

const policyExceptionWorkflow = {
  id: 11,
  changeType: 'Policy.Exception',
  requireAll: false,
  description: null,
  steps: [{ id: 21, workflowId: 11, stepOrder: 1, approverScope: 'policy_owner' }],
};

const spyPolicyExceptionCreation = (service: PolicyExceptionService) => {
  const internals = policyExceptionInternalsOf(service);
  jest
    .spyOn(internals.resolution, 'resolveFirstStepAutoApprove')
    .mockResolvedValue({ workflow: policyExceptionWorkflow, autoApprove: false, approverUserId: 8 } as never);
  jest.spyOn(internals.resolution, 'canCreatePendingApprovalForStep').mockResolvedValue(true as never);
  return internals;
};

describe('PolicyExceptionService extended', () => {
  it('create rejects when policy missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    await expect(
      svc.create({ policyId: 1, targetType: 't', targetId: 1, requestedByUserId: 1 })
    ).rejects.toThrow(/Policy not found/);
  });

  it('list applies all filters', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[exceptionRow()], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    await svc.list({
      policyId: 1,
      targetType: 'shift_assignment',
      targetId: 100,
      status: 'pending',
      requestedByUserId: 7,
    });
    expect(execute.mock.calls[0][0]).toMatch(/policy_id/);
    expect(execute.mock.calls[0][0]).toMatch(/target_type/);
    expect(execute.mock.calls[0][0]).toMatch(/status/);
  });

  it('list with no filters omits the WHERE clause', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    await svc.list();
    expect(execute.mock.calls[0][0]).not.toMatch(/WHERE/);
  });

  it('throws Failed to create exception request when getById returns null after insert (auto-approve path)', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 1 })], null] as Tuple) // policies.getById
      .mockResolvedValueOnce([{ insertId: 9 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[], null] as Tuple); // getById → null
    const svc = new PolicyExceptionService(pool);
    jest.spyOn(policyExceptionInternalsOf(svc).resolution, 'resolveFirstStepAutoApprove').mockResolvedValue({
      workflow: policyExceptionWorkflow,
      approverUserId: 1,
      autoApprove: true,
    } as never);
    await expect(
      svc.create({ policyId: 1, targetType: 't', targetId: 1, requestedByUserId: 1 })
    ).rejects.toThrow('Failed to create exception request');
  });

  it('notifies the resolved approver on a pending create without blocking on it', async () => {
    // notifyAsync is fire-and-forget (see NotificationService.notifyAsync) —
    // a failure there logs and never propagates, so create() itself must
    // succeed regardless of what the notification insert does.
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple) // policy
      .mockResolvedValueOnce([{ insertId: 9 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[exceptionRow({ id: 9, status: 'pending' })], null] as Tuple) // getById
      .mockRejectedValueOnce(new Error('notify-fail')) // notification insert fails
      .mockResolvedValue([[], null] as Tuple); // createPendingApprovalForStep's own SQL
    const svc = new PolicyExceptionService(pool);
    const internals = spyPolicyExceptionCreation(svc);
    jest.spyOn(internals.decisions, 'createPendingApprovalForStep').mockResolvedValue({ id: 501 } as never);

    const result = await svc.create({
      policyId: 1, targetType: 't', targetId: 1, requestedByUserId: 7,
    });
    expect(result.status).toBe('pending');
  });

  it('refuses upfront when the first step cannot resolve an approver', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple); // policy
    const svc = new PolicyExceptionService(pool);
    const internals = spyPolicyExceptionCreation(svc);
    (internals.resolution.canCreatePendingApprovalForStep as jest.Mock).mockResolvedValue(false);

    await expect(
      svc.create({ policyId: 1, targetType: 'shift_assignment', targetId: 100, requestedByUserId: 7 })
    ).rejects.toThrow(/policy has no owner who can decide it/);
  });

  it('create with non-actor approver yields pending, attaches the first step, and notifies', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple) // policy
      .mockResolvedValueOnce([{ insertId: 5 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[exceptionRow({ id: 5, status: 'pending' })], null] as Tuple) // SELECT created
      // fanOutNotifications-equivalent notifyAsync insert + createPendingApprovalForStep
      // fall through to a permissive default.
      .mockResolvedValue([[], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    const internals = spyPolicyExceptionCreation(svc);
    const createPa = jest
      .spyOn(internals.decisions, 'createPendingApprovalForStep')
      .mockResolvedValue({ id: 501 } as never);

    const created = await svc.create({
      policyId: 1,
      targetType: 'shift_assignment',
      targetId: 100,
      requestedByUserId: 7,
    });
    expect(created.status).toBe('pending');
    expect(createPa).toHaveBeenCalledWith(
      11,
      policyExceptionWorkflow.steps[0],
      { policyExceptionId: 5 },
      { actorUserId: 7, policyOwnerId: 8 }
    );
  });

  it('deletes the stranded request when approver resolution changes mid-flight', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple)
      .mockResolvedValueOnce([{ insertId: 5 }, null] as Tuple)
      .mockResolvedValueOnce([[exceptionRow({ id: 5, status: 'pending' })], null] as Tuple)
      .mockResolvedValue([[], null] as Tuple); // also serves the cleanup DELETE
    const svc = new PolicyExceptionService(pool);
    const internals = spyPolicyExceptionCreation(svc);
    jest.spyOn(internals.decisions, 'createPendingApprovalForStep').mockResolvedValue(null as never);

    await expect(
      svc.create({ policyId: 1, targetType: 'shift_assignment', targetId: 100, requestedByUserId: 7 })
    ).rejects.toThrow(/approver resolution changed during creation/);

    const deleteCall = execute.mock.calls.find((c) => String(c[0]).includes('DELETE FROM policy_exception_requests'));
    expect(deleteCall?.[1]).toEqual([5]);
  });

  const spyDecide = (service: PolicyExceptionService, result: unknown) =>
    jest
      .spyOn(policyExceptionInternalsOf(service).decisions, 'decidePendingApproval')
      .mockImplementation(async (...args: unknown[]) => {
        const ctx = await (args[4] as () => Promise<{ policyOwnerId: number }>)();
        expect(ctx.policyOwnerId).toBe(8); // decisions are scoped to the policy's owner
        return result as never;
      });

  it('approve throws Exception request not found when getById returns null', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    await expect(new PolicyExceptionService(pool).approve(1, 8)).rejects.toThrow('Exception request not found');
  });

  it('approve throws Policy not found when policies.getById returns null', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple) // getById existing
      .mockResolvedValueOnce([[], null] as Tuple); // policies.getById → null
    await expect(new PolicyExceptionService(pool).approve(1, 8)).rejects.toThrow('Policy not found');
  });

  it('approve refuses when no pending approval row exists', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple) // getById
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple) // policy
      .mockResolvedValueOnce([[], null] as Tuple); // findPendingApprovalId

    await expect(new PolicyExceptionService(pool).approve(1, 99)).rejects.toThrow(
      'No pending approval found for this exception request'
    );
  });

  it('approve throws Failed to refresh exception when getById returns null after the final-step UPDATE', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple) // existing
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple) // policy
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE
      .mockResolvedValueOnce([[], null] as Tuple); // refresh → null
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, { isFinalStep: true });

    await expect(svc.approve(1, 8)).rejects.toThrow('Failed to refresh exception');
  });

  it('approve flow with no notes exercises the fallback defaults', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[exceptionRow({ id: 1, status: 'approved' })], null] as Tuple)
      .mockResolvedValue([[], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, { isFinalStep: true });

    const r = await svc.approve(1, 8);
    expect(r.status).toBe('approved');
  });

  it('approve returns after a non-final decision without touching the request row', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple) // getById
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple) // policy
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple); // refresh
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, { isFinalStep: false });

    const result = await svc.approve(1, 8);
    expect(result.status).toBe('pending');
    const updates = execute.mock.calls.filter((c) => String(c[0]).includes('UPDATE policy_exception_requests'));
    expect(updates).toHaveLength(0);
  });

  it('approve throws when the refreshed request cannot be re-read after a non-final decision', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple); // refresh → null
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, { isFinalStep: false });

    await expect(svc.approve(1, 8)).rejects.toThrow('Failed to refresh exception');
  });

  it('approve diagnoses a concurrent decision on the final step', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple); // guarded UPDATE misses
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, { isFinalStep: true });

    await expect(svc.approve(1, 8)).rejects.toThrow(/Cannot approve exception in status 'pending'/);
  });

  it('approve flow updates and notifies requester', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple) // existing
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple) // policy
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE
      .mockResolvedValueOnce([[exceptionRow({ id: 1, status: 'approved' })], null] as Tuple) // refresh
      .mockResolvedValue([[], null] as Tuple); // audit + notification fall through
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, { isFinalStep: true });

    const r = await svc.approve(1, 8, 'ok');
    expect(r.status).toBe('approved');
  });

  it('approve raises when not pending', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[exceptionRow({ id: 1, status: 'approved' })], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    await expect(svc.approve(1, 8)).rejects.toThrow(/Cannot approve/);
  });

  it('reject throws Exception request not found when getById returns null', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    await expect(new PolicyExceptionService(pool).reject(1, 8)).rejects.toThrow('Exception request not found');
  });

  it('reject throws Policy not found when policies.getById returns null', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    await expect(new PolicyExceptionService(pool).reject(1, 8)).rejects.toThrow('Policy not found');
  });

  it('reject diagnoses a concurrent decision', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple); // guarded UPDATE misses
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, undefined);

    await expect(svc.reject(1, 8)).rejects.toThrow(/Cannot reject exception in status 'pending'/);
  });

  it('reject flow updates and notifies', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[exceptionRow({ id: 1, status: 'rejected' })], null] as Tuple)
      .mockResolvedValue([[], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, undefined);

    const r = await svc.reject(1, 8, 'no');
    expect(r.status).toBe('rejected');
  });

  it('reject flow with no notes exercises the fallback defaults', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[exceptionRow({ id: 1, status: 'rejected' })], null] as Tuple)
      .mockResolvedValue([[], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, undefined);

    const r = await svc.reject(1, 8);
    expect(r.status).toBe('rejected');
  });

  it('reject throws Failed to refresh exception when getById returns null after the reject UPDATE', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[exceptionRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[policyRow({ imposed_by_user_id: 8 })], null] as Tuple)
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE
      .mockResolvedValueOnce([[], null] as Tuple); // refresh → null
    const svc = new PolicyExceptionService(pool);
    spyDecide(svc, undefined);

    await expect(svc.reject(1, 8)).rejects.toThrow('Failed to refresh exception');
  });

  it('reject raises when not pending', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[exceptionRow({ id: 1, status: 'rejected' })], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    await expect(svc.reject(1, 8)).rejects.toThrow(/Cannot reject/);
  });

  it('cancel succeeds when affectedRows>0', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[exceptionRow({ id: 1, status: 'cancelled' })], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    const r = await svc.cancel(1, 7);
    expect(r.status).toBe('cancelled');
  });

  it('cancel raises when not found', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    await expect(svc.cancel(1, 7)).rejects.toThrow(/not found/);
  });

  it('cancel Forbidden when not requester', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([
        [exceptionRow({ id: 1, requested_by_user_id: 8 })],
        null,
      ] as Tuple);
    const svc = new PolicyExceptionService(pool);
    await expect(svc.cancel(1, 7)).rejects.toThrow(/Forbidden/);
  });

  it('cancel raises when wrong status', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([
        [exceptionRow({ id: 1, requested_by_user_id: 7, status: 'approved' })],
        null,
      ] as Tuple);
    const svc = new PolicyExceptionService(pool);
    await expect(svc.cancel(1, 7)).rejects.toThrow(/Cannot cancel/);
  });

  it('hasApproved returns false on count=0', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ c: 0 }], null] as Tuple);
    const svc = new PolicyExceptionService(pool);
    expect(await svc.hasApproved(1, 't', 1)).toBe(false);
  });
});

/* ---------------- PolicyValidator ---------------- */

describe('PolicyValidator', () => {
  it('throws when shift not found', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const v = new PolicyValidator(pool);
    await expect(v.validateAssignment({ userId: 1, shiftId: 99 })).rejects.toThrow(/Shift not found/);
  });

  it('flags manual_assignment_locked policies', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 9,
            schedule_id: 1,
            template_id: null,
            department_id: 1,
            date: '2026-04-25',
            start_time: '08:00',
            end_time: '16:00',
          },
        ],
        null,
      ] as Tuple) // shift lookup
      .mockResolvedValueOnce([[{ org_unit_id: 1 }], null] as Tuple) // user_org_units
      .mockResolvedValueOnce([
        [
          policyRow({
            id: 1,
            scope_type: 'global',
            policy_key: 'manual_assignment_locked',
          }),
        ],
        null,
      ] as Tuple) // listApplicable
      .mockResolvedValueOnce([[{ c: 0 }], null] as Tuple); // hasApproved
    const v = new PolicyValidator(pool);
    const r = await v.validateAssignment({ userId: 1, shiftId: 9 });
    expect(r.ok).toBe(false);
    expect(r.violations[0].policyKey).toBe('manual_assignment_locked');
  });

  it('applies a policy of any unit the person belongs to, not only the first', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ id: 9, schedule_id: null, template_id: null }], null] as Tuple) // shift lookup
      .mockResolvedValueOnce([[{ org_unit_id: 1 }, { org_unit_id: 2 }], null] as Tuple) // user_org_units
      .mockResolvedValueOnce([
        [policyRow({ scope_type: 'org_unit', scope_id: 2, policy_key: 'manual_assignment_locked' })],
        null,
      ] as Tuple) // listApplicable
      .mockResolvedValueOnce([[{ c: 0 }], null] as Tuple); // hasApproved
    const r = await new PolicyValidator(pool).validateAssignment({ userId: 1, shiftId: 9 });
    expect(r.ok).toBe(false);
    expect(r.violations[0].scopeId).toBe(2);
  });

  it('returns ok=true when no applicable policies', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 9,
            schedule_id: null,
            template_id: null,
            department_id: 1,
            date: '2026-04-25',
            start_time: '08:00',
            end_time: '16:00',
          },
        ],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple) // user_org_units empty
      .mockResolvedValueOnce([[], null] as Tuple); // listApplicable empty
    const v = new PolicyValidator(pool);
    const r = await v.validateAssignment({ userId: 1, shiftId: 9 });
    expect(r.ok).toBe(true);
    expect(r.violations).toHaveLength(0);
  });

  it('approved exception lifts violations', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 9,
            schedule_id: null,
            template_id: null,
            department_id: 1,
            date: '2026-04-25',
            start_time: '08:00',
            end_time: '16:00',
          },
        ],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[{ org_unit_id: 1 }], null] as Tuple)
      .mockResolvedValueOnce([
        [policyRow({ policy_key: 'manual_assignment_locked' })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[{ c: 1 }], null] as Tuple);
    const v = new PolicyValidator(pool);
    const r = await v.validateAssignment({ userId: 1, shiftId: 9 });
    expect(r.ok).toBe(true);
    expect(r.violations[0].hasApprovedException).toBe(true);
  });

  it('skill_required blocks when the candidate is missing a required skill', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 9,
            schedule_id: null,
            template_id: null,
            department_id: 1,
            date: '2026-04-25',
            start_time: '08:00',
            end_time: '16:00',
          },
        ],
        null,
      ] as Tuple) // shift lookup
      .mockResolvedValueOnce([[{ org_unit_id: 1 }], null] as Tuple) // user_org_units
      .mockResolvedValueOnce([
        [policyRow({ id: 3, policy_key: 'skill_required', policy_value: { skillIds: [10, 11] } })],
        null,
      ] as Tuple) // listApplicable
      .mockResolvedValueOnce([[{ skill_id: 10 }], null] as Tuple) // user_skills — only 10, missing 11
      .mockResolvedValueOnce([[{ c: 0 }], null] as Tuple); // hasApproved
    const v = new PolicyValidator(pool);
    const r = await v.validateAssignment({ userId: 1, shiftId: 9 });
    expect(r.ok).toBe(false);
    expect(r.violations[0].policyKey).toBe('skill_required');
    expect(r.violations[0].message).toMatch(/11/);
  });

  it('skill_required passes when the candidate holds every required skill', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 9,
            schedule_id: null,
            template_id: null,
            department_id: 1,
            date: '2026-04-25',
            start_time: '08:00',
            end_time: '16:00',
          },
        ],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[{ org_unit_id: 1 }], null] as Tuple)
      .mockResolvedValueOnce([
        [policyRow({ id: 3, policy_key: 'skill_required', policy_value: { skillIds: [10] } })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[{ skill_id: 10 }], null] as Tuple);
    const v = new PolicyValidator(pool);
    const r = await v.validateAssignment({ userId: 1, shiftId: 9 });
    expect(r.ok).toBe(true);
    expect(r.violations).toHaveLength(0);
  });

  it('skill_required with a malformed policyValue is treated as unset, not enforced', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 9,
            schedule_id: null,
            template_id: null,
            department_id: 1,
            date: '2026-04-25',
            start_time: '08:00',
            end_time: '16:00',
          },
        ],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([
        [policyRow({ id: 3, policy_key: 'skill_required', policy_value: {} })],
        null,
      ] as Tuple);
    const v = new PolicyValidator(pool);
    const r = await v.validateAssignment({ userId: 1, shiftId: 9 });
    expect(r.ok).toBe(true);
    expect(r.violations).toHaveLength(0);
  });

  it('non-blocking keys (e.g. min_rest_hours) emit no violation', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 9,
            schedule_id: null,
            template_id: null,
            department_id: 1,
            date: '2026-04-25',
            start_time: '08:00',
            end_time: '16:00',
          },
        ],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple)
      .mockResolvedValueOnce([
        [policyRow({ policy_key: 'min_rest_hours' })],
        null,
      ] as Tuple);
    const v = new PolicyValidator(pool);
    const r = await v.validateAssignment({ userId: 1, shiftId: 9 });
    expect(r.violations).toHaveLength(0);
  });
});

/* ---------------- ApprovalMatrixService ---------------- */

describe('ApprovalMatrixService', () => {
  it('list returns rows mapped', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[matrixRow()], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const rows = await svc.list();
    expect(rows[0].changeType).toBe('Policy.Exception');
  });

  it('getByChangeType returns null when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    expect(await svc.getByChangeType('X')).toBeNull();
  });

  it('update raises when not found', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    await expect(svc.update('X', { description: 'd' })).rejects.toThrow(/not found/);
  });

  it('update persists merged values', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[matrixRow()], null] as Tuple) // getByChangeType
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE
      .mockResolvedValueOnce([[matrixRow({ description: 'new' })], null] as Tuple); // refresh
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.update('Policy.Exception', { description: 'new' });
    expect(r.description).toBe('new');
  });

  it('resolves policy_owner scope', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[matrixRow()], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('Policy.Exception', { policyOwnerId: 5, actorUserId: 5 });
    expect(r.approverUserId).toBe(5);
    expect(r.autoApprove).toBe(true);
  });

  it('resolves unit_manager scope (found)', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[matrixRow({ approver_scope: 'unit_manager' })], null] as Tuple)
      .mockResolvedValueOnce([[{ manager_user_id: 9 }], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('X', { orgUnitId: 1, actorUserId: 9 });
    expect(r.approverUserId).toBe(9);
  });

  it('unit_manager returns null when no orgUnitId', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[matrixRow({ approver_scope: 'unit_manager' })], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('X', { actorUserId: 9 });
    expect(r.approverUserId).toBeNull();
  });

  it('unit_manager_chain walks parent chain', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [matrixRow({ approver_scope: 'unit_manager_chain' })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[{ manager_user_id: null, parent_id: 2 }], null] as Tuple)
      .mockResolvedValueOnce([[{ manager_user_id: 7, parent_id: null }], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('X', { orgUnitId: 1, actorUserId: 0 });
    expect(r.approverUserId).toBe(7);
  });

  it('unit_manager_chain returns null when chain ends', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [matrixRow({ approver_scope: 'unit_manager_chain' })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[{ manager_user_id: null, parent_id: null }], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('X', { orgUnitId: 1, actorUserId: 0 });
    expect(r.approverUserId).toBeNull();
  });

  it('unit_manager_chain returns null when unit missing', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [matrixRow({ approver_scope: 'unit_manager_chain' })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('X', { orgUnitId: 1, actorUserId: 0 });
    expect(r.approverUserId).toBeNull();
  });

  it('company_role finds first active', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [matrixRow({ approver_scope: 'company_role', approver_role_id: 1 })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[{ id: 1 }], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('X', { actorUserId: 1 });
    expect(r.approverUserId).toBe(1);
  });

  it('company_role returns null without role', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [matrixRow({ approver_scope: 'company_role', approver_role_id: null })],
      null,
    ] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('X', { actorUserId: 1 });
    expect(r.approverUserId).toBeNull();
  });

  it('company_user uses explicit user', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [matrixRow({ approver_scope: 'company_user', approver_user_id: 42 })],
      null,
    ] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    const r = await svc.resolve('X', { actorUserId: 42 });
    expect(r.approverUserId).toBe(42);
    expect(r.autoApprove).toBe(true);
  });

  it('throws when no row exists', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new ApprovalMatrixService(pool);
    await expect(svc.resolve('X', { actorUserId: 1 })).rejects.toThrow(/No approval matrix/);
  });
});

/* ---------------- EmployeeLoanService extended ---------------- */

describe('EmployeeLoanService extended', () => {
  it('refuses same-source/target', async () => {
    const { pool } = makePool();
    const svc = new EmployeeLoanService(pool);
    await expect(
      svc.create({
        userId: 7,
        fromOrgUnitId: 1,
        toOrgUnitId: 1,
        startDate: '2026-05-10',
        endDate: '2026-05-15',
        requestedBy: 99,
      })
    ).rejects.toThrow(/source and target unit must differ/);
  });

  it('list applies all filters', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[loanRow()], null] as Tuple);
    const svc = new EmployeeLoanService(pool);
    await svc.list({
      userId: 7,
      toOrgUnitId: 2,
      fromOrgUnitId: 1,
      status: 'pending',
    });
    expect(execute.mock.calls[0][0]).toMatch(/user_id/);
    expect(execute.mock.calls[0][0]).toMatch(/to_org_unit_id/);
    expect(execute.mock.calls[0][0]).toMatch(/from_org_unit_id/);
    expect(execute.mock.calls[0][0]).toMatch(/status/);
  });

  it('approve returns Not authorized when actor is not the resolved assignee', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow({ id: 1 })], null] as Tuple) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([[loanPendingApprovalRow({ assigned_to_user_id: 5 })], null] as Tuple); // getPendingApprovalById
    const svc = new EmployeeLoanService(pool);
    await expect(svc.approve(1, 99)).rejects.toThrow(/Not authorized/);
  });

  it('approve raises when affected=0', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [loanRow({ id: 1, status: 'approved' })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([
        [matrixRow({ approver_scope: 'unit_manager' })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([[{ manager_user_id: 99 }], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple);
    const svc = new EmployeeLoanService(pool);
    await expect(svc.approve(1, 99)).rejects.toThrow(/Cannot approve/);
  });

  it('approve happy path notifies user', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow({ id: 1 })], null] as Tuple) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([[loanPendingApprovalRow()], null] as Tuple) // getPendingApprovalById (pre)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // guarded UPDATE pending_approvals
      .mockResolvedValueOnce([[], null] as Tuple) // next-step lookup -> none
      .mockResolvedValueOnce([[loanPendingApprovalRow({ status: 'approved' })], null] as Tuple) // post-decision fetch
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE employee_loans
      .mockResolvedValueOnce([
        [loanRow({ id: 1, status: 'approved' })],
        null,
      ] as Tuple)
      .mockResolvedValueOnce([{ insertId: 1 }, null] as Tuple)
      .mockResolvedValueOnce([
        [
          {
            id: 1,
            user_id: 7,
            type: 'loan.approved',
            title: 't',
            body: 'b',
            link: null,
            is_read: 0,
            created_at: 'x',
            read_at: null,
          },
        ],
        null,
      ] as Tuple);
    const svc = new EmployeeLoanService(pool);
    const r = await svc.approve(1, 99);
    expect(r.status).toBe('approved');
  });

  it('reject Not authorized / not found / wrong status', async () => {
    const { pool, execute } = makePool();
    const svc = new EmployeeLoanService(pool);

    execute.mockResolvedValueOnce([[], null] as Tuple); // getById -> not found
    await expect(svc.reject(1, 1)).rejects.toThrow(/Loan not found/);

    execute
      .mockResolvedValueOnce([[loanRow({ id: 1 })], null] as Tuple) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([[loanPendingApprovalRow({ assigned_to_user_id: 5 })], null] as Tuple); // getPendingApprovalById
    await expect(svc.reject(1, 99)).rejects.toThrow(/Not authorized/);

    // Already decided — existing.status !== 'pending' short-circuits before
    // any pending_approval lookup.
    execute.mockResolvedValueOnce([[loanRow({ id: 1, status: 'rejected' })], null] as Tuple);
    await expect(svc.reject(1, 99)).rejects.toThrow(/Cannot reject/);
  });

  it('reject happy notifies requester', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[loanRow({ id: 1 })], null] as Tuple) // getById
      .mockResolvedValueOnce([[{ id: 501 }], null] as Tuple) // findPendingApprovalId
      .mockResolvedValueOnce([[loanPendingApprovalRow()], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // guarded UPDATE pending_approvals
      .mockResolvedValueOnce([[loanPendingApprovalRow({ status: 'rejected' })], null] as Tuple) // post-decision fetch
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE employee_loans
      .mockResolvedValueOnce([[loanRow({ id: 1, status: 'rejected' })], null] as Tuple)
      .mockResolvedValueOnce([{ insertId: 1 }, null] as Tuple)
      .mockResolvedValueOnce([
        [
          {
            id: 1,
            user_id: 99,
            type: 'loan.rejected',
            title: 't',
            body: null,
            link: null,
            is_read: 0,
            created_at: 'x',
            read_at: null,
          },
        ],
        null,
      ] as Tuple);
    const svc = new EmployeeLoanService(pool);
    const r = await svc.reject(1, 99, 'no');
    expect(r.status).toBe('rejected');
  });

  it('cancel succeeds', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[loanRow({ id: 1, status: 'cancelled' })], null] as Tuple);
    const svc = new EmployeeLoanService(pool);
    const r = await svc.cancel(1, 99);
    expect(r.status).toBe('cancelled');
  });

  it('cancel branches: not found, forbidden, wrong status', async () => {
    const { pool, execute } = makePool();
    const svc = new EmployeeLoanService(pool);

    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    await expect(svc.cancel(1, 99)).rejects.toThrow(/Loan not found/);

    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([[loanRow({ id: 1, requested_by: 5 })], null] as Tuple);
    await expect(svc.cancel(1, 99)).rejects.toThrow(/Forbidden/);

    execute
      .mockResolvedValueOnce([{ affectedRows: 0 }, null] as Tuple)
      .mockResolvedValueOnce([
        [loanRow({ id: 1, requested_by: 99, status: 'rejected' })],
        null,
      ] as Tuple);
    await expect(svc.cancel(1, 99)).rejects.toThrow(/Cannot cancel/);
  });

  it('isOnLoan zero when count missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ c: 0 }], null] as Tuple);
    const svc = new EmployeeLoanService(pool);
    expect(await svc.isOnLoan(7, 2, '2026-05-12')).toBe(false);
  });

  it('getById returns null when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new EmployeeLoanService(pool);
    expect(await svc.getById(99)).toBeNull();
  });
});

/* ---------------- OrgUnitService extended ---------------- */

describe('OrgUnitService extended', () => {
  it('getById returns null when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new OrgUnitService(pool);
    expect(await svc.getById(1)).toBeNull();
  });

  it('create rejects unknown parent', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new OrgUnitService(pool);
    await expect(svc.create({ name: 'X', parentId: 9 })).rejects.toThrow(/parent org unit not found/);
  });

  it('create with valid parent succeeds', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[orgUnitRow({ id: 5 })], null] as Tuple)
      .mockResolvedValueOnce([{ insertId: 11 }, null] as Tuple)
      .mockResolvedValueOnce([[orgUnitRow({ id: 11, parent_id: 5 })], null] as Tuple);
    const svc = new OrgUnitService(pool);
    const r = await svc.create({ name: 'C', parentId: 5 });
    expect(r.id).toBe(11);
  });

  it('update detects cycles', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[orgUnitRow({ id: 1 })], null] as Tuple) // existing
      .mockResolvedValueOnce([[{ parent_id: 1 }], null] as Tuple); // cycle
    const svc = new OrgUnitService(pool);
    await expect(svc.update(1, { parentId: 2 })).rejects.toThrow(/cycle detected/);
  });

  it('update rejects when parent missing in walk', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[orgUnitRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple);
    const svc = new OrgUnitService(pool);
    await expect(svc.update(1, { parentId: 2 })).rejects.toThrow(/parent org unit not found/);
  });

  it('update merges and persists', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[orgUnitRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([[{ parent_id: null }], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([
        [orgUnitRow({ id: 1, name: 'Renamed', parent_id: 2 })],
        null,
      ] as Tuple);
    const svc = new OrgUnitService(pool);
    const r = await svc.update(1, { parentId: 2, name: 'Renamed', isActive: false });
    expect(r.name).toBe('Renamed');
  });

  it('update without parent change still updates', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[orgUnitRow({ id: 1 })], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple)
      .mockResolvedValueOnce([[orgUnitRow({ id: 1, name: 'New' })], null] as Tuple);
    const svc = new OrgUnitService(pool);
    const r = await svc.update(1, { name: 'New' });
    expect(r.name).toBe('New');
  });

  it('update raises when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new OrgUnitService(pool);
    await expect(svc.update(1, {})).rejects.toThrow(/Org unit not found/);
  });

  it('remove raises when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new OrgUnitService(pool);
    await expect(svc.remove(1)).rejects.toThrow(/Org unit not found/);
  });

  it('remove deletes', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[orgUnitRow()], null] as Tuple)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple);
    const svc = new OrgUnitService(pool);
    await svc.remove(1);
    expect(execute.mock.calls[1][0]).toMatch(/DELETE FROM org_units/);
  });

  it('listMembers, listForUser, getPrimary', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[memberRow()], null] as Tuple)
      .mockResolvedValueOnce([[memberRow()], null] as Tuple)
      .mockResolvedValueOnce([[orgUnitRow()], null] as Tuple);
    const svc = new OrgUnitService(pool);
    expect((await svc.listMembers(1)).length).toBe(1);
    expect((await svc.listForUser(7)).length).toBe(1);
    expect((await svc.getPrimaryUnitForUser(7))?.id).toBe(1);
  });

  it('getPrimary returns null when missing', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new OrgUnitService(pool);
    expect(await svc.getPrimaryUnitForUser(7)).toBeNull();
  });

  it('addMember (primary) locks the person, demotes others, returns row', async () => {
    const { pool, execute, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 7 }], null]) // lock the person (#964)
      .mockResolvedValueOnce([[{ id: 40 }], null]) // their current primary
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // demote it, by id
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // INSERT
    execute.mockResolvedValueOnce([[memberRow()], null] as Tuple);
    const svc = new OrgUnitService(pool);
    const r = await svc.addMember(7, 1, true);
    expect(r.userId).toBe(7);
    expect(conn.execute.mock.calls[0][0]).toMatch(/FROM users WHERE id = \? FOR UPDATE/);
    expect(conn.commit).toHaveBeenCalled();
  });

  it('addMember (non-primary) does not demote', async () => {
    const { pool, execute, conn } = makePool();
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]);
    execute.mockResolvedValueOnce([[memberRow({ is_primary: 0 })], null] as Tuple);
    const svc = new OrgUnitService(pool);
    const r = await svc.addMember(7, 1, false);
    expect(r.isPrimary).toBe(false);
  });

  it('addMember rolls back on error', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockRejectedValueOnce(new Error('boom'));
    const svc = new OrgUnitService(pool);
    await expect(svc.addMember(7, 1, true)).rejects.toThrow(/boom/);
    expect(conn.rollback).toHaveBeenCalled();
  });

  it('addMember raises when refresh empty', async () => {
    const { pool, execute, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[{ id: 7 }], null]) // lock the person
      .mockResolvedValueOnce([[], null]) // no current primary
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]); // INSERT
    execute.mockResolvedValueOnce([[], null] as Tuple);
    const svc = new OrgUnitService(pool);
    await expect(svc.addMember(7, 1, true)).rejects.toThrow(/Membership not found/);
  });

  it('removeMember executes delete', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple);
    const svc = new OrgUnitService(pool);
    await svc.removeMember(7, 1);
    expect(execute.mock.calls[0][0]).toMatch(/DELETE FROM user_org_units/);
  });
});
