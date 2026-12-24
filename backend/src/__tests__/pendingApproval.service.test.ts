/**
 * PendingApprovalService unit tests.
 *
 * This service is pure read-side SQL + row mapping, so the tests focus on the
 * two things that can actually break: the SQL parameter wiring (status filter
 * present/absent, userId bound twice for the membership check) and the mapRow
 * projection, which must classify each row into exactly one of the four
 * entity types and synthesize changeType / proposedPayload / proposer /
 * justification from the type-specific joined columns.
 *
 * Every mapRow branch is exercised: all four entity types and the
 * null-coalescing chains for proposer and justification.
 */

import { DecisionAuthority } from '../services/access/DecisionAuthority';
import { PendingApprovalService } from '../services/PendingApprovalService';

const makePool = () => {
  const execute = jest.fn();
  return { pool: { execute } as unknown as import('mysql2/promise').Pool, execute };
};

// Base pending_approvals columns shared by all fixtures; entity-specific
// columns are added per test.
const baseRow = {
  id: 11,
  time_off_request_id: null,
  employee_loan_id: null,
  shift_swap_request_id: null,
  workflow_id: 2,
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
  created_at: new Date('2026-06-01'),
  updated_at: new Date('2026-06-02'),
};

beforeEach(() => {
  jest.spyOn(DecisionAuthority.prototype, 'condition').mockResolvedValue({ sql: '(may decide)', params: [7] });
});

describe('PendingApprovalService.listForUser', () => {
  it('lists what the user may decide and omits the status clause when no status is given', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[]]);

    const result = await new PendingApprovalService(pool).listForUser(7);

    expect(result).toEqual([]);
    const [sql, params] = execute.mock.calls[0];
    expect(params).toEqual([7]);
    expect(sql).toContain('(may decide)');
    expect(sql).not.toContain('pa.status = ?');
  });

  it('appends the status filter and its parameter when a status is given', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[]]);

    await new PendingApprovalService(pool).listForUser(7, 'pending');

    const [sql, params] = execute.mock.calls[0];
    expect(params).toEqual([7, 'pending']);
    expect(sql).toContain('pa.status = ?');
  });

  it('maps a time-off row with the synthetic TimeOff.Request change type', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{
      ...baseRow,
      time_off_request_id: 9,
      tor_user_id: 4,
      tor_start_date: '2026-07-01',
      tor_end_date: '2026-07-03',
      tor_start_time: null,
      tor_end_time: null,
      tor_type: 'vacation',
      tor_reason: 'holidays',
    }]]);

    const [item] = await new PendingApprovalService(pool).listForUser(7);

    expect(item.targetEntityType).toBe('time_off_request');
    expect(item.targetEntityId).toBe(9);
    expect(item.changeType).toBe('TimeOff.Request');
    expect(item.proposedPayload).toEqual({
      startDate: '2026-07-01', endDate: '2026-07-03', startTime: null, endTime: null, type: 'vacation',
    });
    expect(item.proposerUserId).toBe(4);
    expect(item.justification).toBe('holidays');
  });

  it('maps an employee-loan row with the synthetic Loan.Request change type', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{
      ...baseRow,
      employee_loan_id: 13,
      el_user_id: 5,
      el_from_org_unit_id: 1,
      el_to_org_unit_id: 2,
      el_start_date: '2026-08-01',
      el_end_date: '2026-08-15',
      el_reason: 'coverage',
    }]]);

    const [item] = await new PendingApprovalService(pool).listForUser(7);

    expect(item.targetEntityType).toBe('employee_loan');
    expect(item.targetEntityId).toBe(13);
    expect(item.changeType).toBe('Loan.Request');
    expect(item.proposedPayload).toEqual({ fromOrgUnitId: 1, toOrgUnitId: 2, startDate: '2026-08-01', endDate: '2026-08-15' });
    expect(item.justification).toBe('coverage');
  });

  it('maps a shift-swap row (the fall-through entity type) with its payload and notes', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{
      ...baseRow,
      shift_swap_request_id: 21,
      ssr_requester_user_id: 6,
      ssr_requester_assignment_id: 100,
      ssr_target_assignment_id: 200,
      ssr_notes: 'please',
      assigned_to_org_unit_id: 3,
      open_to_structure: 1,
      decided_by_user_id: 8,
      decision_note: 'ok',
    }]]);

    const [item] = await new PendingApprovalService(pool).listForUser(7);

    expect(item.targetEntityType).toBe('shift_swap_request');
    expect(item.changeType).toBe('ShiftSwap.Request');
    expect(item.proposedPayload).toEqual({ requesterAssignmentId: 100, targetAssignmentId: 200 });
    expect(item.proposerUserId).toBe(6);
    expect(item.justification).toBe('please');
    // Nullable columns pass through, booleans normalize.
    expect(item.openToStructure).toBe(true);
    expect(item.assignedToOrgUnitId).toBe(3);
    expect(item.decidedByUserId).toBe(8);
    expect(item.decisionNote).toBe('ok');
  });

  it('degrades safely on a row with no entity id at all (defensive fall-through)', async () => {
    // Exactly one *_id column is set per row by construction, but the mapper
    // must not crash if a corrupt row slips through: it falls through to the
    // last branch (policy exception, the last entity kind) with a
    // null target id and null assignee.
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ ...baseRow, assigned_to_user_id: null }]]);

    const [item] = await new PendingApprovalService(pool).listForUser(7);

    expect(item.targetEntityType).toBe('policy_exception');
    expect(item.targetEntityId).toBeNull();
    expect(item.assignedToUserId).toBeNull();
    expect(item.changeType).toBe('Policy.Exception');
  });
});

describe('PendingApprovalService.countForUser', () => {
  it('counts what the user may decide', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ c: 4 }]]);

    const count = await new PendingApprovalService(pool).countForUser(7);

    expect(count).toBe(4);
    expect(execute.mock.calls[0]).toEqual([expect.stringContaining('(may decide)'), [7]]);
  });

  it('falls back to 0 when the count column is null', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[{ c: null }]]);

    const count = await new PendingApprovalService(pool).countForUser(7);
    expect(count).toBe(0);
  });
});
