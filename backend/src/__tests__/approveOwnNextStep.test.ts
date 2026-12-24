/**
 * A decision that opens a second step owned by the requester approves that step
 * too, through the service's own `approve`, for every request type.
 *
 * @author Luca Ostinelli
 */

import { ApprovalDecisionService } from '../services/ApprovalDecisionService';
import { EmployeeLoanService } from '../services/EmployeeLoanService';
import { PolicyExceptionService } from '../services/PolicyExceptionService';
import { ShiftSwapService } from '../services/ShiftSwapService';
import { TimeOffService } from '../services/TimeOffService';

const REQUESTER = 7;
const APPROVER = 9;

const row = {
  id: 42,
  status: 'pending',
  user_id: REQUESTER,
  requested_by: REQUESTER,
  requester_user_id: REQUESTER,
  target_user_id: 8,
  requested_by_user_id: REQUESTER,
  start_date: '2026-05-10',
  end_date: '2026-05-15',
  shift_id: 30,
  policy_value: '{}',
};

afterEach(() => jest.restoreAllMocks());

describe('approve() on a step followed by the requester\'s own', () => {
  it.each([
    ['time off', TimeOffService],
    ['loan', EmployeeLoanService],
    ['shift swap', ShiftSwapService],
    ['policy exception', PolicyExceptionService],
  ])('approves both steps of a %s', async (_name, Service) => {
    jest
      .spyOn(ApprovalDecisionService.prototype, 'decidePendingApproval')
      .mockResolvedValue({ isFinalStep: false, autoApproveNext: true } as never);
    const conn = { execute: jest.fn().mockResolvedValue([[], null]), beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn() };
    const pool = {
      execute: jest.fn().mockResolvedValue([[row], null]),
      getConnection: jest.fn().mockResolvedValue(conn),
    } as never;
    const service = new Service(pool) as { approve: (...args: unknown[]) => Promise<unknown> };
    const firstApproval = service.approve.bind(service);
    const nextApproval = jest.spyOn(service, 'approve').mockResolvedValue({ id: 42, status: 'approved' });

    await expect(firstApproval(42, APPROVER, null, 'Acme')).resolves.toMatchObject({ status: 'approved' });

    expect(nextApproval).toHaveBeenCalledWith(42, REQUESTER, expect.stringContaining('auto-approved'), 'Acme');
  });
});
