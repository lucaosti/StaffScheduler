/**
 * Shift swap requests (F01).
 *
 * Two-leg swap: employee A asks to exchange their assignment with employee B's.
 *
 * Two gates (#522), not one: the target (B) must accept before a manager
 * decides. A swap changes B's commitment with the same force as a re-solve,
 * and until #522 B had less say than a re-solve gives them — a re-solve at
 * least notifies. `pending_target` is the state before B has responded;
 * `pending` now means "B accepted, awaiting manager." The manager step is
 * unchanged: routed through the `approval_workflows`/`pending_approvals`
 * engine (`ShiftSwap.Request`, demo-seeded as `unit_structure` — assigned to
 * the requester's unit as a whole; the unit head can keep it, delegate it to
 * a team member, or open it to the team, see ApprovalDecisionService), and its
 * `pending_approvals` row is created only once B accepts — there is nothing
 * for a manager to decide before that. Once the manager approves, this
 * atomically rewrites the `user_id` on both `shift_assignments` rows so
 * neither employee ends up unassigned mid-swap.
 *
 * The "open shift board" — posting an assignment publicly rather than to a
 * named target — is a discovery layer built on top of this class, not a
 * second approval path; see `ShiftSwapOfferService`, which claims an open
 * offer by creating a real row here through `getById`.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { withTransaction } from '../utils/transaction';
import { assertNotCut, UNPAGINATED_LIMIT } from '../utils/sql';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors';
import { logger } from '../config/logger';
import {
  evaluateAssignmentCompliance,
  recordComplianceViolations,
  type ComplianceViolation,
} from './ComplianceEngine';
import { ApprovalWorkflowService } from './ApprovalWorkflowService';
import { ApproverResolutionService } from './ApproverResolutionService';
import { ApprovalDecisionService } from './ApprovalDecisionService';
import { NotificationService } from './NotificationService';
import { AuditLogService } from './AuditLogService';
import { AssignmentValidator } from './AssignmentValidator';
import { DateUtils } from '../utils';
import { unitCondition, visibleSchedule } from './access/AccessPolicy';
import { DecisionAuthority } from './access/DecisionAuthority';
import { SWAP_COLUMNS, SWAP_FROM, SwapParties, describeSwap, mapSwapParties, withNote } from './requestDescriptions';

export type SwapStatus = 'pending_target' | 'pending' | 'approved' | 'declined' | 'cancelled';
type DeclinedBy = 'target' | 'manager';

export interface ShiftSwapRequest extends SwapParties {
  id: number;
  requesterUserId: number;
  requesterAssignmentId: number;
  targetUserId: number;
  targetAssignmentId: number;
  status: SwapStatus;
  /** Only on lists: the step the caller may decide, null when it is not theirs. */
  pendingApprovalId?: number | null;
  declinedBy: DeclinedBy | null;
  notes: string | null;
  reviewerId: number | null;
  reviewedAt: string | null;
  reviewNotes: string | null;
  createdAt: string;
  updatedAt: string;
}

interface CreateSwapInput {
  requesterUserId: number;
  requesterAssignmentId: number;
  targetAssignmentId: number;
  notes?: string;
}

/** The party the swap would put past a working-time rule, and the rules broken. */
interface SwapRefusal {
  party: 'Requester' | 'Target';
  userId: number;
  violations: ComplianceViolation[];
}

const mapShiftSwapRequestRow = (row: RowDataPacket): ShiftSwapRequest => ({
  ...mapSwapParties(row),
  id: row.id as number,
  requesterUserId: row.requester_user_id as number,
  requesterAssignmentId: row.requester_assignment_id as number,
  targetUserId: row.target_user_id as number,
  targetAssignmentId: row.target_assignment_id as number,
  status: row.status as SwapStatus,
  pendingApprovalId: row.pending_approval_id as number | null | undefined,
  declinedBy: (row.declined_by as DeclinedBy | null) ?? null,
  notes: (row.notes as string) ?? null,
  reviewerId: (row.reviewer_id as number | null) ?? null,
  reviewedAt: (row.reviewed_at as string | null) ?? null,
  reviewNotes: (row.review_notes as string | null) ?? null,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

/** Refuses work that is over or called off: a swap would rewrite who did it. */
const assertSwappable = (assignment: RowDataPacket): void => {
  if (['completed', 'cancelled'].includes(assignment.status as string)) {
    throw new ConflictError(`Cannot swap an assignment that is ${assignment.status}`);
  }
};

export class ShiftSwapService {
  private notifications: NotificationService;
  private audit: AuditLogService;
  private workflows: ApprovalWorkflowService;
  private resolution: ApproverResolutionService;
  private decisions: ApprovalDecisionService;
  private validator: AssignmentValidator;
  private authority: DecisionAuthority;

  constructor(private pool: Pool, notifications?: NotificationService) {
    this.notifications = notifications ?? new NotificationService(pool);
    this.audit = new AuditLogService(pool);
    this.workflows = new ApprovalWorkflowService(pool);
    this.resolution = new ApproverResolutionService(pool);
    this.decisions = new ApprovalDecisionService(pool);
    this.validator = new AssignmentValidator(pool);
    this.authority = new DecisionAuthority(pool);
  }

  /**
   * Creates a swap request in `pending_target`, awaiting the target's
   * response (#522) — not yet routed to a manager. Validates that the
   * requester owns `requesterAssignmentId`, that `targetAssignmentId`
   * belongs to a different user, and resolves the target user from the row.
   */
  async create(input: CreateSwapInput): Promise<ShiftSwapRequest> {
    const publishedAssignment = `SELECT sa.id, sa.user_id, sa.status
         FROM shift_assignments sa
         JOIN shifts s ON s.id = sa.shift_id
        WHERE sa.id = ? AND ${visibleSchedule([])} LIMIT 1`;
    const [reqRows] = await this.pool.execute<RowDataPacket[]>(publishedAssignment, [input.requesterAssignmentId]);
    if (reqRows.length === 0) throw new NotFoundError('Requester assignment not found');
    if (reqRows[0].user_id !== input.requesterUserId) {
      throw new ConflictError('Requester does not own the requester assignment');
    }

    const [tgtRows] = await this.pool.execute<RowDataPacket[]>(publishedAssignment, [input.targetAssignmentId]);
    if (tgtRows.length === 0) throw new NotFoundError('Target assignment not found');
    const targetUserId = tgtRows[0].user_id as number;
    if (targetUserId === input.requesterUserId) {
      throw new ConflictError('Target assignment must belong to a different user');
    }
    [reqRows[0], tgtRows[0]].forEach(assertSwappable);

    // Resolve the approval gate BEFORE inserting the request: a swap whose
    // configured workflow cannot attach an approver (e.g. the requester has
    // no primary org unit for a unit-scoped step) would otherwise ask the
    // target to accept a request nobody could ever approve afterward. Fail
    // loudly instead — the actual pending_approvals row isn't created until
    // the target accepts (respondAsTarget), since there is nothing for a
    // manager to decide before that; this is a dry-run check only.
    const workflow = await this.workflows.getWorkflowByChangeType('ShiftSwap.Request');
    if (workflow && workflow.steps.length > 0) {
      const orgUnitId = await this.resolution.resolvePrimaryOrgUnitForUser(input.requesterUserId);
      const workflowCtx = { actorUserId: input.requesterUserId, orgUnitId: orgUnitId ?? undefined };
      if (!(await this.resolution.canCreatePendingApprovalForStep(workflow.steps[0], workflowCtx))) {
        throw new ConflictError(
          'No approver could be resolved for this shift swap request — the requester has no primary organizational unit whose manager can decide it. Ask an administrator to fix the assignment.'
        );
      }
    }

    const [insert] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO shift_swap_requests
        (requester_user_id, requester_assignment_id, target_user_id, target_assignment_id, notes, status)
       VALUES (?, ?, ?, ?, ?, 'pending_target')`,
      [
        input.requesterUserId,
        input.requesterAssignmentId,
        targetUserId,
        input.targetAssignmentId,
        input.notes ?? null,
      ]
    );
    const created = await this.getById(insert.insertId);
    if (!created) throw new Error('Failed to retrieve created swap request');

    logger.info(`Shift swap created: id=${created.id} requester=${input.requesterUserId} target=${created.targetUserId}`);
    await this.audit.write({
      actorId: input.requesterUserId,
      action: 'shift_swap.create',
      entityType: 'shift_swap_request',
      entityId: created.id,
      description: `Shift swap requested: assignment ${input.requesterAssignmentId} ↔ ${input.targetAssignmentId}`,
      after: { id: created.id, status: 'pending_target', targetUserId: created.targetUserId },
    });

    // The whole point of #522: the target has to hear about this from the
    // system, not discover it by finding themselves working a different day.
    this.notifications.notifyAsync({
      userId: created.targetUserId,
      type: 'shiftswap.requested',
      title: 'Shift swap requested',
      body: `${describeSwap(created)}. Review it to accept or decline.`,
    });

    return created;
  }

  /**
   * The target's response to a pending swap (#522) — the gate that used not
   * to exist. Accepting routes the request to the manager step (creating the
   * `pending_approvals` row the workflow needs, exactly as `create()` used
   * to do unconditionally); declining ends the request immediately, with no
   * manager involved, since there is nothing left to approve.
   */
  async respondAsTarget(
    id: number,
    targetUserId: number,
    accepted: boolean,
    notes: string | null = null
  ): Promise<ShiftSwapRequest> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Shift swap request not found');
    if (existing.targetUserId !== targetUserId) throw new ForbiddenError('Forbidden');
    if (existing.status !== 'pending_target') {
      throw new ConflictError(`Cannot respond to swap in status '${existing.status}'`);
    }

    if (!accepted) {
      const [result] = await this.pool.execute<ResultSetHeader>(
        `UPDATE shift_swap_requests
            SET status = 'declined', declined_by = 'target', review_notes = ?
          WHERE id = ? AND status = 'pending_target'`,
        [notes, id]
      );
      if (result.affectedRows === 0) {
        const current = await this.getById(id);
        throw new ConflictError(`Cannot respond to swap in status '${current?.status ?? 'unknown'}'`);
      }
      const declined = await this.getById(id);
      if (!declined) throw new Error('Failed to retrieve declined swap');
      await this.audit.write({
        actorId: targetUserId,
        action: 'shift_swap.decline_by_target',
        entityType: 'shift_swap_request',
        entityId: id,
        description: 'Shift swap declined by target',
        justification: notes ?? null,
        after: { status: 'declined', declinedBy: 'target' },
      });
      this.notifications.notifyAsync({
        userId: declined.requesterUserId,
        type: 'shiftswap.declined',
        title: 'Shift swap declined',
        body: withNote(`${declined.targetName} declined: ${describeSwap(declined)}.`, notes),
      });
      return declined;
    }

    // Accepted: resolve the manager step now, not at creation — the
    // requester's org-unit membership (or the workflow itself) may have
    // changed in the time between request and response, so this is
    // re-checked rather than trusted from create()'s earlier dry run.
    const workflow = await this.workflows.getWorkflowByChangeType('ShiftSwap.Request');
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE shift_swap_requests SET status = 'pending' WHERE id = ? AND status = 'pending_target'`,
      [id]
    );
    if (result.affectedRows === 0) {
      const current = await this.getById(id);
      throw new ConflictError(`Cannot respond to swap in status '${current?.status ?? 'unknown'}'`);
    }

    let autoApprove: boolean | undefined;
    if (workflow && workflow.steps.length > 0) {
      const orgUnitId = await this.resolution.resolvePrimaryOrgUnitForUser(existing.requesterUserId);
      const workflowCtx = { actorUserId: existing.requesterUserId, orgUnitId: orgUnitId ?? undefined };
      const pa = await this.decisions.createPendingApprovalForStep(
        workflow.id,
        workflow.steps[0],
        { shiftSwapRequestId: id },
        workflowCtx
      );
      if (!pa) {
        // Resolution changed underneath us since create()'s dry run (e.g. a
        // concurrent org-unit membership removal). Revert to 'pending_target'
        // rather than leaving the swap silently stuck in 'pending' with no
        // pending_approvals row and nobody able to act on it — the target
        // can retry their acceptance once the underlying membership issue is
        // fixed, the same way create()'s own dry-run failure is retryable.
        await this.pool.execute(
          `UPDATE shift_swap_requests SET status = 'pending_target' WHERE id = ?`,
          [id]
        );
        throw new ConflictError(
          'No approver could be resolved for this shift swap request — approver resolution changed since it was created. Ask an administrator to fix the assignment, then try accepting again.'
        );
      }
      autoApprove = pa.autoApprove;
    }

    const accepted_ = await this.getById(id);
    if (!accepted_) throw new Error('Failed to retrieve accepted swap');
    await this.audit.write({
      actorId: targetUserId,
      action: 'shift_swap.accept_by_target',
      entityType: 'shift_swap_request',
      entityId: id,
      description: 'Shift swap accepted by target, routed to manager',
      justification: notes ?? null,
      after: { status: 'pending' },
    });
    this.notifications.notifyAsync({
      userId: accepted_.requesterUserId,
      type: 'shiftswap.accepted_by_target',
      title: 'Shift swap accepted',
      body: `${accepted_.targetName} accepted, and a manager decides next: ${describeSwap(accepted_)}.`,
    });
    return this.decisions.approveOwnStep(autoApprove, accepted_, (note) =>
      this.approve(id, existing.requesterUserId, note)
    );
  }

  private async findPendingApprovalId(shiftSwapRequestId: number): Promise<number | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id FROM pending_approvals WHERE shift_swap_request_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`,
      [shiftSwapRequestId]
    );
    return rows.length === 0 ? null : ((rows[0] as any).id as number);
  }

  async getById(id: number): Promise<ShiftSwapRequest | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${SWAP_COLUMNS} ${SWAP_FROM} WHERE r.id = ? LIMIT 1`,
      [id]
    );
    return rows.length === 0 ? null : mapShiftSwapRequestRow(rows[0]);
  }

  async list(
    filters: {
      userId?: number;
      status?: SwapStatus;
      /** Requests with one of their two shifts from `startDate` to `endDate`. */
      startDate?: string;
      endDate?: string;
      /** `userId` is the caller. Their own swaps, plus those whose two shifts both lie in `orgUnitIds` (absent = unrestricted). */
      visibleTo?: { userId: number; orgUnitIds?: number[] };
    } = {}
  ): Promise<ShiftSwapRequest[]> {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filters.userId !== undefined) {
      conditions.push('(r.requester_user_id = ? OR r.target_user_id = ?)');
      params.push(filters.userId, filters.userId);
    }
    if (filters.status) {
      conditions.push('r.status = ?');
      params.push(filters.status);
    }
    if (filters.startDate || filters.endDate) {
      conditions.push(`EXISTS (
        SELECT 1 FROM shift_assignments sa
          JOIN shifts s ON s.id = sa.shift_id
         WHERE sa.id IN (r.requester_assignment_id, r.target_assignment_id)
           AND s.date BETWEEN ? AND ?)`);
      params.push(filters.startDate ?? '1000-01-01', filters.endDate ?? '9999-12-31');
    }
    const units = unitCondition('d.org_unit_id', filters.visibleTo?.orgUnitIds);
    if (filters.visibleTo && units) {
      // IS NOT TRUE also excludes a shift whose department belongs to no unit.
      conditions.push(`(? IN (r.requester_user_id, r.target_user_id) OR NOT EXISTS (
        SELECT 1 FROM shift_assignments sa
          JOIN shifts s ON s.id = sa.shift_id
          LEFT JOIN departments d ON d.id = s.department_id
         WHERE sa.id IN (r.requester_assignment_id, r.target_assignment_id)
           AND (${units.sql}) IS NOT TRUE))`);
      params.push(filters.visibleTo.userId, ...units.params);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const step = filters.visibleTo && (await this.authority.openStep('shift_swap_request_id', filters.visibleTo.userId));
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${SWAP_COLUMNS}, ${step?.sql ?? 'NULL'} AS pending_approval_id
         ${SWAP_FROM}${where} ORDER BY r.created_at DESC, r.id DESC ${UNPAGINATED_LIMIT}`,
      [...(step?.params ?? []), ...params]
    );
    assertNotCut(rows, 'swap requests');
    return rows.map(mapShiftSwapRequestRow);
  }

  /**
   * Verifies both parties would still be compliant after the swap, inside the
   * transaction that applies it. Returns the first party that would not be.
   */
  private async checkSwapCompliance(swap: ShiftSwapRequest, conn: PoolConnection): Promise<SwapRefusal | null> {
    const [pairRows] = await conn.execute<RowDataPacket[]>(
      `SELECT sa.id AS assignment_id, sa.user_id, sa.status, sa.shift_id, s.date, s.start_time, s.end_time
         FROM shift_assignments sa
         JOIN shifts s ON sa.shift_id = s.id
        WHERE sa.id IN (?, ?)`,
      [swap.requesterAssignmentId, swap.targetAssignmentId]
    );
    if (pairRows.length !== 2) throw new ConflictError('One or both assignments are gone');

    const reqRow = pairRows.find((r) => r.assignment_id === swap.requesterAssignmentId);
    const tgtRow = pairRows.find((r) => r.assignment_id === swap.targetAssignmentId);
    if (!reqRow || !tgtRow) throw new ConflictError('Assignment row mismatch');
    pairRows.forEach(assertSwappable);

    // Re-verify current ownership. A different swap approved between this
    // request's creation and its decision can reassign one of these two
    // rows to someone else entirely; blindly trusting the ids would silently
    // overwrite that third party's shift without ever checking their
    // compliance. Ownership must still match what the request was created
    // against.
    if (reqRow.user_id !== swap.requesterUserId) {
      throw new ConflictError(
        `Requester's assignment (#${reqRow.assignment_id}) has been reassigned to another user since this request was created`
      );
    }
    if (tgtRow.user_id !== swap.targetUserId) {
      throw new ConflictError(
        `Target's assignment (#${tgtRow.assignment_id}) has been reassigned to another user since this request was created`
      );
    }

    // shift_assignments has a UNIQUE (shift_id, user_id) constraint. If
    // either party already holds a *different* assignment on the shift
    // they'd be swapped onto, completing the swap would collide with it.
    const [dupRows] = await conn.execute<RowDataPacket[]>(
      `SELECT id, user_id, shift_id FROM shift_assignments
        WHERE (shift_id = ? AND user_id = ? AND id != ?)
           OR (shift_id = ? AND user_id = ? AND id != ?)`,
      [tgtRow.shift_id, swap.requesterUserId, reqRow.assignment_id, reqRow.shift_id, swap.targetUserId, tgtRow.assignment_id]
    );
    if (dupRows.length > 0) {
      const dup = dupRows[0];
      const who = dup.user_id === swap.requesterUserId ? 'Requester' : 'Target';
      throw new ConflictError(`${who} is already assigned to the other party's shift (assignment #${dup.id})`);
    }

    for (const [who, userId, shiftId] of [
      ['Requester', swap.requesterUserId, tgtRow.shift_id],
      ['Target', swap.targetUserId, reqRow.shift_id],
    ] as const) {
      if (!(await this.validator.canTake(userId, shiftId, conn))) {
        throw new ConflictError(`${who} cannot take the other shift: absent on its day, or without a skill it requires`);
      }
    }

    // Compliance: requester would be working the target shift, target the requester's.
    const swappedRequester = await evaluateAssignmentCompliance(
      conn,
      swap.requesterUserId,
      {
        date: typeof tgtRow.date === 'string' ? tgtRow.date : DateUtils.fromMySQLDate(tgtRow.date as Date),
        startTime: tgtRow.start_time as string,
        endTime: tgtRow.end_time as string,
      },
      { excludeAssignmentId: swap.requesterAssignmentId }
    );
    if (!swappedRequester.ok) {
      return { party: 'Requester', userId: swap.requesterUserId, violations: swappedRequester.violations };
    }
    const swappedTarget = await evaluateAssignmentCompliance(
      conn,
      swap.targetUserId,
      {
        date: typeof reqRow.date === 'string' ? reqRow.date : DateUtils.fromMySQLDate(reqRow.date as Date),
        startTime: reqRow.start_time as string,
        endTime: reqRow.end_time as string,
      },
      { excludeAssignmentId: swap.targetAssignmentId }
    );
    if (!swappedTarget.ok) {
      return { party: 'Target', userId: swap.targetUserId, violations: swappedTarget.violations };
    }
    return null;
  }

  /**
   * Approves a swap. Atomically rewrites the `user_id` on both assignments,
   * runs compliance checks against the swapped state, and rolls back if
   * either user would violate working-time rules under the new shift.
   */
  async approve(
    id: number,
    reviewerId: number,
    notes: string | null = null
  ): Promise<ShiftSwapRequest> {
    const existingForAuth = await this.getById(id);
    if (!existingForAuth) throw new NotFoundError('Shift swap request not found');
    if (existingForAuth.status !== 'pending') {
      throw new ConflictError(`Cannot approve swap in status '${existingForAuth.status}'`);
    }
    const pendingApprovalId = await this.findPendingApprovalId(id);
    if (pendingApprovalId === null) throw new ConflictError('No pending approval found for this shift swap');

    let refusal: SwapRefusal | null = null;
    const decision = await withTransaction(this.pool, async (conn) => {
      // Of two approvals that move the same person, the second must wait for the
      // first and then see its result, or together they could exceed a weekly
      // limit. First, because the snapshot is taken by the first plain read.
      await conn.execute<RowDataPacket[]>(
        `SELECT id FROM shift_assignments WHERE user_id IN (?, ?) FOR UPDATE`,
        [existingForAuth.requesterUserId, existingForAuth.targetUserId]
      );
      const result = await this.decisions.decidePendingApproval(
        conn,
        pendingApprovalId,
        reviewerId,
        'approved',
        notes,
        async (db) => {
          const orgUnitId = await this.resolution.resolvePrimaryOrgUnitForUser(existingForAuth.requesterUserId, db);
          return { actorUserId: existingForAuth.requesterUserId, orgUnitId: orgUnitId ?? undefined };
        }
      );
      if (!result.isFinalStep) return result;

      const [rows] = await conn.execute<RowDataPacket[]>(
        `SELECT status FROM shift_swap_requests WHERE id = ? FOR UPDATE`,
        [id]
      );
      if (rows[0].status !== 'pending') {
        throw new ConflictError(`Cannot approve swap in status '${rows[0].status}'`);
      }
      const swap = existingForAuth;

      refusal = await this.checkSwapCompliance(swap, conn);
      if (refusal) {
        throw new ConflictError(`${refusal.party} would violate compliance: ${refusal.violations[0].code}`);
      }

      // Swap the user_id on both assignments.
      await conn.execute(
        `UPDATE shift_assignments SET user_id = ? WHERE id = ?`,
        [swap.targetUserId, swap.requesterAssignmentId]
      );
      await conn.execute(
        `UPDATE shift_assignments SET user_id = ? WHERE id = ?`,
        [swap.requesterUserId, swap.targetAssignmentId]
      );

      await conn.execute(
        `UPDATE shift_swap_requests
            SET status = 'approved', reviewer_id = ?, reviewed_at = CURRENT_TIMESTAMP, review_notes = ?
          WHERE id = ?`,
        [reviewerId, notes, id]
      );
      return result;
    }).catch(async (error) => {
      if (refusal) await recordComplianceViolations(this.pool, refusal.userId, refusal.violations);
      throw error;
    });
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to retrieve approved swap');
    if (!decision.isFinalStep) {
      return this.decisions.approveOwnStep(decision.autoApproveNext, refreshed, (note) =>
        this.approve(id, existingForAuth.requesterUserId, note)
      );
    }
    logger.info(`Shift swap approved: id=${id} reviewer=${reviewerId}`);
    await this.audit.write({
      actorId: reviewerId,
      action: 'shift_swap.approve',
      entityType: 'shift_swap_request',
      entityId: id,
      description: `Shift swap approved`,
      justification: notes ?? null,
      after: { status: 'approved', reviewerId },
    });

    for (const userId of [refreshed.requesterUserId, refreshed.targetUserId]) {
      this.notifications.notifyAsync({
        userId,
        type: 'shiftswap.approved',
        title: 'Shift swap approved',
        body: withNote(`${describeSwap(refreshed)}.`, notes),
      });
    }

    return refreshed;
  }

  async decline(
    id: number,
    reviewerId: number,
    notes: string | null = null
  ): Promise<ShiftSwapRequest> {
    const existing = await this.getById(id);
    if (!existing) throw new NotFoundError('Shift swap request not found');
    if (existing.status !== 'pending') {
      throw new ConflictError(`Cannot decline swap in status '${existing.status}'`);
    }
    const pendingApprovalId = await this.findPendingApprovalId(id);
    if (pendingApprovalId === null) throw new ConflictError('No pending approval found for this shift swap');
    await withTransaction(this.pool, async (conn) => {
      await this.decisions.decidePendingApproval(
        conn,
        pendingApprovalId,
        reviewerId,
        'rejected',
        notes,
        async () => ({ actorUserId: existing.requesterUserId })
      );
      const [result] = await conn.execute<ResultSetHeader>(
        `UPDATE shift_swap_requests
            SET status = 'declined', declined_by = 'manager', reviewer_id = ?, reviewed_at = CURRENT_TIMESTAMP, review_notes = ?
          WHERE id = ? AND status = 'pending'`,
        [reviewerId, notes, id]
      );
      if (result.affectedRows === 0) {
        throw new ConflictError('Cannot decline a swap that is no longer pending');
      }
    });
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to retrieve declined swap');
    await this.audit.write({
      actorId: reviewerId,
      action: 'shift_swap.decline',
      entityType: 'shift_swap_request',
      entityId: id,
      description: `Shift swap declined`,
      justification: notes ?? null,
      after: { status: 'declined', reviewerId },
    });

    this.notifications.notifyAsync({
      userId: refreshed.requesterUserId,
      type: 'shiftswap.declined',
      title: 'Shift swap declined',
      body: withNote(`${describeSwap(refreshed)}.`, notes),
    });

    return refreshed;
  }

  async cancel(id: number, requesterUserId: number): Promise<ShiftSwapRequest> {
    const cancelled = await this.decisions.cancelRequest(
      { shiftSwapRequestId: id },
      `UPDATE shift_swap_requests
          SET status = 'cancelled'
        WHERE id = ? AND requester_user_id = ? AND status IN ('pending_target', 'pending')`,
      [id, requesterUserId]
    );
    if (!cancelled) {
      const existing = await this.getById(id);
      if (!existing) throw new NotFoundError('Shift swap request not found');
      if (existing.requesterUserId !== requesterUserId) throw new ForbiddenError('Forbidden');
      throw new ConflictError(`Cannot cancel swap in status '${existing.status}'`);
    }
    const refreshed = await this.getById(id);
    if (!refreshed) throw new Error('Failed to retrieve cancelled swap');
    await this.audit.write({
      actorId: requesterUserId,
      action: 'shift_swap.cancel',
      entityType: 'shift_swap_request',
      entityId: id,
      description: `Shift swap request cancelled`,
      after: { status: 'cancelled' },
    });
    return refreshed;
  }
}
