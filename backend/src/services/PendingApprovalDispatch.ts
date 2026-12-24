/**
 * Entity-agnostic dispatch for deciding a pending_approvals row.
 *
 * A pending_approvals row may belong to a time-off request, a loan, a shift
 * swap, or a policy exception, and each of those owns its own side effects
 * (advancing a workflow step, inserting an unavailability block, swapping
 * assignments, ...). Shared by the
 * `/pending-approvals/:id/approve` and `/reject` routes and by the
 * simulation harness (`scripts/simulation`), so both exercise the exact same
 * code path.
 *
 * @author Luca Ostinelli
 */

import { Pool } from 'mysql2/promise';
import { ConflictError, NotFoundError } from '../errors';
import { ApprovalDecisionService } from './ApprovalDecisionService';
import { TimeOffService } from './TimeOffService';
import { EmployeeLoanService } from './EmployeeLoanService';
import { ShiftSwapService } from './ShiftSwapService';
import { PolicyExceptionService } from './PolicyExceptionService';

export async function dispatchPendingApprovalDecision(
  pool: Pool,
  id: number,
  userId: number,
  decision: 'approved' | 'rejected',
  note: string | null,
  organizationName: string | null = null
): Promise<unknown> {
  const engine = new ApprovalDecisionService(pool);
  const pa = await engine.getPendingApprovalById(id);
  if (!pa) throw new NotFoundError('Pending approval not found');
  // The entity services decide the request's open step, which may be a later one than this.
  if (pa.status !== 'pending') throw new ConflictError(`Pending approval is already ${pa.status}`);

  if (pa.timeOffRequestId !== null) {
    const svc = new TimeOffService(pool);
    return decision === 'approved'
      ? svc.approve(pa.timeOffRequestId, userId, note, organizationName)
      : svc.reject(pa.timeOffRequestId, userId, note, organizationName);
  }
  if (pa.employeeLoanId !== null) {
    const svc = new EmployeeLoanService(pool);
    return decision === 'approved'
      ? svc.approve(pa.employeeLoanId, userId, note, organizationName)
      : svc.reject(pa.employeeLoanId, userId, note, organizationName);
  }
  if (pa.shiftSwapRequestId !== null) {
    const svc = new ShiftSwapService(pool);
    return decision === 'approved'
      ? svc.approve(pa.shiftSwapRequestId, userId, note, organizationName)
      : svc.decline(pa.shiftSwapRequestId, userId, note, organizationName);
  }
  if (pa.policyExceptionId !== null) {
    const svc = new PolicyExceptionService(pool);
    return decision === 'approved'
      ? svc.approve(pa.policyExceptionId, userId, note, organizationName)
      : svc.reject(pa.policyExceptionId, userId, note, organizationName);
  }
  throw new ConflictError('Pending approval has no linked entity');
}
