/**
 * Pending Approval Service
 *
 * Read-side queries for the pending_approvals table. Covers all four entity
 * types a decision can be about (time-off, loan, shift swap, policy
 * exception) — exactly one of the corresponding *_id columns is
 * set per row. Write-side mutations (approve / reject / advance / delegate)
 * live in ApprovalDecisionService and the per-entity services so the full
 * entity lifecycle stays with its owner.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import { PendingApprovalWithContext, PendingApprovalEntityType } from '../types';
import { DecisionAuthority } from './access/DecisionAuthority';
import { describeRequests } from './requestDescriptions';

const mapRow = (r: any, description: string): PendingApprovalWithContext => {
  const targetEntityType: PendingApprovalEntityType = r.time_off_request_id
    ? 'time_off_request'
    : r.employee_loan_id
      ? 'employee_loan'
      : r.shift_swap_request_id
        ? 'shift_swap_request'
        : 'policy_exception';

  const changeType =
    targetEntityType === 'time_off_request'
      ? 'TimeOff.Request'
      : targetEntityType === 'employee_loan'
        ? 'Loan.Request'
        : targetEntityType === 'shift_swap_request'
          ? 'ShiftSwap.Request'
          : 'Policy.Exception';

  const targetEntityId =
    r.time_off_request_id ?? r.employee_loan_id ?? r.shift_swap_request_id ?? r.policy_exception_id ?? null;

  return {
    id: r.id,
    timeOffRequestId: r.time_off_request_id ?? null,
    employeeLoanId: r.employee_loan_id ?? null,
    shiftSwapRequestId: r.shift_swap_request_id ?? null,
    policyExceptionId: r.policy_exception_id ?? null,
    workflowId: r.workflow_id,
    stepId: r.step_id,
    stepOrder: r.step_order,
    assignedToUserId: r.assigned_to_user_id ?? null,
    assignedToOrgUnitId: r.assigned_to_org_unit_id ?? null,
    openToStructure: Boolean(r.open_to_structure),
    decidedByUserId: r.decided_by_user_id ?? null,
    status: r.status,
    decidedAt: r.decided_at ?? null,
    decisionNote: r.decision_note ?? null,
    escalatedAt: r.escalated_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    changeType,
    targetEntityType,
    targetEntityId,
    description,
    justification: r.justification,
  };
};

export class PendingApprovalService {
  private authority: DecisionAuthority;

  constructor(private pool: Pool) {
    this.authority = new DecisionAuthority(pool);
  }

  /** Lists the items the user may decide (see DecisionAuthority). */
  async listForUser(userId: number, status?: string): Promise<PendingApprovalWithContext[]> {
    const mayDecide = await this.authority.condition(userId);
    const params: (number | string)[] = [...mayDecide.params];
    let statusClause = '';
    if (status) {
      statusClause = ' AND pa.status = ?';
      params.push(status);
    }
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT pa.*, COALESCE(tor.reason, el.reason, ssr.notes, pe.reason) AS justification
         FROM pending_approvals pa
         LEFT JOIN time_off_requests tor ON tor.id = pa.time_off_request_id
         LEFT JOIN employee_loans el ON el.id = pa.employee_loan_id
         LEFT JOIN shift_swap_requests ssr ON ssr.id = pa.shift_swap_request_id
         LEFT JOIN policy_exception_requests pe ON pe.id = pa.policy_exception_id
        WHERE ${mayDecide.sql}
          ${statusClause}
        ORDER BY pa.created_at DESC, pa.id DESC`,
      params
    );
    const descriptions = await describeRequests(
      this.pool,
      rows.map((r) => ({
        timeOffRequestId: r.time_off_request_id,
        employeeLoanId: r.employee_loan_id,
        shiftSwapRequestId: r.shift_swap_request_id,
        policyExceptionId: r.policy_exception_id,
      }))
    );
    return rows.map((r, index) => mapRow(r, descriptions[index]));
  }

  async countForUser(userId: number): Promise<number> {
    const mayDecide = await this.authority.condition(userId);
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS c FROM pending_approvals pa WHERE pa.status = 'pending' AND ${mayDecide.sql}`,
      mayDecide.params
    );
    return ((rows[0] as any).c as number) ?? 0;
  }
}
