/**
 * Approval Decision Service
 *
 * Owns the `pending_approvals` lifecycle: creating a step's approval gate,
 * deciding it (approve/reject, advancing to the next step), the structure
 * head's reassignment actions (keep/delegate/open), reading the decision
 * chain, and escalating overdue decisions. Split out of the former
 * `ApprovalEngineService` — this is the piece that mutates decisions, as
 * opposed to `ApprovalWorkflowService` (configuration) and
 * `ApproverResolutionService` (read-only "who approves this" resolution),
 * which it composes for the parts of pending-approval creation that need
 * scope resolution.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { withTransaction } from '../utils/transaction';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors';
import { nextState, actionForDecision } from './ApprovalStateMachine';
import { ApprovalStep, ApproverScope, PendingApproval, DecisionChain } from '../types';
import { logger } from '../config/logger';
import { ApproverResolutionService, MAX_ORG_DEPTH, ResolveContext } from './ApproverResolutionService';
import { NotificationService } from './NotificationService';
import { WebhookService } from './WebhookService';
import { DecisionAuthority, notAParty } from './access/DecisionAuthority';

/** Exactly one of these must be set — identifies which entity a pending_approvals row decides on. */
export interface PendingApprovalEntityRef {
  timeOffRequestId?: number;
  employeeLoanId?: number;
  shiftSwapRequestId?: number;
  policyExceptionId?: number;
}

export interface DecidePendingApprovalResult {
  pendingApproval: PendingApproval;
  decision: 'approved' | 'rejected';
  /** True when this was the last step (rejected, or approved with no further step). */
  isFinalStep: boolean;
  /** True when the next step is the requester's own and may be approved at once — see `approveOwnStep`. */
  autoApproveNext?: boolean;
}

const AUTO_APPROVAL_NOTE = 'auto-approved (the requester is the approver)';

const REQUEST_NAMES: Record<keyof PendingApprovalEntityRef, string> = {
  timeOffRequestId: 'Time-off request',
  employeeLoanId: 'Loan request',
  shiftSwapRequestId: 'Shift swap request',
  policyExceptionId: 'Policy exception request',
};

const REQUEST_COLUMNS: Record<keyof PendingApprovalEntityRef, string> = {
  timeOffRequestId: 'time_off_request_id',
  employeeLoanId: 'employee_loan_id',
  shiftSwapRequestId: 'shift_swap_request_id',
  policyExceptionId: 'policy_exception_id',
};

const mapPendingApprovalRow = (r: any): PendingApproval => ({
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
});

export class ApprovalDecisionService {
  private resolution: ApproverResolutionService;
  private webhooks: WebhookService;
  private authority: DecisionAuthority;
  private notifications: NotificationService;

  constructor(private pool: Pool) {
    this.resolution = new ApproverResolutionService(pool);
    this.webhooks = new WebhookService(pool);
    this.authority = new DecisionAuthority(pool);
    this.notifications = new NotificationService(pool);
  }

  async getPendingApprovalById(id: number, db: Pool | PoolConnection = this.pool): Promise<PendingApproval | null> {
    const [rows] = await db.execute<RowDataPacket[]>(
      'SELECT * FROM pending_approvals WHERE id = ? LIMIT 1',
      [id]
    );
    return rows.length === 0 ? null : mapPendingApprovalRow(rows[0]);
  }

  /**
   * Creates the pending_approvals row for one step of a workflow, for
   * whichever entity type `entityRef` identifies. When the step's scope is
   * `unit_structure`, assigns the decision to the org unit as a whole
   * (defaulting `assigned_to_user_id` to that unit's head so it's
   * immediately actionable without requiring an explicit "keep" action).
   * Otherwise resolves a single person exactly as `resolveStepApprover` does.
   * Returns null when the step resolves to nobody: the caller must refuse or
   * undo, since a request without an open step can never be decided.
   *
   * The step and the notice to its approver are saved together, in the
   * caller's transaction when there is one.
   *
   * `autoApprove` is the one evaluation of `autoApproveForOwner`, for every
   * step of every request type; the caller hands it to `approveOwnStep`.
   */
  async createPendingApprovalForStep(
    workflowId: number,
    step: ApprovalStep,
    entityRef: PendingApprovalEntityRef,
    ctx: ResolveContext,
    conn?: PoolConnection
  ): Promise<(PendingApproval & { autoApprove: boolean }) | null> {
    const assignedToUserId = await this.resolution.resolveStepApprover(step, ctx, conn);
    if (assignedToUserId === null) return null;
    const isRequester = assignedToUserId === ctx.actorUserId;

    const open = async (db: PoolConnection): Promise<PendingApproval | null> => {
      const id = await this.insertPendingApproval(db, entityRef, {
        workflowId,
        stepId: step.id,
        stepOrder: step.stepOrder,
        assignedToUserId,
        assignedToOrgUnitId: step.approverScope === 'unit_structure' ? ctx.orgUnitId! : null,
      });
      if (!isRequester) await this.notifyApprover(db, assignedToUserId, entityRef);
      return this.getPendingApprovalById(id, db);
    };
    const created = await (conn ? open(conn) : withTransaction(this.pool, open));
    return created && { ...created, autoApprove: step.autoApproveForOwner && isRequester };
  }

  /** Tells `userId` that a step now waits for them. */
  private async notifyApprover(conn: PoolConnection, userId: number, entityRef: PendingApprovalEntityRef): Promise<void> {
    const [[kind, id]] = Object.entries(entityRef) as Array<[keyof PendingApprovalEntityRef, number]>;
    await this.notifications.notifyWithin(conn, {
      userId,
      type: 'approval.requested',
      title: 'Approval requested',
      body: `${REQUEST_NAMES[kind]} #${id} is waiting for your decision.`,
      link: '/approvals/pending',
    });
  }

  private async insertPendingApproval(
    conn: PoolConnection,
    entityRef: PendingApprovalEntityRef,
    row: Pick<PendingApproval, 'workflowId' | 'stepId' | 'stepOrder' | 'assignedToUserId' | 'assignedToOrgUnitId'>
  ): Promise<number> {
    const [result] = await conn.execute<ResultSetHeader>(
      `INSERT INTO pending_approvals
         (time_off_request_id, employee_loan_id, shift_swap_request_id, policy_exception_id,
          workflow_id, step_id, step_order, assigned_to_user_id, assigned_to_org_unit_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [
        entityRef.timeOffRequestId ?? null,
        entityRef.employeeLoanId ?? null,
        entityRef.shiftSwapRequestId ?? null,
        entityRef.policyExceptionId ?? null,
        row.workflowId,
        row.stepId,
        row.stepOrder,
        row.assignedToUserId,
        row.assignedToOrgUnitId,
      ]
    );
    return result.insertId;
  }

  /**
   * Approves a just-opened step in the requester's name when `autoApprove` says
   * it is their own. `approve` is the entity service's own approval, so its side
   * effects and any later step run as for a decision by hand. A request that
   * cannot be applied (a duplicate absence, a swap against working-time rules)
   * stays pending.
   */
  async approveOwnStep<T>(autoApprove: boolean | undefined, request: T, approve: (note: string) => Promise<T>): Promise<T> {
    if (!autoApprove) return request;
    try {
      return await approve(AUTO_APPROVAL_NOTE);
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      logger.info(`Auto-approval not applied, request left pending: ${error.message}`);
      return request;
    }
  }

  /** The user who originally filed the entity this pending approval decides. */
  private async getProposerUserId(pa: PendingApproval): Promise<number | null> {
    const [table, column, id]: [string, string, number | null] =
      pa.timeOffRequestId !== null
        ? ['time_off_requests', 'user_id', pa.timeOffRequestId]
        : pa.employeeLoanId !== null
          ? ['employee_loans', 'user_id', pa.employeeLoanId]
          : pa.shiftSwapRequestId !== null
            ? ['shift_swap_requests', 'requester_user_id', pa.shiftSwapRequestId]
            : ['policy_exception_requests', 'requested_by_user_id', pa.policyExceptionId];
    if (id === null) return null;
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${column} AS proposer_user_id FROM ${table} WHERE id = ? LIMIT 1`,
      [id]
    );
    return rows.length > 0 ? ((rows[0] as any).proposer_user_id as number) : null;
  }

  /**
   * Who may see a decision's chain of command: broader than who may decide
   * it — the proposer, whoever may or did decide it, and every member of the
   * assigned structure regardless of whether it has been opened to the whole
   * team yet, since "who is this decision with" is exactly what an affected
   * team member needs to see.
   */
  private async isAuthorizedToViewChain(pa: PendingApproval, userId: number): Promise<boolean> {
    if (pa.assignedToUserId === userId || pa.decidedByUserId === userId) return true;
    if (pa.assignedToOrgUnitId !== null) {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT 1 FROM user_org_units WHERE user_id = ? AND org_unit_id = ? LIMIT 1`,
        [userId, pa.assignedToOrgUnitId]
      );
      if (rows.length > 0) return true;
    }
    return (await this.getProposerUserId(pa)) === userId || this.authority.mayDecide(pa, userId);
  }

  private entityRefFromPendingApproval(pa: PendingApproval): PendingApprovalEntityRef {
    if (pa.timeOffRequestId !== null) return { timeOffRequestId: pa.timeOffRequestId };
    if (pa.employeeLoanId !== null) return { employeeLoanId: pa.employeeLoanId };
    if (pa.shiftSwapRequestId !== null) return { shiftSwapRequestId: pa.shiftSwapRequestId };
    if (pa.policyExceptionId !== null) return { policyExceptionId: pa.policyExceptionId };
    throw new ConflictError('Pending approval has no linked entity');
  }

  /**
   * Decides a pending_approvals row: authorizes the caller (DecisionAuthority)
   * and, on approval, opens the workflow's next step if one exists. Callers
   * apply their own entity-specific side effects only when `isFinalStep` is
   * true.
   *
   * Runs in the caller's transaction, so a side effect or a next step that
   * cannot be applied takes the decision back with it. The row is locked: of
   * two people deciding at once, the second waits and is refused. Callers lock
   * their entity row only after this call, always in that order. Every read here
   * uses `conn`: one that took a second connection from the pool would let as
   * many decisions as the pool has connections wait for each other forever.
   *
   * `resolveNextStepCtx` supplies the ResolveContext for the next step, if
   * any — entity-specific (e.g. re-deriving the proposer's org unit).
   *
   * `organizationName` is OPTIONAL and deliberately not resolved here via a
   * lookup by `userId` — this method is the one seam all four entity
   * services share, and an unconditional extra query here would land in
   * EVERY test across all four that exercises a decision, whether or not it
   * has anything to do with webhooks (#315). Callers that have the acting
   * user's organization already in hand (every route does, via
   * `req.user.organizationName`) pass it through; omitting it just means no
   * webhook.decided event fires for that decision, not an error.
   */
  async decidePendingApproval(
    conn: PoolConnection,
    pendingApprovalId: number,
    userId: number,
    decision: 'approved' | 'rejected',
    note: string | null,
    resolveNextStepCtx: (conn: PoolConnection) => Promise<ResolveContext>,
    organizationName?: string | null
  ): Promise<DecidePendingApprovalResult> {
    const [locked] = await conn.execute<RowDataPacket[]>(
      'SELECT * FROM pending_approvals WHERE id = ? FOR UPDATE',
      [pendingApprovalId]
    );
    if (locked.length === 0) throw new NotFoundError('Pending approval not found');
    const pa = mapPendingApprovalRow(locked[0]);

    if (pa.status !== 'pending') throw new ConflictError(`Pending approval is already ${pa.status}`);
    if (!(await this.authority.mayDecide(pa, userId, conn))) {
      throw new ForbiddenError('Not authorized to act on this pending approval');
    }

    const targetStatus = nextState(pa.status, actionForDecision(decision));
    await conn.execute(
      `UPDATE pending_approvals
          SET status = ?, decided_at = CURRENT_TIMESTAMP, decision_note = ?,
              decided_by_user_id = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'`,
      [targetStatus, note, userId, pendingApprovalId]
    );

    // One event per decision, regardless of entity type (time off, employee
    // loan, shift swap, policy exception all route through this one method) or
    // whether it's the final step of a multi-step workflow — a webhook
    // subscriber cares that a decision was made, not how many more steps
    // remain. Queued on the same connection, so a decision taken back is not
    // announced. `organizationName` is caller-supplied (see this method's
    // header) — omitted, dispatch is skipped rather than looked up here.
    if (organizationName) {
      await this.webhooks.dispatch(
        organizationName,
        'approval.decided',
        { pendingApprovalId, decision, decidedBy: userId },
        conn
      );
    }

    if (decision === 'rejected') {
      const updated = await this.getPendingApprovalById(pendingApprovalId, conn);
      return { pendingApproval: updated!, decision: 'rejected', isFinalStep: true };
    }

    const [nextRows] = await conn.execute<RowDataPacket[]>(
      `SELECT id, workflow_id, step_order, approver_scope, approver_role_id,
              approver_user_id, approver_permission_code, auto_approve_for_owner, escalate_after_hours
         FROM approval_steps WHERE workflow_id = ? AND step_order > ? ORDER BY step_order ASC LIMIT 1`,
      [pa.workflowId, pa.stepOrder]
    );
    if (nextRows.length === 0) {
      const updated = await this.getPendingApprovalById(pendingApprovalId, conn);
      return { pendingApproval: updated!, decision: 'approved', isFinalStep: true };
    }

    const r = nextRows[0] as any;
    const nextStep: ApprovalStep = {
      id: r.id,
      workflowId: r.workflow_id,
      stepOrder: r.step_order,
      approverScope: r.approver_scope as ApproverScope,
      approverRoleId: r.approver_role_id ?? null,
      approverUserId: r.approver_user_id ?? null,
      approverPermissionCode: r.approver_permission_code ?? null,
      autoApproveForOwner: Boolean(r.auto_approve_for_owner),
      escalateAfterHours: r.escalate_after_hours ?? null,
    };
    const nextCtx = await resolveNextStepCtx(conn);
    const next = await this.createPendingApprovalForStep(
      pa.workflowId,
      nextStep,
      this.entityRefFromPendingApproval(pa),
      nextCtx,
      conn
    );
    if (!next) {
      throw new ConflictError(
        'No approver could be resolved for the next step of this request. Ask an administrator to fix the approval workflow or the assignment.'
      );
    }
    const updated = await this.getPendingApprovalById(pendingApprovalId, conn);
    return { pendingApproval: updated!, decision: 'approved', isFinalStep: false, autoApproveNext: next.autoApprove };
  }

  /**
   * Cancels a request together with its open step. `cancelSql` is the guarded
   * update of the request itself; when it matches no row nothing changes and
   * the answer is false. The steps are locked first, in the order a decision
   * locks, so that the two wait for each other instead of deadlocking.
   */
  async cancelRequest(entityRef: PendingApprovalEntityRef, cancelSql: string, params: number[]): Promise<boolean> {
    const [[key, entityId]] = Object.entries(entityRef) as Array<[keyof PendingApprovalEntityRef, number]>;
    const ofRequest = `${REQUEST_COLUMNS[key]} = ?`;
    return withTransaction(this.pool, async (conn) => {
      await conn.execute(`SELECT id FROM pending_approvals WHERE ${ofRequest} FOR UPDATE`, [entityId]);
      const [cancelled] = await conn.execute<ResultSetHeader>(cancelSql, params);
      if (cancelled.affectedRows === 0) return false;
      await conn.execute(`UPDATE pending_approvals SET status = ? WHERE ${ofRequest} AND status = 'pending'`, [
        nextState('pending', 'skip'),
        entityId,
      ]);
      return true;
    });
  }

  /** Verifies `headUserId` really is the head of the structure this decision is assigned to. */
  private async requireStructureHead(pa: PendingApproval, headUserId: number): Promise<void> {
    if (pa.assignedToOrgUnitId === null) throw new ValidationError('This decision is not assigned to a structure');
    if (pa.status !== 'pending') throw new ConflictError(`Cannot reassign a decision in '${pa.status}' status`);
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT manager_user_id FROM org_units WHERE id = ? LIMIT 1`,
      [pa.assignedToOrgUnitId]
    );
    const headId = rows.length > 0 ? ((rows[0] as any).manager_user_id as number | null) : null;
    if (headId === null || headId !== headUserId) throw new ForbiddenError('Forbidden');
  }

  /** The structure head explicitly decides to keep the decision themselves. Idempotent. */
  async keepForSelf(pendingApprovalId: number, headUserId: number): Promise<PendingApproval> {
    const pa = await this.getPendingApprovalById(pendingApprovalId);
    if (!pa) throw new NotFoundError('Pending approval not found');
    await this.requireStructureHead(pa, headUserId);

    const [existing] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id FROM decision_reassignments WHERE pending_approval_id = ? LIMIT 1`,
      [pendingApprovalId]
    );
    if (existing.length === 0) {
      const [result] = await this.pool.execute<ResultSetHeader>(
        `UPDATE pending_approvals SET assigned_to_user_id = ?, open_to_structure = FALSE WHERE id = ? AND status = 'pending'`,
        [headUserId, pendingApprovalId]
      );
      if (result.affectedRows === 0) throw new ConflictError('Cannot reassign a decision that was decided concurrently');
      await this.pool.execute(
        `INSERT INTO decision_reassignments (pending_approval_id, action, actor_user_id) VALUES (?, 'kept', ?)`,
        [pendingApprovalId, headUserId]
      );
    }
    return (await this.getPendingApprovalById(pendingApprovalId))!;
  }

  /** The structure head delegates the decision to one specific member of their team. */
  async delegateToPerson(pendingApprovalId: number, headUserId: number, targetUserId: number): Promise<PendingApproval> {
    const pa = await this.getPendingApprovalById(pendingApprovalId);
    if (!pa) throw new NotFoundError('Pending approval not found');
    await this.requireStructureHead(pa, headUserId);

    const [memberRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT 1 FROM user_org_units WHERE user_id = ? AND org_unit_id = ? LIMIT 1`,
      [targetUserId, pa.assignedToOrgUnitId]
    );
    if (memberRows.length === 0) throw new ValidationError('targetUserId must be a member of the structure');

    await withTransaction(this.pool, async (conn) => {
      const [result] = await conn.execute<ResultSetHeader>(
        `UPDATE pending_approvals SET assigned_to_user_id = ?, open_to_structure = FALSE WHERE id = ? AND status = 'pending'`,
        [targetUserId, pendingApprovalId]
      );
      if (result.affectedRows === 0) throw new ConflictError('Cannot reassign a decision that was decided concurrently');
      await conn.execute(
        `INSERT INTO decision_reassignments (pending_approval_id, action, actor_user_id, target_user_id)
         VALUES (?, 'delegated_to_person', ?, ?)`,
        [pendingApprovalId, headUserId, targetUserId]
      );
      if (targetUserId !== headUserId) await this.notifyApprover(conn, targetUserId, this.entityRefFromPendingApproval(pa));
    });
    return (await this.getPendingApprovalById(pendingApprovalId))!;
  }

  /** The structure head opens the decision to anyone in their team. */
  async openToStructure(pendingApprovalId: number, headUserId: number): Promise<PendingApproval> {
    const pa = await this.getPendingApprovalById(pendingApprovalId);
    if (!pa) throw new NotFoundError('Pending approval not found');
    await this.requireStructureHead(pa, headUserId);

    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE pending_approvals SET assigned_to_user_id = NULL, open_to_structure = TRUE WHERE id = ? AND status = 'pending'`,
      [pendingApprovalId]
    );
    if (result.affectedRows === 0) throw new ConflictError('Cannot reassign a decision that was decided concurrently');
    await this.pool.execute(
      `INSERT INTO decision_reassignments (pending_approval_id, action, actor_user_id) VALUES (?, 'opened_to_structure', ?)`,
      [pendingApprovalId, headUserId]
    );
    return (await this.getPendingApprovalById(pendingApprovalId))!;
  }

  /** The full chain of command for a decision: structure → head's choice(s) → who decided. */
  async getDecisionChain(pendingApprovalId: number, userId: number): Promise<DecisionChain> {
    const pa = await this.getPendingApprovalById(pendingApprovalId);
    if (!pa) throw new NotFoundError('Pending approval not found');
    if (!(await this.isAuthorizedToViewChain(pa, userId))) {
      throw new ForbiddenError('Forbidden: not authorized to view this decision chain');
    }

    let assignedToOrgUnit: DecisionChain['assignedToOrgUnit'] = null;
    if (pa.assignedToOrgUnitId !== null) {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT ou.id, ou.name, ou.manager_user_id,
                CONCAT(u.first_name, ' ', u.last_name) AS head_name
           FROM org_units ou
           LEFT JOIN users u ON u.id = ou.manager_user_id
          WHERE ou.id = ? LIMIT 1`,
        [pa.assignedToOrgUnitId]
      );
      if (rows.length > 0) {
        const r = rows[0] as any;
        assignedToOrgUnit = {
          id: r.id,
          name: r.name,
          headUserId: r.manager_user_id ?? null,
          headName: r.head_name ?? null,
        };
      }
    }

    const [reassignRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT dr.id, dr.pending_approval_id, dr.action, dr.actor_user_id, dr.target_user_id, dr.created_at,
              CONCAT(au.first_name, ' ', au.last_name) AS actor_name,
              CONCAT(tu.first_name, ' ', tu.last_name) AS target_name
         FROM decision_reassignments dr
         JOIN users au ON au.id = dr.actor_user_id
         LEFT JOIN users tu ON tu.id = dr.target_user_id
        WHERE dr.pending_approval_id = ?
        ORDER BY dr.created_at ASC`,
      [pendingApprovalId]
    );
    const reassignments = (reassignRows as any[]).map((r) => ({
      id: r.id,
      pendingApprovalId: r.pending_approval_id,
      action: r.action,
      actorUserId: r.actor_user_id,
      targetUserId: r.target_user_id ?? null,
      createdAt: r.created_at,
      actorName: r.actor_name,
      targetName: r.target_name ?? null,
    }));

    let decidedByName: string | null = null;
    if (pa.decidedByUserId !== null) {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT CONCAT(first_name, ' ', last_name) AS name FROM users WHERE id = ? LIMIT 1`,
        [pa.decidedByUserId]
      );
      decidedByName = rows.length > 0 ? ((rows[0] as any).name as string) : null;
    }

    return {
      pendingApprovalId,
      status: pa.status,
      assignedToOrgUnit,
      reassignments,
      currentAssigneeUserId: pa.assignedToUserId,
      openToStructure: pa.openToStructure,
      decidedByUserId: pa.decidedByUserId,
      decidedByName,
    };
  }

  /**
   * Hands every overdue pending_approvals row to the next manager above its
   * assignee: the row becomes 'escalated' and a new one opens for that manager.
   * A row with no such manager stays pending, since escalating it would leave
   * nobody to decide.
   *
   * Each row is its own transaction, and the successor is opened only when the
   * guarded UPDATE took effect, so a parallel run or a decision in between
   * cannot produce a second one.
   */
  async processEscalations(): Promise<{
    escalated: number;
    items: Array<{ pendingApprovalId: number; entityRef: PendingApprovalEntityRef; escalatedToUserId: number }>;
  }> {
    const [overdue] = await this.pool.execute<RowDataPacket[]>(
      `SELECT pa.*
         FROM pending_approvals pa
         JOIN approval_steps ast ON ast.id = pa.step_id
        WHERE pa.status = 'pending'
          AND ast.escalate_after_hours IS NOT NULL
          AND DATE_ADD(pa.created_at, INTERVAL ast.escalate_after_hours HOUR) < NOW()`
    );

    const items = [];
    for (const row of overdue) {
      const pa = mapPendingApprovalRow(row);
      const entityRef = this.entityRefFromPendingApproval(pa);
      const escalatedToUserId = await withTransaction(this.pool, async (conn) => {
        const nextManager = await this.findNextManager(conn, pa);
        if (nextManager === null) return null;
        const [result] = await conn.execute<ResultSetHeader>(
          `UPDATE pending_approvals
              SET status = ?, escalated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'pending'`,
          [nextState('pending', 'escalate'), pa.id]
        );
        if (result.affectedRows === 0) return null;
        await this.insertPendingApproval(conn, entityRef, {
          ...pa,
          assignedToUserId: nextManager,
          assignedToOrgUnitId: null,
        });
        await this.notifyApprover(conn, nextManager, entityRef);
        return nextManager;
      });
      if (escalatedToUserId !== null) items.push({ pendingApprovalId: pa.id, entityRef, escalatedToUserId });
    }

    if (items.length > 0) logger.info(`Escalation run: ${items.length} pending approval(s) escalated`);
    return { escalated: items.length, items };
  }

  /** The closest active manager above the step's assignee who is not a party to the request. */
  private async findNextManager(conn: PoolConnection, pa: PendingApproval): Promise<number | null> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      `WITH RECURSIVE chain AS (
         SELECT ou.id, ou.manager_user_id, ou.parent_id, 0 AS depth
           FROM user_org_units uou
           JOIN org_units ou ON ou.id = uou.org_unit_id
          WHERE uou.user_id = ?
         UNION ALL
         SELECT ou.id, ou.manager_user_id, ou.parent_id, c.depth + 1
           FROM org_units ou
           JOIN chain c ON ou.id = c.parent_id
          WHERE c.depth < ${MAX_ORG_DEPTH}
       )
       SELECT chain.manager_user_id
         FROM chain
         JOIN users u ON u.id = chain.manager_user_id AND u.is_active = 1
         JOIN pending_approvals pa ON pa.id = ?
        WHERE chain.manager_user_id != pa.assigned_to_user_id
          AND ${notAParty('chain.manager_user_id')}
        ORDER BY chain.depth, chain.id
        LIMIT 1`,
      [pa.assignedToUserId, pa.id]
    );
    return rows.length === 0 ? null : (rows[0].manager_user_id as number);
  }
}
