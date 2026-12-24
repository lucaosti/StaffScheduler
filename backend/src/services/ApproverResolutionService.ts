/**
 * Approver Resolution Service
 *
 * Resolves WHO must approve a given step, for every `ApproverScope` the
 * schema defines (policy_owner, unit_manager, unit_manager_chain,
 * company_role, company_user, responsibility_rule, unit_structure). Split
 * out of the former `ApprovalEngineService` — this is the piece with no
 * knowledge of workflow storage or pending-approval rows, only "given this
 * step and this context, who is the approver".
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { ConflictError } from '../errors';
import { ApprovalChangeType, ApprovalWorkflow, ApprovalStep, ApproverScope } from '../types';
import { ResponsibilityRuleService } from './ResponsibilityRuleService';
import { ApprovalWorkflowService } from './ApprovalWorkflowService';

export interface ResolveContext {
  orgUnitId?: number;
  policyOwnerId?: number;
  /** The person who made the request: a step resolving to them is their own (`autoApproveForOwner`). */
  actorUserId: number;
  /** Subject context for responsibility_rule scope. */
  subjectDepartmentIds?: number[];
  subjectRoleIds?: number[];
}

const MAX_ORG_DEPTH = 20;

/**
 * The active managers of the org units matching `start` and of every unit above
 * them, with their `depth`. The one rule for who can be asked to decide, for a
 * new step and for an overdue one: a deactivated manager never could.
 */
export const activeManagersAbove = (start: string): string => `
  WITH RECURSIVE chain AS (
    SELECT id, manager_user_id, parent_id, 0 AS depth FROM org_units WHERE ${start}
    UNION ALL
    SELECT o.id, o.manager_user_id, o.parent_id, c.depth + 1
      FROM org_units o
      JOIN chain c ON o.id = c.parent_id
     WHERE c.depth < ${MAX_ORG_DEPTH}
  )
  SELECT chain.manager_user_id
    FROM chain
    JOIN users u ON u.id = chain.manager_user_id AND u.is_active = 1`;

export class ApproverResolutionService {
  private responsibilitySvc: ResponsibilityRuleService;
  private workflows: ApprovalWorkflowService;

  constructor(private pool: Pool) {
    this.responsibilitySvc = new ResponsibilityRuleService(pool);
    this.workflows = new ApprovalWorkflowService(pool);
  }

  /**
   * For a `responsibility_rule` step, returns all user IDs who hold
   * responsibility (not just the first). Useful for fan-out notifications.
   */
  async resolveAllApproversForStep(step: ApprovalStep, ctx: ResolveContext): Promise<number[]> {
    if (step.approverScope !== 'responsibility_rule') {
      const single = await this.resolveStepApprover(step, ctx);
      return single !== null ? [single] : [];
    }
    if (!step.approverPermissionCode) return [];
    return this.responsibilitySvc.resolveResponsibleUsers({
      permissionCode: step.approverPermissionCode,
      orgUnitId: ctx.orgUnitId ?? null,
      departmentIds: ctx.subjectDepartmentIds ?? [],
      roleIds: ctx.subjectRoleIds ?? [],
    });
  }

  /**
   * The workflow a request of this type is about to be attached to, and who
   * its first step resolves to — for a caller that records the approver on its
   * own row.
   */
  async resolveFirstStep(
    changeType: ApprovalChangeType,
    ctx: ResolveContext
  ): Promise<{ workflow: ApprovalWorkflow; approverUserId: number | null }> {
    const workflow = await this.workflows.getWorkflowByChangeType(changeType);
    if (!workflow || workflow.steps.length === 0) {
      throw new ConflictError(`No approval workflow configured for change type '${changeType}'`);
    }
    return { workflow, approverUserId: await this.resolveStepApprover(workflow.steps[0], ctx) };
  }

  /**
   * True when creating a pending_approval for this step/context would
   * attach an approver. Callers use it BEFORE inserting their entity row so
   * a request whose configured workflow cannot be satisfied (e.g. the
   * requester has no primary org unit for a unit-scoped step) is rejected
   * loudly at creation time instead of being inserted and then silently
   * stranded forever with no approval gate anyone could ever decide.
   */
  async canCreatePendingApprovalForStep(step: ApprovalStep, ctx: ResolveContext): Promise<boolean> {
    return (await this.resolveStepApprover(step, ctx)) !== null;
  }

  /** Primary org-unit membership for a user — used to resolve context for time-off/shift-swap decisions. */
  async resolvePrimaryOrgUnitForUser(userId: number, db: Pool | PoolConnection = this.pool): Promise<number | null> {
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT org_unit_id FROM user_org_units WHERE user_id = ? AND is_primary = 1 LIMIT 1`,
      [userId]
    );
    return rows.length === 0 ? null : ((rows[0] as any).org_unit_id as number);
  }

  private async findUnitManager(orgUnitId: number, db: Pool | PoolConnection): Promise<number | null> {
    const [rows] = await db.execute<RowDataPacket[]>(`${activeManagersAbove('id = ?')} WHERE chain.depth = 0`, [orgUnitId]);
    return rows.length === 0 ? null : (rows[0].manager_user_id as number);
  }

  private async findActiveUser(userId: number | null | undefined, db: Pool | PoolConnection): Promise<number | null> {
    if (!userId) return null;
    const [rows] = await db.execute<RowDataPacket[]>('SELECT id FROM users WHERE id = ? AND is_active = 1', [userId]);
    return rows.length === 0 ? null : (rows[0].id as number);
  }

  /**
   * Resolves the approver for one step given its scope. A `unit_structure`
   * step belongs to the whole unit but starts with its head, who alone can
   * hand it on, so a unit without a head resolves to nobody. A deactivated
   * account is never the answer: nobody could decide the step.
   */
  async resolveStepApprover(
    step: ApprovalStep,
    ctx: ResolveContext,
    db: Pool | PoolConnection = this.pool
  ): Promise<number | null> {
    switch (step.approverScope as ApproverScope) {
      case 'policy_owner':
        return this.findActiveUser(ctx.policyOwnerId, db);
      case 'unit_manager':
      case 'unit_structure':
        return ctx.orgUnitId ? this.findUnitManager(ctx.orgUnitId, db) : null;
      case 'unit_manager_chain':
        return ctx.orgUnitId ? this.findUnitManagerChain(ctx.orgUnitId, db) : null;
      case 'company_role':
        return step.approverRoleId ? this.findFirstActiveByRoleId(step.approverRoleId, db) : null;
      case 'company_user':
        return this.findActiveUser(step.approverUserId, db);
      case 'responsibility_rule': {
        if (!step.approverPermissionCode) return null;
        const ids = await this.responsibilitySvc.resolveResponsibleUsers({
          permissionCode: step.approverPermissionCode,
          orgUnitId: ctx.orgUnitId ?? null,
          departmentIds: ctx.subjectDepartmentIds ?? [],
          roleIds: ctx.subjectRoleIds ?? [],
        }, db);
        return ids.length > 0 ? ids[0] : null;
      }
      default:
        return null;
    }
  }

  private async findUnitManagerChain(orgUnitId: number, db: Pool | PoolConnection): Promise<number | null> {
    const [rows] = await db.execute<RowDataPacket[]>(
      `${activeManagersAbove('id = ?')} ORDER BY chain.depth LIMIT 1`,
      [orgUnitId]
    );
    return rows.length === 0 ? null : (rows[0].manager_user_id as number);
  }

  private async findFirstActiveByRoleId(roleId: number, db: Pool | PoolConnection): Promise<number | null> {
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT u.id
         FROM users u
         JOIN user_roles ur ON ur.user_id = u.id
        WHERE ur.role_id = ? AND u.is_active = 1
          AND (ur.expires_at IS NULL OR ur.expires_at > NOW())
        ORDER BY u.id ASC LIMIT 1`,
      [roleId]
    );
    return rows.length === 0 ? null : (rows[0].id as number);
  }
}
