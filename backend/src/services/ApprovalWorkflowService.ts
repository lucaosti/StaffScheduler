/**
 * Approval Workflow Service
 *
 * CRUD for `approval_workflows`/`approval_steps`: each change type
 * (Loan.Request, TimeOff.Request, etc.) maps to an ordered list of steps
 * that `ApproverResolutionService` and `ApprovalDecisionService` walk at
 * request time. Split out of the former `ApprovalEngineService` — this is
 * the one piece of that class that is pure configuration management, with
 * no resolution or decision logic of its own.
 *
 * A step is never deleted, because requests point to it: replaced steps move to
 * a workflow row without a change type, and a deleted workflow becomes one. An
 * open request finds its next step beside the one it is on, wherever that is.
 *
 * @author Luca Ostinelli
 */

import { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { commit, usingConnection } from '../utils/transaction';
import { personNameSql } from '../utils/sql';
import { ConflictError, NotFoundError } from '../errors';
import { ApprovalChangeType, ApprovalWorkflow, ApprovalStep, ApproverScope, CreateApprovalWorkflowRequest } from '../types';

export class ApprovalWorkflowService {
  constructor(private pool: Pool) {}

  async listWorkflows(): Promise<ApprovalWorkflow[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT
         w.id, w.change_type, w.description, w.created_at, w.updated_at,
         s.id AS step_id, s.workflow_id AS step_workflow_id, s.step_order,
         s.approver_scope, s.approver_role_id, s.approver_user_id, s.approver_permission_code,
         ${personNameSql('s.approver_user_id')} AS approver_name,
         s.auto_approve_for_owner, s.escalate_after_hours
       FROM approval_workflows w
       LEFT JOIN approval_steps s ON s.workflow_id = w.id
       WHERE w.change_type IS NOT NULL
       ORDER BY w.change_type ASC, s.step_order ASC`
    );
    const workflowMap = new Map<number, ApprovalWorkflow>();
    for (const row of rows as any[]) {
      if (!workflowMap.has(row.id)) {
        workflowMap.set(row.id, {
          id: row.id,
          changeType: row.change_type,
          description: row.description ?? null,
          steps: [],
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        });
      }
      if (row.step_id !== null) {
        workflowMap.get(row.id)!.steps.push({
          id: row.step_id,
          workflowId: row.step_workflow_id,
          stepOrder: row.step_order,
          approverScope: row.approver_scope as ApproverScope,
          approverRoleId: row.approver_role_id ?? null,
          approverUserId: row.approver_user_id ?? null,
          approverName: row.approver_name ?? null,
          approverPermissionCode: row.approver_permission_code ?? null,
          autoApproveForOwner: Boolean(row.auto_approve_for_owner),
          escalateAfterHours: row.escalate_after_hours ?? null,
        });
      }
    }
    return Array.from(workflowMap.values());
  }

  async getWorkflowByChangeType(changeType: ApprovalChangeType): Promise<ApprovalWorkflow | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, change_type, description, created_at, updated_at
         FROM approval_workflows WHERE change_type = ? LIMIT 1`,
      [changeType]
    );
    if (rows.length === 0) return null;
    return this.hydrateWorkflow(rows[0] as any);
  }

  /** The workflow a new request goes through. Without one, nobody could ever decide the request. */
  async requireWorkflow(changeType: ApprovalChangeType): Promise<ApprovalWorkflow> {
    const workflow = await this.getWorkflowByChangeType(changeType);
    if (!workflow || workflow.steps.length === 0) {
      throw new ConflictError(`No approval workflow configured for change type '${changeType}'`);
    }
    return workflow;
  }

  async getWorkflowById(id: number): Promise<ApprovalWorkflow | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, change_type, description, created_at, updated_at
         FROM approval_workflows WHERE id = ? LIMIT 1`,
      [id]
    );
    if (rows.length === 0) return null;
    return this.hydrateWorkflow(rows[0] as any);
  }

  async createWorkflow(input: CreateApprovalWorkflowRequest): Promise<ApprovalWorkflow> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        const [res] = await connection.execute<ResultSetHeader>(
          `INSERT INTO approval_workflows (change_type, description) VALUES (?, ?)`,
          [input.changeType, input.description ?? null]
        );
        const workflowId = res.insertId;
        await this.insertSteps(connection, workflowId, input.steps);
        await commit(connection);
        const workflow = await this.getWorkflowById(workflowId);
        if (!workflow) throw new Error('Failed to retrieve created workflow');
        return workflow;
      } catch (error) {
        await connection.rollback();
        // change_type is unique: a duplicate INSERT surfaces as ER_DUP_ENTRY.
        if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
          throw new ConflictError('Workflow for this change type already exists');
        }
        throw error;
      }
    });
  }

  async updateWorkflow(
    id: number,
    patch: { description?: string; steps?: CreateApprovalWorkflowRequest['steps'] }
  ): Promise<ApprovalWorkflow> {
    return usingConnection(this.pool, async (connection) => {
      try {
        await connection.beginTransaction();
        // Of two changes at once, the second waits: it replaces the steps of the first.
        const [current] = await connection.execute<RowDataPacket[]>(
          'SELECT id FROM approval_workflows WHERE id = ? AND change_type IS NOT NULL FOR UPDATE',
          [id]
        );
        if (current.length === 0) throw new NotFoundError('Workflow not found');
        if (patch.description !== undefined) {
          await connection.execute('UPDATE approval_workflows SET description = ? WHERE id = ?', [patch.description, id]);
        }
        if (patch.steps !== undefined) {
          const [replaced] = await connection.execute<ResultSetHeader>(
            'INSERT INTO approval_workflows (change_type) VALUES (NULL)'
          );
          await connection.execute('UPDATE approval_steps SET workflow_id = ? WHERE workflow_id = ?', [replaced.insertId, id]);
          await this.insertSteps(connection, id, patch.steps);
        }
        await commit(connection);
        const workflow = await this.getWorkflowById(id);
        if (!workflow) throw new NotFoundError('Workflow not found');
        return workflow;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    });
  }

  async deleteWorkflow(id: number): Promise<void> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      'UPDATE approval_workflows SET change_type = NULL WHERE id = ? AND change_type IS NOT NULL',
      [id]
    );
    if (result.affectedRows === 0) throw new NotFoundError('Workflow not found');
  }

  private async insertSteps(
    connection: PoolConnection,
    workflowId: number,
    steps: CreateApprovalWorkflowRequest['steps']
  ): Promise<void> {
    for (const s of steps) {
      await connection.execute(
        `INSERT INTO approval_steps
           (workflow_id, step_order, approver_scope, approver_role_id, approver_user_id,
            approver_permission_code, auto_approve_for_owner, escalate_after_hours)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          workflowId,
          s.stepOrder,
          s.approverScope,
          s.approverRoleId ?? null,
          s.approverUserId ?? null,
          s.approverPermissionCode ?? null,
          s.autoApproveForOwner ?? true,
          s.escalateAfterHours ?? null,
        ]
      );
    }
  }

  private async hydrateWorkflow(w: any): Promise<ApprovalWorkflow> {
    const [stepRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, workflow_id, step_order, approver_scope, approver_role_id,
              approver_user_id, ${personNameSql('approval_steps.approver_user_id')} AS approver_name,
              approver_permission_code, auto_approve_for_owner, escalate_after_hours
         FROM approval_steps WHERE workflow_id = ? ORDER BY step_order ASC`,
      [w.id]
    );
    const steps: ApprovalStep[] = (stepRows as any[]).map((s) => ({
      id: s.id,
      workflowId: s.workflow_id,
      stepOrder: s.step_order,
      approverScope: s.approver_scope as ApproverScope,
      approverRoleId: s.approver_role_id ?? null,
      approverUserId: s.approver_user_id ?? null,
      approverName: s.approver_name ?? null,
      approverPermissionCode: s.approver_permission_code ?? null,
      autoApproveForOwner: Boolean(s.auto_approve_for_owner),
      escalateAfterHours: s.escalate_after_hours ?? null,
    }));
    return {
      id: w.id,
      changeType: w.change_type,
      description: w.description ?? null,
      steps,
      createdAt: w.created_at,
      updatedAt: w.updated_at,
    };
  }
}
