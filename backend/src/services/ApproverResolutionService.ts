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

/** The person a request is routed for: who files it, and what the responsibility rules match them on. */
export interface SubjectContext {
  /** A step resolving to this person is their own (`autoApproveForOwner`). */
  actorUserId: number;
  orgUnitId: number | null;
  departmentIds: number[];
  roleIds: number[];
}

/** The subject comes from `subjectContext`; the rest is what only the request knows. */
export interface ResolveContext extends SubjectContext {
  /** The unit whose head decides, when it is not the unit of the subject: the one that receives a loan. */
  requestUnitId?: number;
  policyOwnerId?: number;
}

/** The unit a `unit_...` step belongs to. */
export const decidingUnit = (ctx: ResolveContext): number | null => ctx.requestUnitId ?? ctx.orgUnitId;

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

  /**
   * What routes the requests of this person. Every request and the authority page
   * build it here, so that the page names whoever is really asked.
   *
   * Exactly one membership is primary, and `OrgUnitService` enforces it. The
   * fallback is for older data with no primary, which would otherwise route to
   * nobody.
   */
  async subjectContext(userId: number, db: Pool | PoolConnection = this.pool): Promise<SubjectContext> {
    const [units] = await db.execute<RowDataPacket[]>(
      `SELECT org_unit_id FROM user_org_units WHERE user_id = ? ORDER BY is_primary DESC, org_unit_id ASC LIMIT 1`,
      [userId]
    );
    const [departments] = await db.execute<RowDataPacket[]>(
      `SELECT department_id FROM user_departments WHERE user_id = ?`,
      [userId]
    );
    const [roles] = await db.execute<RowDataPacket[]>(
      `SELECT role_id FROM user_roles WHERE user_id = ? AND (expires_at IS NULL OR expires_at > NOW())`,
      [userId]
    );
    return {
      actorUserId: userId,
      orgUnitId: units.length > 0 ? (units[0].org_unit_id as number) : null,
      departmentIds: departments.map((r) => r.department_id as number),
      roleIds: roles.map((r) => r.role_id as number),
    };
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
    const unitId = decidingUnit(ctx);
    switch (step.approverScope as ApproverScope) {
      case 'policy_owner':
        return this.findActiveUser(ctx.policyOwnerId, db);
      case 'unit_manager':
      case 'unit_structure':
        return unitId ? this.findUnitManager(unitId, db) : null;
      case 'unit_manager_chain':
        return unitId ? this.findUnitManagerChain(unitId, db) : null;
      case 'company_role':
        return step.approverRoleId ? this.findFirstActiveByRoleId(step.approverRoleId, db) : null;
      case 'company_user':
        return this.findActiveUser(step.approverUserId, db);
      case 'responsibility_rule': {
        if (!step.approverPermissionCode) return null;
        const ids = await this.responsibilitySvc.resolveResponsibleUsers({
          permissionCode: step.approverPermissionCode,
          orgUnitId: ctx.orgUnitId,
          departmentIds: ctx.departmentIds,
          roleIds: ctx.roleIds,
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
