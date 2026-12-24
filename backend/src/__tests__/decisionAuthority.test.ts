/**
 * DecisionAuthority: which delegated approvals reach the shared condition. That
 * the condition admits the right people is tested on MySQL
 * (integration/approvalWorkflows.integration.test.ts).
 */

import { DecisionAuthority } from '../services/access/DecisionAuthority';
import { RbacService } from '../services/RbacService';

const setUp = (delegations: Array<{ permissionCode: string; reach: number[] | null }>) => {
  jest.spyOn(RbacService.prototype, 'getActiveDelegations').mockResolvedValue(delegations.map((d) => ({ delegatorId: 5, ...d })));
  const execute = jest.fn(async (sql: string) => {
    if (sql.includes('FROM pending_approvals')) return [[{ id: 501, request_id: 1 }, { id: 502, request_id: 2 }], null];
    // The people behind requests 1 and 2 belong to units 3 and 4.
    return [[{ id: 1, unit: 3, owner: 7, party: null }, { id: 2, unit: 4, owner: 8, party: null }], null];
  });
  return { authority: new DecisionAuthority({ execute } as never), execute };
};

describe('DecisionAuthority.condition', () => {
  it('names no approval without a delegation', async () => {
    const { authority, execute } = setUp([]);
    expect((await authority.condition(9)).params).toEqual([9, 9, 9, 9, 9, 9]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('adds the approvals of a delegated permission that lie inside the delegation', async () => {
    const { authority, execute } = setUp([{ permissionCode: 'timeoff.approve', reach: [3] }]);
    expect((await authority.condition(9)).params.slice(6)).toEqual([501]);
    expect(execute.mock.calls[0]).toEqual([expect.stringContaining('time_off_request_id IS NOT NULL'), [5]]);
  });

  it('adds all of them when the delegation is organization-wide, and none for an unrelated permission', async () => {
    const { authority } = setUp([
      { permissionCode: 'schedule.manage', reach: null },
      { permissionCode: 'loan.approve', reach: null },
    ]);
    expect((await authority.condition(9)).params.slice(6)).toEqual([501, 502]);
  });
});
