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

const mapRow = (r: any): PendingApprovalWithContext => {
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

  const proposerUserId =
    r.tor_user_id ?? r.el_user_id ?? r.ssr_requester_user_id ?? r.pe_requested_by_user_id;

  const justification = r.tor_reason ?? r.el_reason ?? r.ssr_notes ?? r.pe_reason ?? null;

  let proposedPayload: Record<string, unknown>;
  if (targetEntityType === 'time_off_request') {
    proposedPayload = {
      startDate: r.tor_start_date,
      endDate: r.tor_end_date,
      startTime: r.tor_start_time,
      endTime: r.tor_end_time,
      type: r.tor_type,
    };
  } else if (targetEntityType === 'employee_loan') {
    proposedPayload = { fromOrgUnitId: r.el_from_org_unit_id, toOrgUnitId: r.el_to_org_unit_id, startDate: r.el_start_date, endDate: r.el_end_date };
  } else if (targetEntityType === 'shift_swap_request') {
    proposedPayload = { requesterAssignmentId: r.ssr_requester_assignment_id, targetAssignmentId: r.ssr_target_assignment_id };
  } else {
    proposedPayload = { policyId: r.pe_policy_id, targetType: r.pe_target_type, targetId: r.pe_target_id };
  }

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
    proposedPayload,
    justification,
    proposerUserId,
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
      `SELECT pa.*,
              tor.user_id AS tor_user_id, tor.start_date AS tor_start_date, tor.end_date AS tor_end_date,
              tor.start_time AS tor_start_time, tor.end_time AS tor_end_time,
              tor.type AS tor_type, tor.reason AS tor_reason,
              el.user_id AS el_user_id, el.from_org_unit_id AS el_from_org_unit_id,
              el.to_org_unit_id AS el_to_org_unit_id, el.start_date AS el_start_date,
              el.end_date AS el_end_date, el.reason AS el_reason,
              ssr.requester_user_id AS ssr_requester_user_id,
              ssr.requester_assignment_id AS ssr_requester_assignment_id,
              ssr.target_assignment_id AS ssr_target_assignment_id, ssr.notes AS ssr_notes,
              pe.requested_by_user_id AS pe_requested_by_user_id, pe.policy_id AS pe_policy_id,
              pe.target_type AS pe_target_type, pe.target_id AS pe_target_id, pe.reason AS pe_reason
         FROM pending_approvals pa
         LEFT JOIN time_off_requests tor ON tor.id = pa.time_off_request_id
         LEFT JOIN employee_loans el ON el.id = pa.employee_loan_id
         LEFT JOIN shift_swap_requests ssr ON ssr.id = pa.shift_swap_request_id
         LEFT JOIN policy_exception_requests pe ON pe.id = pa.policy_exception_id
        WHERE ${mayDecide.sql}
          ${statusClause}
        ORDER BY pa.created_at DESC`,
      params
    );
    return (rows as any[]).map(mapRow);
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
