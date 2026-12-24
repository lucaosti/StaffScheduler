/**
 * The authority profile.
 *
 * The property worth testing is not the shape of the response: it is that this
 * service DELEGATES. A panel that names an approver by its own reasoning is
 * worse than no panel, because it is confidently wrong at exactly the moment
 * someone is relying on it. So the cases assert that the engine's own resolver
 * is what was called, with the context a real request gets.
 *
 * The other half is the gaps: a step nobody can decide must be visible as such,
 * since that is a broken configuration and the only place it would ever show.
 *
 * @author Luca Ostinelli
 */

import { AuthorityService } from '../services/AuthorityService';
import { contextOf } from './helpers/approvalContext';

const getManagerChain = jest.fn();
jest.mock('../services/OrgUnitService', () => ({
  OrgUnitService: jest.fn().mockImplementation(() => ({ getManagerChain })),
}));

const listWorkflows = jest.fn();
jest.mock('../services/ApprovalWorkflowService', () => ({
  ApprovalWorkflowService: jest.fn().mockImplementation(() => ({ listWorkflows })),
}));

const resolveStepApprover = jest.fn();
const subjectContext = jest.fn();
jest.mock('../services/ApproverResolutionService', () => ({
  ApproverResolutionService: jest.fn().mockImplementation(() => ({ resolveStepApprover, subjectContext })),
}));

const row = (id: number) => ({ id, first_name: `First${id}`, last_name: `Last${id}`, email: `u${id}@x.y` });
const person = (id: number) => ({ id, firstName: `First${id}`, lastName: `Last${id}`, email: `u${id}@x.y` });

/** Knows people 1 to 9; `admins` hold the permission to manage roles. */
const makePool = (admins: number[] = []) => {
  const execute = jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM users WHERE id = ?')) return [(params[0] as number) < 10 ? [row(params[0] as number)] : [], null];
    if (sql.includes('FROM user_roles ur')) return [admins.map(row), null];
    throw new Error(`Unexpected query: ${sql.slice(0, 90)}`);
  });
  return { pool: { execute } as never, execute };
};

const step = (over: Record<string, unknown> = {}) => ({
  id: 1,
  workflowId: 1,
  stepOrder: 1,
  approverScope: 'unit_manager',
  approverRoleId: null,
  approverUserId: null,
  approverPermissionCode: null,
  autoApproveForOwner: true,
  escalateAfterHours: null,
  ...over,
});

const context = contextOf(1, { orgUnitId: 10, departmentIds: [3], roleIds: [7] });

beforeEach(() => {
  jest.clearAllMocks();
  getManagerChain.mockResolvedValue([{ unitId: 10, unitName: 'Ward A', manager: null }]);
  listWorkflows.mockResolvedValue([]);
  subjectContext.mockResolvedValue(context);
  resolveStepApprover.mockResolvedValue(null);
});

const profileOf = async (admins: number[] = []) => (await new AuthorityService(makePool(admins).pool).getAuthorityProfile(1))!;

/** The steps the page shows for a workflow of these steps. */
const stepsOf = async (changeType: string, ...steps: Array<Record<string, unknown>>) => {
  listWorkflows.mockResolvedValue([{ id: 1, changeType, description: null, steps: steps.map(step) }]);
  return (await profileOf()).approvals[0].steps;
};

describe('getAuthorityProfile', () => {
  it('returns null for a user who does not exist', async () => {
    expect(await new AuthorityService(makePool().pool).getAuthorityProfile(99)).toBeNull();
  });

  it('reports the manager chain from the org-unit service, not its own walk', async () => {
    const profile = await profileOf();
    expect(getManagerChain).toHaveBeenCalledWith(1);
    expect(profile.managerChain).toEqual([{ unitId: 10, unitName: 'Ward A', manager: null }]);
  });
});

describe('who would decide this person\'s requests', () => {
  it('asks the approval engine, with the context it builds for a request', async () => {
    resolveStepApprover.mockResolvedValue(2);

    const [shown] = await stepsOf('TimeOff.Request', { approverScope: 'responsibility_rule', approverPermissionCode: 'timeoff.approve' });

    expect(subjectContext).toHaveBeenCalledWith(1);
    expect(resolveStepApprover).toHaveBeenCalledWith(expect.objectContaining({ stepOrder: 1 }), context);
    expect(shown).toMatchObject({ approver: person(2), permissionCode: 'timeoff.approve', dependsOnRequest: false });
  });

  it('shows a step nobody can decide instead of dropping it', async () => {
    expect(await stepsOf('TimeOff.Request', {})).toEqual([
      { stepOrder: 1, approverScope: 'unit_manager', permissionCode: null, approver: null, dependsOnRequest: false },
    ]);
  });

  it.each([
    ['Policy.Exception', 'policy_owner', true],
    ['Loan.Request', 'unit_manager', true],
    ['Loan.Request', 'unit_structure', true],
    ['Loan.Request', 'responsibility_rule', false],
    ['Policy.Exception', 'unit_manager', false],
  ])('says whether a %s step decided by %s depends on the request', async (changeType, approverScope, depends) => {
    resolveStepApprover.mockResolvedValue(2);
    expect(await stepsOf(changeType, { approverScope })).toMatchObject([
      { dependsOnRequest: depends, approver: depends ? null : person(2) },
    ]);
  });

  it('orders the steps as they will be taken', async () => {
    const steps = await stepsOf('TimeOff.Request', { id: 2, stepOrder: 2 }, { id: 1, stepOrder: 1 });
    expect(steps.map((s) => s.stepOrder)).toEqual([1, 2]);
  });
});

describe('who can change this person\'s roles', () => {
  it('is whoever holds the permission that gates it, except the person', async () => {
    const { pool, execute } = makePool([4, 5]);

    const profile = await new AuthorityService(pool).getAuthorityProfile(1);

    expect(profile!.roleAdministrators).toEqual([person(4), person(5)]);
    const [sql, params] = execute.mock.calls.find(([statement]) => statement.includes('FROM user_roles ur'))!;
    expect(sql).toContain('u.id <> ?');
    expect(params).toEqual(['role.manage', 1]);
  });
});
