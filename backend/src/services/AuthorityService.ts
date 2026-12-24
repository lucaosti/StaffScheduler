/**
 * Who has authority over one person, answered by asking the deciders themselves.
 *
 * THE QUESTION THIS ANSWERS. "Who is my manager, who can change my role, and who
 * decides my requests?" — three questions that were each answerable only by
 * reading code. The authority existed and was correctly enforced; it was simply
 * invisible, so the way to find out who would approve your time off was to file
 * it and see. That is a poor way to learn that nobody would.
 *
 * WHY THIS RESOLVES NOTHING ITSELF. Every name here comes from the component
 * that would actually make the decision: the manager chain from
 * `OrgUnitService`, the approvers from `ApproverResolutionService`, with the
 * context it builds for a real request. A panel that re-implemented any of that
 * would be a second, unreviewed copy of the authority model — and the failure mode is
 * the worst kind: a screen that confidently names the wrong approver. When the
 * rules change, this follows, because it is not a description of them.
 *
 * WHY IT REPORTS GAPS RATHER THAN HIDING THEM. A step whose approver resolves to
 * nobody is reported without an approver, with the scope that failed to resolve. That
 * is the single most useful thing this can surface: an org unit with no manager,
 * or a responsibility rule pointing at an empty unit, means requests of that type
 * silently have no one to decide them. Omitting the row would make a broken
 * configuration look like a complete one.
 *
 * WHY SOME STEPS NAME NOBODY YET. The owner of the policy decides an exception,
 * and the receiving unit a loan. Both are known only once the request exists.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import { ApprovalWorkflowService } from './ApprovalWorkflowService';
import { ApproverResolutionService, SubjectContext } from './ApproverResolutionService';
import { OrgUnitService } from './OrgUnitService';
import type { ManagerChainLink } from './OrgUnitService';

/** A person, named enough to be recognised without another request. */
export interface AuthorityPerson {
  id: number;
  firstName: string;
  lastName: string;
  email: string;
}

/** One decision step, and who would take it for this subject. */
export interface AuthorityApprovalStep {
  stepOrder: number;
  /** How the approver is chosen — `unit_manager`, `responsibility_rule`, … */
  approverScope: string;
  /** The permission a `responsibility_rule` step resolves through, if any. */
  permissionCode: string | null;
  /** Null when nobody can be named: see `dependsOnRequest`, or the step has no one who can decide it. */
  approver: AuthorityPerson | null;
  /** The approver follows from the request itself, so no one can be named in advance. */
  dependsOnRequest: boolean;
}

export interface AuthorityWorkflow {
  changeType: string;
  description: string | null;
  steps: AuthorityApprovalStep[];
}

export interface AuthorityProfile {
  subject: AuthorityPerson;
  /** Superiors, nearest first, from the subject's own unit upward. */
  managerChain: ManagerChainLink[];
  /** Who may grant or revoke this person's roles. */
  roleAdministrators: AuthorityPerson[];
  /** What would happen to each kind of request this person can file. */
  approvals: AuthorityWorkflow[];
}

/** The permission that gates granting and revoking roles — see routes/rbac. */
const ROLE_ADMIN_PERMISSION = 'role.manage';

const toPerson = (row: RowDataPacket): AuthorityPerson => ({
  id: row.id as number,
  firstName: row.first_name as string,
  lastName: row.last_name as string,
  email: row.email as string,
});

export class AuthorityService {
  private readonly units: OrgUnitService;
  private readonly workflows: ApprovalWorkflowService;
  private readonly resolution: ApproverResolutionService;

  constructor(private readonly pool: Pool) {
    this.units = new OrgUnitService(pool);
    this.workflows = new ApprovalWorkflowService(pool);
    this.resolution = new ApproverResolutionService(pool);
  }

  private async findPerson(id: number): Promise<AuthorityPerson | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT id, first_name, last_name, email FROM users WHERE id = ?',
      [id]
    );
    return rows.length === 0 ? null : toPerson(rows[0]);
  }

  /** Who can change this person's roles: whoever holds the permission that gates it. */
  private async roleAdministrators(userId: number): Promise<AuthorityPerson[]> {
    // Someone administering their own roles is not an answer to "who can change my role".
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT DISTINCT u.id, u.first_name, u.last_name, u.email
         FROM user_roles ur
         JOIN role_permissions rp ON rp.role_id = ur.role_id
         JOIN permissions p ON p.id = rp.permission_id
         JOIN users u ON u.id = ur.user_id AND u.is_active = TRUE
        WHERE p.code = ? AND u.id <> ?
          AND (ur.expires_at IS NULL OR ur.expires_at > NOW())
        ORDER BY u.last_name, u.first_name, u.id`,
      [ROLE_ADMIN_PERMISSION, userId]
    );
    return rows.map(toPerson);
  }

  /** What would happen to each kind of request this person can file. */
  private async approvalRoutes(ctx: SubjectContext): Promise<AuthorityWorkflow[]> {
    const out: AuthorityWorkflow[] = [];
    for (const workflow of await this.workflows.listWorkflows()) {
      const steps: AuthorityApprovalStep[] = [];
      for (const step of workflow.steps) {
        const dependsOnRequest =
          step.approverScope === 'policy_owner' ||
          (workflow.changeType === 'Loan.Request' && step.approverScope.startsWith('unit_'));
        const approverId = dependsOnRequest ? null : await this.resolution.resolveStepApprover(step, ctx);
        steps.push({
          stepOrder: step.stepOrder,
          approverScope: step.approverScope,
          permissionCode: step.approverPermissionCode ?? null,
          approver: approverId === null ? null : await this.findPerson(approverId),
          dependsOnRequest,
        });
      }
      out.push({
        changeType: workflow.changeType,
        description: workflow.description ?? null,
        steps: steps.sort((a, b) => a.stepOrder - b.stepOrder),
      });
    }
    return out;
  }

  async getAuthorityProfile(userId: number): Promise<AuthorityProfile | null> {
    const subject = await this.findPerson(userId);
    if (!subject) return null;

    const ctx = await this.resolution.subjectContext(userId);
    const [managerChain, roleAdministrators, approvals] = await Promise.all([
      this.units.getManagerChain(userId),
      this.roleAdministrators(userId),
      this.approvalRoutes(ctx),
    ]);

    return { subject, managerChain, roleAdministrators, approvals };
  }
}
