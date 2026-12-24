/**
 * Policy exception requests (deroghe).
 *
 * A user requests a derogation to a specific policy for one person on one shift.
 * The request is routed through the modern `approval_workflows`/`pending_approvals`
 * engine, exactly like time-off, loans, and shift-swap decisions, with the same ordered
 * multi-step routing, structure delegation, and responsibility rules those
 * request types get, including the immediate approval of a policy owner's own
 * request when the workflow allows it.
 *
 * `PolicyValidator` waives the violation of the person on that shift once the
 * request is approved, so only a policy that stops them there can have one.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { withTransaction } from '../utils/transaction';
import { DateUtils } from '../utils';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors';
import { ASSIGNMENT_POLICY_KEYS } from '../schemas';
import { logger } from '../config/logger';
import { ApproverResolutionService, ResolveContext } from './ApproverResolutionService';
import { ApprovalDecisionService } from './ApprovalDecisionService';
import { NotificationService } from './NotificationService';
import { PolicyService } from './PolicyService';
import { PolicyValidator } from './PolicyValidator';
import { AuditLogService } from './AuditLogService';
import { memberCondition, unitCondition } from './access/AccessPolicy';

type ExceptionStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

interface PolicyExceptionRequest {
  id: number;
  policyId: number;
  policyKey: string;
  targetType: string;
  targetId: number;
  /** Null once the shift is deleted. */
  shift: { date: string; startTime: string; endTime: string; departmentName: string } | null;
  /** Null on requests older than the column; those waive nothing. */
  userId: number | null;
  userName: string | null;
  reason: string | null;
  status: ExceptionStatus;
  requestedByUserId: number;
  requestedByName: string;
  reviewerUserId: number | null;
  reviewedAt: string | null;
  reviewNotes: string | null;
  createdAt: string;
  updatedAt: string;
}

interface CreateExceptionInput {
  policyId: number;
  shiftId: number;
  userId: number;
  reason?: string | null;
  requestedByUserId: number;
}

interface ListExceptionFilters {
  policyId?: number;
  targetType?: string;
  targetId?: number;
  status?: ExceptionStatus;
  requestedByUserId?: number;
  /** The approver's scope (AccessPolicy.scopeFilter); absent = unrestricted. */
  orgUnitIds?: number[];
}

const mapRow = (row: RowDataPacket): PolicyExceptionRequest => ({
  id: row.id as number,
  policyId: row.policy_id as number,
  policyKey: row.policy_key as string,
  targetType: row.target_type as string,
  targetId: row.target_id as number,
  shift: row.shift_date
    ? {
        date: DateUtils.toDateString(row.shift_date),
        startTime: row.start_time as string,
        endTime: row.end_time as string,
        departmentName: row.department_name as string,
      }
    : null,
  userId: row.user_id as number | null,
  userName: row.user_name as string | null,
  reason: (row.reason as string | null) ?? null,
  status: row.status as ExceptionStatus,
  requestedByUserId: row.requested_by_user_id as number,
  requestedByName: row.requested_by_name as string,
  reviewerUserId: (row.reviewer_user_id as number | null) ?? null,
  reviewedAt: (row.reviewed_at as string | null) ?? null,
  reviewNotes: (row.review_notes as string | null) ?? null,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

const SELECT_EXCEPTIONS = `
  SELECT e.*, p.policy_key, s.date AS shift_date, s.start_time, s.end_time, d.name AS department_name,
         CONCAT(u.first_name, ' ', u.last_name) AS user_name,
         CONCAT(r.first_name, ' ', r.last_name) AS requested_by_name
    FROM policy_exception_requests e
    JOIN policies p ON p.id = e.policy_id
    JOIN users r ON r.id = e.requested_by_user_id
    LEFT JOIN users u ON u.id = e.user_id
    LEFT JOIN shifts s ON s.id = e.target_id AND e.target_type IN ('shift_assignment', 'shift')
    LEFT JOIN departments d ON d.id = s.department_id`;

export class PolicyExceptionService {
  private resolution: ApproverResolutionService;
  private decisions: ApprovalDecisionService;
  private notifications: NotificationService;
  private policies: PolicyService;
  private validator: PolicyValidator;
  private audit: AuditLogService;

  constructor(private pool: Pool) {
    this.resolution = new ApproverResolutionService(pool);
    this.decisions = new ApprovalDecisionService(pool);
    this.notifications = new NotificationService(pool);
    this.policies = new PolicyService(pool);
    this.validator = new PolicyValidator(pool);
    this.audit = new AuditLogService(pool);
  }

  private async routingContext(
    requesterId: number,
    policyOwnerId: number,
    db: Pool | PoolConnection = this.pool
  ): Promise<ResolveContext> {
    return { ...(await this.resolution.subjectContext(requesterId, db)), policyOwnerId };
  }

  /** Creates an exception request and opens the first step of its workflow. */
  async create(input: CreateExceptionInput): Promise<PolicyExceptionRequest> {
    const policy = await this.policies.getById(input.policyId);
    if (!policy) throw new NotFoundError('Policy not found');
    if (!ASSIGNMENT_POLICY_KEYS.some((key) => key === policy.policyKey)) {
      throw new ConflictError(`A '${policy.policyKey}' policy cannot have exceptions: working-time limits apply to everyone.`);
    }
    const [people] = await this.pool.execute<RowDataPacket[]>(
      `SELECT EXISTS (SELECT 1 FROM policy_exception_requests e
                       WHERE e.policy_id = ? AND e.target_type = 'shift_assignment' AND e.target_id = ?
                         AND e.user_id = u.id AND e.status = 'pending') AS is_pending
         FROM users u WHERE u.id = ?`,
      [input.policyId, input.shiftId, input.userId]
    );
    if (people.length === 0) throw new NotFoundError('User not found');
    if (people[0].is_pending) throw new ConflictError('This exception has already been requested and is waiting for a decision.');
    const { violations } = await this.validator.validateAssignment(input);
    if (!violations.some((v) => v.policyId === policy.id && !v.hasApprovedException)) {
      throw new ConflictError('This policy does not stop this person from working this shift, so no exception is needed.');
    }

    const workflowCtx = await this.routingContext(input.requestedByUserId, policy.imposedByUserId);
    const { workflow } = await this.resolution.resolveFirstStep('Policy.Exception', workflowCtx);
    const [step] = workflow.steps;

    // Checked BEFORE inserting the request, as in EmployeeLoanService.create: a
    // request whose workflow cannot attach an approver would be undecidable.
    if (!(await this.resolution.canCreatePendingApprovalForStep(step, workflowCtx))) {
      throw new ConflictError(
        'No approver could be resolved for this exception request — the policy has no owner who can decide it. Ask an administrator to fix the assignment.'
      );
    }

    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO policy_exception_requests
         (policy_id, target_type, target_id, user_id, reason, status, requested_by_user_id)
       VALUES (?, 'shift_assignment', ?, ?, ?, 'pending', ?)`,
      [
        input.policyId,
        input.shiftId,
        input.userId,
        input.reason ?? null,
        input.requestedByUserId,
      ]
    );
    const created = await this.getById(res.insertId);
    if (!created) throw new Error('Failed to create exception request');
    logger.info(`Policy exception created: id=${created.id} policy=${input.policyId}`);
    await this.audit.write({
      actorId: input.requestedByUserId,
      action: 'policy_exception.create',
      entityType: 'policy_exception_request',
      entityId: created.id,
      description: `Policy exception requested for policy ${input.policyId} on shift ${input.shiftId} for user ${input.userId}`,
      justification: input.reason ?? null,
      after: { id: created.id, status: created.status, policyId: input.policyId },
    });

    const pa = await this.decisions.createPendingApprovalForStep(
      workflow.id,
      step,
      { policyExceptionId: created.id },
      workflowCtx
    );
    if (!pa) {
      // The pre-insert check passed but resolution changed underneath us
      // (e.g. the policy's owner was concurrently changed). Never leave a
      // stranded, undecidable request behind.
      await this.pool.execute(`DELETE FROM policy_exception_requests WHERE id = ?`, [created.id]);
      throw new ConflictError('No approver could be resolved for this exception request — approver resolution changed during creation. Please retry.');
    }

    return this.decisions.approveOwnStep(pa.autoApprove, created, (note) =>
      this.approve(created.id, input.requestedByUserId, note)
    );
  }

  async getById(id: number): Promise<PolicyExceptionRequest | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${SELECT_EXCEPTIONS} WHERE e.id = ? LIMIT 1`,
      [id]
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  async list(filters: ListExceptionFilters = {}): Promise<PolicyExceptionRequest[]> {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filters.policyId !== undefined) {
      conditions.push('e.policy_id = ?');
      params.push(filters.policyId);
    }
    if (filters.targetType) {
      conditions.push('e.target_type = ?');
      params.push(filters.targetType);
    }
    if (filters.targetId !== undefined) {
      conditions.push('e.target_id = ?');
      params.push(filters.targetId);
    }
    if (filters.status) {
      conditions.push('e.status = ?');
      params.push(filters.status);
    }
    if (filters.requestedByUserId !== undefined) {
      conditions.push('e.requested_by_user_id = ?');
      params.push(filters.requestedByUserId);
    }
    if (filters.orgUnitIds) {
      // The same rule as the `policyException` kind: the shift's unit, or the requester's units.
      const units = unitCondition('d.org_unit_id', filters.orgUnitIds)!;
      const requester = memberCondition('e.requested_by_user_id', filters.orgUnitIds)!;
      conditions.push(
        `IF(e.target_type IN ('shift_assignment', 'shift'),
            e.target_id IN (SELECT s.id FROM shifts s JOIN departments d ON d.id = s.department_id WHERE ${units.sql}),
            ${requester.sql})`
      );
      params.push(...units.params, ...requester.params);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${SELECT_EXCEPTIONS}${where} ORDER BY e.created_at DESC, e.id DESC LIMIT 500`,
      params
    );
    return rows.map(mapRow);
  }

  private async findPendingApprovalId(policyExceptionId: number): Promise<number | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id FROM pending_approvals WHERE policy_exception_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`,
      [policyExceptionId]
    );
    return rows.length === 0 ? null : ((rows[0] as any).id as number);
  }

  async approve(
    id: number,
    reviewerId: number,
    notes: string | null = null,
    organizationName: string | null = null
  ): Promise<PolicyExceptionRequest> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Exception request not found');
    if (existing.status !== 'pending') {
      throw new ConflictError(`Cannot approve exception in status '${existing.status}'`);
    }
    const policy = await this.policies.getById(existing.policyId);
    if (!policy) throw new NotFoundError('Policy not found');
    const pendingApprovalId = await this.findPendingApprovalId(id);
    if (pendingApprovalId === null) throw new ConflictError('No pending approval found for this exception request');
    const decision = await withTransaction(this.pool, async (conn) => {
      const result = await this.decisions.decidePendingApproval(
        conn,
        pendingApprovalId,
        reviewerId,
        'approved',
        notes,
        (db) => this.routingContext(existing.requestedByUserId, policy.imposedByUserId, db),
        organizationName
      );
      if (!result.isFinalStep) return result;
      const [res] = await conn.execute<ResultSetHeader>(
        `UPDATE policy_exception_requests
            SET status = 'approved', reviewer_user_id = ?, reviewed_at = CURRENT_TIMESTAMP, review_notes = ?
          WHERE id = ? AND status = 'pending'`,
        [reviewerId, notes, id]
      );
      if (res.affectedRows === 0) throw new ConflictError('Cannot approve an exception that is no longer pending');
      return result;
    });
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to refresh exception');
    if (!decision.isFinalStep) {
      return this.decisions.approveOwnStep(decision.autoApproveNext, refreshed, (note) =>
        this.approve(id, existing.requestedByUserId, note, organizationName)
      );
    }
    await this.audit.write({
      actorId: reviewerId,
      action: 'policy_exception.approve',
      entityType: 'policy_exception_request',
      entityId: id,
      description: `Policy exception approved`,
      justification: notes ?? null,
      after: { status: 'approved', reviewerId },
    });
    this.notifications.notifyAsync({
      userId: refreshed.requestedByUserId,
      type: 'policy.exception.approved',
      title: 'Exception approved',
      body: notes ?? 'Your policy exception was approved.',
    });
    return refreshed;
  }

  async reject(
    id: number,
    reviewerId: number,
    notes: string | null = null,
    organizationName: string | null = null
  ): Promise<PolicyExceptionRequest> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Exception request not found');
    if (existing.status !== 'pending') {
      throw new ConflictError(`Cannot reject exception in status '${existing.status}'`);
    }
    const policy = await this.policies.getById(existing.policyId);
    if (!policy) throw new NotFoundError('Policy not found');
    const pendingApprovalId = await this.findPendingApprovalId(id);
    if (pendingApprovalId === null) throw new ConflictError('No pending approval found for this exception request');
    await withTransaction(this.pool, async (conn) => {
      await this.decisions.decidePendingApproval(
        conn,
        pendingApprovalId,
        reviewerId,
        'rejected',
        notes,
        (db) => this.routingContext(existing.requestedByUserId, policy.imposedByUserId, db),
        organizationName
      );
      const [res] = await conn.execute<ResultSetHeader>(
        `UPDATE policy_exception_requests
            SET status = 'rejected', reviewer_user_id = ?, reviewed_at = CURRENT_TIMESTAMP, review_notes = ?
          WHERE id = ? AND status = 'pending'`,
        [reviewerId, notes, id]
      );
      if (res.affectedRows === 0) throw new ConflictError('Cannot reject an exception that is no longer pending');
    });
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to refresh exception');
    await this.audit.write({
      actorId: reviewerId,
      action: 'policy_exception.reject',
      entityType: 'policy_exception_request',
      entityId: id,
      description: `Policy exception rejected`,
      justification: notes ?? null,
      after: { status: 'rejected', reviewerId },
    });
    this.notifications.notifyAsync({
      userId: refreshed.requestedByUserId,
      type: 'policy.exception.rejected',
      title: 'Exception rejected',
      body: notes ?? 'Your policy exception was rejected.',
    });
    return refreshed;
  }

  async cancel(id: number, requesterId: number): Promise<PolicyExceptionRequest> {
    const cancelled = await this.decisions.cancelRequest(
      { policyExceptionId: id },
      `UPDATE policy_exception_requests
          SET status = 'cancelled'
        WHERE id = ? AND requested_by_user_id = ? AND status = 'pending'`,
      [id, requesterId]
    );
    if (!cancelled) {
      const existing = await this.getById(id);
      if (!existing) throw new NotFoundError('Exception request not found');
      if (existing.requestedByUserId !== requesterId) throw new ForbiddenError('Forbidden');
      throw new ConflictError(`Cannot cancel exception in status '${existing.status}'`);
    }
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to refresh exception');
    await this.audit.write({
      actorId: requesterId,
      action: 'policy_exception.cancel',
      entityType: 'policy_exception_request',
      entityId: id,
      description: `Policy exception request cancelled`,
      after: { status: 'cancelled' },
    });
    return refreshed;
  }
}
