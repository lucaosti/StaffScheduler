/**
 * ApprovalDecisionService — structure-vs-person decision delegation.
 *
 * Covers the generic machinery shared by time off, loans, shift swaps and
 * policy exceptions: assigning a decision to a structure (org unit) instead of
 * a person, the structure head keeping/delegating/opening it, the resulting
 * chain-of-command record, and the updated "may this user decide it"
 * authorization check (assignee, or any member once opened).
 */

import type { PoolConnection } from 'mysql2/promise';
import { ApprovalDecisionService } from '../services/ApprovalDecisionService';
import { NotificationService } from '../services/NotificationService';
import * as requestDescriptions from '../services/requestDescriptions';
import { WebhookService } from '../services/WebhookService';
import { ConflictError } from '../errors';

type Tuple = [unknown, unknown];

/** The connection answers from the pool's queue, so a test lists the queries in the order they run. */
const makePool = () => {
  const execute = jest.fn();
  const conn = {
    execute,
    beginTransaction: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    release: jest.fn(),
  };
  return {
    pool: { execute, getConnection: jest.fn().mockResolvedValue(conn) } as never,
    execute,
    conn: conn as unknown as PoolConnection,
  };
};

// Who is told, and what, is tested on MySQL (integration/approvalWorkflows.integration.test.ts).
beforeEach(() => {
  jest.spyOn(requestDescriptions, 'describeRequest').mockResolvedValue('a request');
  jest.spyOn(NotificationService.prototype, 'notifyWithin').mockResolvedValue(1);
  // Its query would shift the queued answers; the webhook cases below restore it.
  jest.spyOn(WebhookService.prototype, 'dispatch').mockResolvedValue();
});

const buildPaRow = (overrides: Record<string, unknown> = {}) => ({
  id: 501,
  time_off_request_id: null,
  employee_loan_id: null,
  shift_swap_request_id: 1,
  workflow_id: 10,
  step_id: 20,
  step_order: 1,
  assigned_to_user_id: 7,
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

const structureStep = {
  id: 20,
  workflowId: 10,
  stepOrder: 1,
  approverScope: 'unit_structure' as const,
  approverRoleId: null,
  approverUserId: null,
  approverPermissionCode: null,
  autoApproveForOwner: false,
  escalateAfterHours: null,
};

const personStep = {
  ...structureStep,
  approverScope: 'company_user' as const,
  approverUserId: 42,
};

describe('ApprovalDecisionService.createPendingApprovalForStep', () => {
  it('assigns to the org unit and defaults assignee to its head for a unit_structure step', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ manager_user_id: 30 }], null] as Tuple) // findUnitManager
      .mockResolvedValueOnce([{ insertId: 501 }, null] as Tuple) // INSERT pending_approvals
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30 })], null] as Tuple); // getPendingApprovalById

    const engine = new ApprovalDecisionService(pool);
    const pa = await engine.createPendingApprovalForStep(
      10,
      structureStep,
      { shiftSwapRequestId: 1 },
      { actorUserId: 7, orgUnitId: 3 }
    );

    expect(pa?.assignedToOrgUnitId).toBe(3);
    expect(pa?.assignedToUserId).toBe(30);
    const insertCall = execute.mock.calls[1];
    expect(insertCall[0]).toContain('INSERT INTO pending_approvals');
    expect(insertCall[1]).toContain(3); // assigned_to_org_unit_id
    expect(insertCall[1]).toContain(30); // assigned_to_user_id (defaulted to head)
  });

  it.each([
    ['there is no org unit', { actorUserId: 7 }],
    ['the unit has no head', { actorUserId: 7, orgUnitId: 3 }],
  ])('opens nothing for a unit_structure step when %s', async (_case, ctx) => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([[], null]);
    await expect(
      new ApprovalDecisionService(pool).createPendingApprovalForStep(10, structureStep, { shiftSwapRequestId: 1 }, ctx)
    ).resolves.toBeNull();
    expect(execute.mock.calls.some(([sql]) => String(sql).includes('INSERT'))).toBe(false);
  });

  it('assigns directly to the resolved person for a non-structure step, with no org unit', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ id: 42 }], null] as Tuple) // the named person is active
      .mockResolvedValueOnce([{ insertId: 502 }, null] as Tuple) // INSERT
      .mockResolvedValueOnce([[buildPaRow({ id: 502, assigned_to_user_id: 42 })], null] as Tuple);

    const engine = new ApprovalDecisionService(pool);
    const pa = await engine.createPendingApprovalForStep(
      10,
      personStep,
      { shiftSwapRequestId: 1 },
      { actorUserId: 7 }
    );

    expect(pa?.assignedToOrgUnitId).toBeNull();
    expect(pa?.assignedToUserId).toBe(42);
  });

  it('returns null when a person-scoped step resolves to nobody', async () => {
    const { pool } = makePool();
    const engine = new ApprovalDecisionService(pool);
    const unresolvedStep = { ...personStep, approverScope: 'policy_owner' as const };
    const pa = await engine.createPendingApprovalForStep(
      10,
      unresolvedStep,
      { shiftSwapRequestId: 1 },
      { actorUserId: 7 } // no policyOwnerId in context
    );
    expect(pa).toBeNull();
  });

  it.each([
    ['on, for the requester', true, 42, true],
    ['on, for somebody else', true, 7, false],
    ['off, for the requester', false, 42, false],
  ])('reports autoApprove with the setting %s', async (_case, autoApproveForOwner, actorUserId, expected) => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[{ id: 42 }], null] as Tuple)
      .mockResolvedValueOnce([{ insertId: 502 }, null] as Tuple)
      .mockResolvedValueOnce([[buildPaRow({ id: 502, assigned_to_user_id: 42 })], null] as Tuple);

    const pa = await new ApprovalDecisionService(pool).createPendingApprovalForStep(
      10,
      { ...personStep, autoApproveForOwner },
      { shiftSwapRequestId: 1 },
      { actorUserId }
    );
    expect(pa?.autoApprove).toBe(expected);
  });
});

describe('ApprovalDecisionService.approveOwnStep', () => {
  const decisions = new ApprovalDecisionService(makePool().pool);

  it('returns the request untouched when the step is not the requester\'s own', async () => {
    const approve = jest.fn();
    await expect(decisions.approveOwnStep(false, 'pending', approve)).resolves.toBe('pending');
    expect(approve).not.toHaveBeenCalled();
  });

  it('returns the approved request', async () => {
    await expect(decisions.approveOwnStep(true, 'pending', async () => 'approved')).resolves.toBe('approved');
  });

  it('leaves the request pending on a conflict and lets any other failure out', async () => {
    const failWith = (error: Error) => decisions.approveOwnStep(true, 'pending', () => Promise.reject(error));
    await expect(failWith(new ConflictError('duplicate'))).resolves.toBe('pending');
    await expect(failWith(new Error('db down'))).rejects.toThrow('db down');
  });
});

describe('ApprovalDecisionService.decidePendingApproval — authorization', () => {
  it('allows the direct assignee to decide', async () => {
    const { pool, conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_user_id: 7 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // guarded UPDATE
      .mockResolvedValueOnce([[], null] as Tuple) // next-step lookup -> none
      .mockResolvedValueOnce([[buildPaRow({ status: 'approved' })], null] as Tuple); // post-decision fetch

    const engine = new ApprovalDecisionService(pool);
    const result = await engine.decidePendingApproval(conn, 501, 7, 'approved', null, async () => ({ actorUserId: 7 }));
    expect(result.isFinalStep).toBe(true);
    expect(result.decision).toBe('approved');
  });

  it('allows any member of the structure to decide once opened, and records decided_by_user_id', async () => {
    const { pool, conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_user_id: null, assigned_to_org_unit_id: 3, open_to_structure: 1 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[], null] as Tuple) // delegations -> none
      .mockResolvedValueOnce([[{ 1: 1 }], null] as Tuple) // may decide
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // guarded UPDATE
      .mockResolvedValueOnce([[], null] as Tuple) // next-step lookup
      .mockResolvedValueOnce([[buildPaRow({ status: 'approved', decided_by_user_id: 55 })], null] as Tuple); // post-decision fetch

    const engine = new ApprovalDecisionService(pool);
    const result = await engine.decidePendingApproval(conn, 501, 55, 'approved', null, async () => ({ actorUserId: 55 }));
    expect(result.isFinalStep).toBe(true);

    const updateCall = execute.mock.calls[3];
    expect(updateCall[1]).toContain(55); // decided_by_user_id passed to the guarded UPDATE
  });

  it('refuses anyone else', async () => {
    const { pool, conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_user_id: 7 })], null] as Tuple)
      .mockResolvedValue([[], null] as Tuple); // no delegations, may not decide

    const engine = new ApprovalDecisionService(pool);
    await expect(
      engine.decidePendingApproval(conn, 501, 999, 'approved', null, async () => ({ actorUserId: 999 }))
    ).rejects.toThrow(/Not authorized/);
  });

  it('refuses a decision already taken', async () => {
    const { pool, conn, execute } = makePool();
    execute.mockResolvedValueOnce([[buildPaRow({ assigned_to_user_id: 7, status: 'approved' })], null] as Tuple);

    await expect(
      new ApprovalDecisionService(pool).decidePendingApproval(conn, 501, 7, 'approved', null, async () => ({ actorUserId: 7 }))
    ).rejects.toThrow(/already approved/);
    expect(execute.mock.calls[0][0]).toContain('FOR UPDATE');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('refuses an approval whose next step resolves to nobody', async () => {
    const { pool, conn, execute } = makePool();
    const nextStep = { id: 21, workflow_id: 10, step_order: 2, approver_scope: 'unit_manager', auto_approve_for_owner: 0 };
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_user_id: 7 })], null] as Tuple) // locked read
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE
      .mockResolvedValueOnce([[nextStep], null] as Tuple); // next-step lookup

    await expect(
      new ApprovalDecisionService(pool).decidePendingApproval(conn, 501, 7, 'approved', null, async () => ({ actorUserId: 7 }))
    ).rejects.toThrow(ConflictError);
  });
});

describe('ApprovalDecisionService structure delegation actions', () => {
  it('keepForSelf requires the caller to be the structure head', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ manager_user_id: 30 }], null] as Tuple); // org_units head lookup

    const engine = new ApprovalDecisionService(pool);
    await expect(engine.keepForSelf(501, 999)).rejects.toThrow(/Forbidden/);
  });

  it('keepForSelf is idempotent and logs a single "kept" reassignment', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ manager_user_id: 30 }], null] as Tuple) // head lookup
      .mockResolvedValueOnce([[], null] as Tuple) // no existing decision_reassignments row
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE pending_approvals
      .mockResolvedValueOnce([{ insertId: 1 }, null] as Tuple) // INSERT decision_reassignments
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30 })], null] as Tuple); // final refresh

    const engine = new ApprovalDecisionService(pool);
    const result = await engine.keepForSelf(501, 30);
    expect(result.assignedToUserId).toBe(30);
    const insertCall = execute.mock.calls.find(
      ([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO decision_reassignments')
    );
    expect(insertCall[0]).toContain("'kept'");
    expect(insertCall[1]).toEqual([501, 30]);
  });

  it('delegateToPerson refuses a target who is not a member of the structure', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ manager_user_id: 30 }], null] as Tuple) // head lookup — caller IS head
      .mockResolvedValueOnce([[], null] as Tuple); // membership check -> target not a member

    const engine = new ApprovalDecisionService(pool);
    await expect(engine.delegateToPerson(501, 30, 12)).rejects.toThrow(/must be a member/);
  });

  it('delegateToPerson reassigns to the target and logs the delegation', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ manager_user_id: 30 }], null] as Tuple) // head lookup
      .mockResolvedValueOnce([[{ id: 1 }], null] as Tuple) // membership check -> target IS a member
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE pending_approvals
      .mockResolvedValueOnce([{ insertId: 2 }, null] as Tuple) // INSERT decision_reassignments
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 12 })], null] as Tuple); // final refresh

    const engine = new ApprovalDecisionService(pool);
    const result = await engine.delegateToPerson(501, 30, 12);
    expect(result.assignedToUserId).toBe(12);

    const updateCall = execute.mock.calls[3];
    expect(updateCall[1]).toEqual([12, 501]);
    const insertCall = execute.mock.calls[4];
    expect(insertCall[0]).toContain("'delegated_to_person'");
    expect(insertCall[1]).toEqual([501, 30, 12]);
  });

  it('openToStructure clears the assignee and flips open_to_structure', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ manager_user_id: 30 }], null] as Tuple) // head lookup
      .mockResolvedValueOnce([{ affectedRows: 1 }, null] as Tuple) // UPDATE pending_approvals
      .mockResolvedValueOnce([{ insertId: 3 }, null] as Tuple) // INSERT decision_reassignments
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: null, open_to_structure: 1 })], null] as Tuple); // final refresh

    const engine = new ApprovalDecisionService(pool);
    const result = await engine.openToStructure(501, 30);
    expect(result.assignedToUserId).toBeNull();
    expect(result.openToStructure).toBe(true);

    const updateCall = execute.mock.calls[2];
    expect(updateCall[1]).toEqual([501]);
    const insertCall = execute.mock.calls[3];
    expect(insertCall[0]).toContain("'opened_to_structure'");
    expect(insertCall[1]).toEqual([501, 30]);
  });

  it('rejects delegate/open/keep from anyone but the structure head', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30 })], null] as Tuple)
      .mockResolvedValueOnce([[{ manager_user_id: 30 }], null] as Tuple);
    const engine = new ApprovalDecisionService(pool);
    await expect(engine.openToStructure(501, 999)).rejects.toThrow(/Forbidden/);
  });

  it('rejects reassignment once the decision is no longer pending', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30, status: 'approved' })], null] as Tuple);
    const engine = new ApprovalDecisionService(pool);
    await expect(engine.keepForSelf(501, 30)).rejects.toThrow(/not assigned to a structure|Cannot reassign/);
  });
});

describe('ApprovalDecisionService.getDecisionChain', () => {
  it('assembles the structure, reassignment history, and final decider', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({
        assigned_to_org_unit_id: 3, assigned_to_user_id: 12, status: 'approved', decided_by_user_id: 12,
      })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ id: 3, name: 'Emergency Department', manager_user_id: 30, head_name: 'Mara Demo' }], null] as Tuple) // org unit + head
      .mockResolvedValueOnce([[
        { id: 1, pending_approval_id: 501, action: 'delegated_to_person', actor_user_id: 30, target_user_id: 12, created_at: 't', actor_name: 'Mara Demo', target_name: 'Anna Demo' },
      ], null] as Tuple) // decision_reassignments
      .mockResolvedValueOnce([[{ name: 'Anna Demo' }], null] as Tuple); // decidedByName lookup

    const engine = new ApprovalDecisionService(pool);
    const chain = await engine.getDecisionChain(501, 12);

    expect(chain.assignedToOrgUnit).toEqual({ id: 3, name: 'Emergency Department', headUserId: 30, headName: 'Mara Demo' });
    expect(chain.reassignments).toHaveLength(1);
    expect(chain.reassignments[0].action).toBe('delegated_to_person');
    expect(chain.currentAssigneeUserId).toBe(12);
    expect(chain.decidedByUserId).toBe(12);
    expect(chain.decidedByName).toBe('Anna Demo');
  });

  it('returns a null structure and empty history for a person-assigned decision', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: null, assigned_to_user_id: 7 })], null] as Tuple)
      .mockResolvedValueOnce([[], null] as Tuple); // decision_reassignments — none

    const engine = new ApprovalDecisionService(pool);
    const chain = await engine.getDecisionChain(501, 7);
    expect(chain.assignedToOrgUnit).toBeNull();
    expect(chain.reassignments).toEqual([]);
    expect(chain.decidedByName).toBeNull();
  });

  it('rejects a caller with no relation to the decision (not assignee, structure member, or proposer)', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: null, assigned_to_user_id: 7 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ proposer_user_id: 55 }], null] as Tuple) // getProposerUserId -> shift_swap_requests, not the caller
      .mockResolvedValue([[], null] as Tuple); // no delegations, may not decide

    const engine = new ApprovalDecisionService(pool);
    await expect(engine.getDecisionChain(501, 999)).rejects.toThrow(/Forbidden/);
  });

  it('lets the original proposer view the chain even when not the current assignee', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: null, assigned_to_user_id: 7 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ proposer_user_id: 55 }], null] as Tuple) // getProposerUserId -> matches caller
      .mockResolvedValueOnce([[], null] as Tuple); // decision_reassignments — none

    const engine = new ApprovalDecisionService(pool);
    const chain = await engine.getDecisionChain(501, 55);
    expect(chain.assignedToOrgUnit).toBeNull();
  });

  it('lets any member of the assigned structure view the chain, even before it is opened to the whole team', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3, assigned_to_user_id: 30, open_to_structure: 0 })], null] as Tuple) // getPendingApprovalById
      .mockResolvedValueOnce([[{ dummy: 1 }], null] as Tuple) // user_org_units membership check -> found
      .mockResolvedValueOnce([[{ id: 3, name: 'Emergency Department', manager_user_id: 30, head_name: 'Mara Demo' }], null] as Tuple) // org unit + head
      .mockResolvedValueOnce([[], null] as Tuple); // decision_reassignments — none

    const engine = new ApprovalDecisionService(pool);
    const chain = await engine.getDecisionChain(501, 999);
    expect(chain.assignedToOrgUnit?.id).toBe(3);
  });
});

// ── Structure-head guard arms and small read-side helpers ────────────────────

describe('requireStructureHead guard arms (via keepForSelf)', () => {
  it('rejects a decision that is not assigned to any structure', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: null })], null]);

    await expect(new ApprovalDecisionService(pool).keepForSelf(501, 9)).rejects.toThrow(
      'This decision is not assigned to a structure'
    );
  });

  it('rejects reassignment of an already-decided approval', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([
      [buildPaRow({ assigned_to_org_unit_id: 3, status: 'approved' })],
      null,
    ]);

    await expect(new ApprovalDecisionService(pool).keepForSelf(501, 9)).rejects.toThrow(
      /Cannot reassign a decision in 'approved' status/
    );
  });

  it('rejects a caller when the unit has no manager at all', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([[buildPaRow({ assigned_to_org_unit_id: 3 })], null]) // getPendingApprovalById
      .mockResolvedValueOnce([[{ manager_user_id: null }], null]); // org_units head lookup

    await expect(new ApprovalDecisionService(pool).keepForSelf(501, 9)).rejects.toThrow('Forbidden');
  });
});

describe('reassignment concurrency conflicts', () => {
  const paAssigned = () => [[buildPaRow({ assigned_to_org_unit_id: 3 })], null];
  const headOk = () => [[{ manager_user_id: 9 }], null];

  it('keepForSelf diagnoses a concurrent decision', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce(paAssigned() as never)
      .mockResolvedValueOnce(headOk() as never)
      .mockResolvedValueOnce([[], null]) // no prior reassignment
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]); // guarded UPDATE misses

    await expect(new ApprovalDecisionService(pool).keepForSelf(501, 9)).rejects.toThrow(
      'Cannot reassign a decision that was decided concurrently'
    );
  });

  it('delegateToPerson diagnoses a concurrent decision', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce(paAssigned() as never)
      .mockResolvedValueOnce(headOk() as never)
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // membership ok
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]);

    await expect(new ApprovalDecisionService(pool).delegateToPerson(501, 9, 5)).rejects.toThrow(
      'Cannot reassign a decision that was decided concurrently'
    );
  });

  it('openToStructure diagnoses a concurrent decision', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce(paAssigned() as never)
      .mockResolvedValueOnce(headOk() as never)
      .mockResolvedValueOnce([{ affectedRows: 0 }, null]);

    await expect(new ApprovalDecisionService(pool).openToStructure(501, 9)).rejects.toThrow(
      'Cannot reassign a decision that was decided concurrently'
    );
  });
});

describe('read-side helpers', () => {
  it('entityRefFromPendingApproval maps each entity kind and rejects an unlinked row', () => {
    const svc = new ApprovalDecisionService(makePool().pool) as unknown as {
      entityRefFromPendingApproval: (pa: Record<string, unknown>) => unknown;
    };
    const base = {
      timeOffRequestId: null, employeeLoanId: null, shiftSwapRequestId: null,
      policyExceptionId: null,
    };
    expect(svc.entityRefFromPendingApproval({ ...base, timeOffRequestId: 2 })).toEqual({ timeOffRequestId: 2 });
    expect(svc.entityRefFromPendingApproval({ ...base, employeeLoanId: 3 })).toEqual({ employeeLoanId: 3 });
    expect(svc.entityRefFromPendingApproval({ ...base, shiftSwapRequestId: 4 })).toEqual({ shiftSwapRequestId: 4 });
    expect(svc.entityRefFromPendingApproval({ ...base, policyExceptionId: 5 })).toEqual({ policyExceptionId: 5 });
    expect(() => svc.entityRefFromPendingApproval(base)).toThrow('Pending approval has no linked entity');
  });

});

describe('reassignment happy paths (first time)', () => {
  const paAssigned = () => [[buildPaRow({ assigned_to_org_unit_id: 3 })], null];
  const headOk = () => [[{ manager_user_id: 9 }], null];

  it('keepForSelf assigns to the head and records the kept action once', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce(paAssigned() as never)
      .mockResolvedValueOnce(headOk() as never)
      .mockResolvedValueOnce([[], null]) // no prior reassignment
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // INSERT decision_reassignments
      .mockResolvedValueOnce(paAssigned() as never); // refetch

    await new ApprovalDecisionService(pool).keepForSelf(501, 9);

    const insert = execute.mock.calls.find((c) => String(c[0]).includes('INSERT INTO decision_reassignments'))!;
    expect(insert[1]).toEqual([501, 9]);
  });

  it('delegateToPerson reassigns to the member and records the delegation', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce(paAssigned() as never)
      .mockResolvedValueOnce(headOk() as never)
      .mockResolvedValueOnce([[{ 1: 1 }], null]) // membership ok
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // INSERT
      .mockResolvedValueOnce(paAssigned() as never); // refetch

    await new ApprovalDecisionService(pool).delegateToPerson(501, 9, 5);

    const insert = execute.mock.calls.find((c) => String(c[0]).includes('INSERT INTO decision_reassignments'))!;
    expect(insert[1]).toEqual([501, 9, 5]);
  });

  it('openToStructure clears the assignee and records the opening', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce(paAssigned() as never)
      .mockResolvedValueOnce(headOk() as never)
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE
      .mockResolvedValueOnce([{ insertId: 1 }, null]) // INSERT
      .mockResolvedValueOnce(paAssigned() as never); // refetch

    await new ApprovalDecisionService(pool).openToStructure(501, 9);

    const update = execute.mock.calls[2];
    expect(String(update[0])).toContain('open_to_structure = TRUE');
  });

  it('decidePendingApproval rejects an unknown pending approval id', async () => {
    const { pool, conn, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    await expect(
      new ApprovalDecisionService(pool).decidePendingApproval(conn, 999, 1, 'approved', null, async () => ({ actorUserId: 1 }))
    ).rejects.toThrow('Pending approval not found');
  });
});

describe('missing pending approval guards', () => {
  it.each([
    ['keepForSelf', (s: ApprovalDecisionService) => s.keepForSelf(999, 9)],
    ['delegateToPerson', (s: ApprovalDecisionService) => s.delegateToPerson(999, 9, 5)],
    ['openToStructure', (s: ApprovalDecisionService) => s.openToStructure(999, 9)],
    ['getDecisionChain', (s: ApprovalDecisionService) => s.getDecisionChain(999, 9)],
  ])('%s rejects an unknown pending approval', async (_name, call) => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    await expect(call(new ApprovalDecisionService(pool))).rejects.toThrow('Pending approval not found');
  });

  it('getProposerUserId degrades to null for a row with no linked entity', async () => {
    const svc = new ApprovalDecisionService(makePool().pool) as unknown as {
      getProposerUserId: (pa: Record<string, unknown>) => Promise<number | null>;
    };
    await expect(
      svc.getProposerUserId({
        timeOffRequestId: null, employeeLoanId: null, shiftSwapRequestId: null,
        policyExceptionId: null,
      })
    ).resolves.toBeNull();
  });
});
describe('ApprovalDecisionService.decidePendingApproval — webhook dispatch (#315)', () => {
  const pendingRow = (overrides: Record<string, unknown> = {}) => ({
    id: 1,
    time_off_request_id: null,
    employee_loan_id: null,
    shift_swap_request_id: null,
    workflow_id: 1,
    step_id: 1,
    step_order: 1,
    // Deciding user IS the assignee: no extra query.
    assigned_to_user_id: 9,
    assigned_to_org_unit_id: null,
    open_to_structure: 0,
    decided_by_user_id: null,
    status: 'pending',
    decided_at: null,
    decision_note: null,
    escalated_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  });

  /** Decides on `conn` alone: the pool answers nothing, so a query outside the transaction fails the case. */
  const decide = async (decision: 'approved' | 'rejected', subscriptions: unknown[]) => {
    jest.mocked(WebhookService.prototype.dispatch).mockRestore();
    const { conn, execute } = makePool();
    execute
      .mockResolvedValueOnce([[pendingRow()], null]) // locked read
      .mockResolvedValueOnce([{ affectedRows: 1 }, null]) // UPDATE pending_approvals
      .mockResolvedValueOnce([subscriptions, null]); // the active subscriptions
    if (subscriptions.length > 0) execute.mockResolvedValueOnce([{ insertId: 1 }, null]); // INSERT webhook_deliveries
    if (decision === 'approved') execute.mockResolvedValueOnce([[], null]); // no next step
    execute.mockResolvedValueOnce([[pendingRow({ status: decision })], null]); // the updated row

    const { pool, execute: outside } = makePool();
    const result = await new ApprovalDecisionService(pool).decidePendingApproval(conn, 1, 9, decision, null, async () => ({}) as never);
    expect(result.decision).toBe(decision);
    expect(outside).not.toHaveBeenCalled();
    return execute.mock.calls.filter(([sql]) => /INSERT INTO webhook_deliveries/.test(sql)).map(([, params]) => params);
  };

  it.each(['approved', 'rejected'] as const)('queues approval.decided in the transaction of the decision: %s', async (decision) => {
    const [params, ...others] = await decide(decision, [{ id: 3, event_types: 'approval.decided' }]);

    expect(others).toEqual([]);
    expect(params.slice(0, 2)).toEqual([3, 'approval.decided']);
    expect(JSON.parse(params[2])).toEqual({ pendingApprovalId: 1, decision, decidedBy: 9 });
  });

  it('queues nothing when there is no active subscription', async () => {
    expect(await decide('rejected', [])).toEqual([]);
  });
});

describe('ApprovalDecisionService.cancelRequest', () => {
  const cancelSql = 'UPDATE employee_loans';

  it('locks the steps, cancels the request and closes the open step', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([{ affectedRows: 1 }, null]);

    await expect(new ApprovalDecisionService(pool).cancelRequest({ employeeLoanId: 5 }, cancelSql, [5, 7])).resolves.toBe(true);

    expect(execute.mock.calls).toEqual([
      [expect.stringContaining('employee_loan_id = ? FOR UPDATE'), [5]],
      [cancelSql, [5, 7]],
      [expect.stringContaining("employee_loan_id = ? AND status = 'pending'"), ['skipped', 5]],
    ]);
  });

  it('leaves the step alone when there was nothing to cancel', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValue([{ affectedRows: 0 }, null]);

    await expect(new ApprovalDecisionService(pool).cancelRequest({ employeeLoanId: 5 }, cancelSql, [5, 7])).resolves.toBe(false);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

describe('ApprovalDecisionService.processEscalations', () => {
  const overdueRow = (id: number, request: Record<string, number>) =>
    buildPaRow({ id, shift_swap_request_id: null, policy_exception_id: null, ...request });

  /** Answers the lookup of the next manager with `managers`, and every write with `affectedRows`. */
  const answer = (execute: jest.Mock, managers: number[], affectedRows: number) =>
    execute.mockImplementation(async (sql: string) =>
      sql.includes('WITH RECURSIVE chain')
        ? [managers.map((id) => ({ manager_user_id: id })), null]
        : [{ affectedRows, insertId: 99 }, null]
    );

  it('returns an empty result when nothing is overdue', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);

    await expect(new ApprovalDecisionService(pool).processEscalations()).resolves.toEqual({ escalated: 0, items: [] });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('marks each overdue row escalated and opens a new one for the manager, for every request type', async () => {
    const { pool, execute } = makePool();
    answer(execute, [70], 1).mockResolvedValueOnce([
      [
        overdueRow(1, { time_off_request_id: 10 }),
        overdueRow(2, { employee_loan_id: 11 }),
        overdueRow(3, { shift_swap_request_id: 12 }),
        overdueRow(4, { policy_exception_id: 13 }),
      ],
      null,
    ]);

    const result = await new ApprovalDecisionService(pool).processEscalations();

    expect(result).toEqual({
      escalated: 4,
      items: [
        { pendingApprovalId: 1, entityRef: { timeOffRequestId: 10 }, escalatedToUserId: 70 },
        { pendingApprovalId: 2, entityRef: { employeeLoanId: 11 }, escalatedToUserId: 70 },
        { pendingApprovalId: 3, entityRef: { shiftSwapRequestId: 12 }, escalatedToUserId: 70 },
        { pendingApprovalId: 4, entityRef: { policyExceptionId: 13 }, escalatedToUserId: 70 },
      ],
    });
    const [, , update, insert] = execute.mock.calls;
    expect(update[0]).toContain("AND status = 'pending'");
    expect(update[1]).toEqual(['escalated', 1]);
    expect(insert[0]).toContain('INSERT INTO pending_approvals');
    expect(insert[1]).toEqual([10, null, null, null, 10, 20, 1, 70, null]);
  });

  it('opens nothing for a row decided since it was read', async () => {
    const { pool, execute } = makePool();
    answer(execute, [70], 0).mockResolvedValueOnce([[overdueRow(1, { time_off_request_id: 10 })], null]);

    await expect(new ApprovalDecisionService(pool).processEscalations()).resolves.toEqual({ escalated: 0, items: [] });
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('leaves a row nobody above can take as it is', async () => {
    const { pool, execute } = makePool();
    answer(execute, [], 1).mockResolvedValueOnce([[overdueRow(1, { time_off_request_id: 10 })], null]);

    await expect(new ApprovalDecisionService(pool).processEscalations()).resolves.toEqual({ escalated: 0, items: [] });
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
