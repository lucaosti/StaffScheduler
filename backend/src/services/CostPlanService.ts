/**
 * Cost plans: the fixed labor-cost target an administrator sets for one
 * department over one period.
 *
 * WHY A PLAIN CRUD CLASS. The comparison with the actual cost is one aggregate
 * query in `DashboardService`. A cost plan is a
 * full admin-managed entity (create, update, list, delete, one row per
 * department per period, uniqueness enforced), which is more than one query, the same reasoning that gave `EmployeeFieldPolicyService` its
 * own class rather than living inline in its router.
 *
 * WHY UPSERT ON (departmentId, startDate, endDate). The table's unique key
 * makes a second row for the same department and period impossible; `set`
 * mirrors that at the service layer so "change the target" and "set the
 * target for the first time" are the same call, the same shape
 * `EmployeeFieldPolicyService.upsert` already uses for its own admin-set
 * configuration row.
 *
 * @author Luca Ostinelli
 */

import { Pool, RowDataPacket } from 'mysql2/promise';
import { NotFoundError, ConflictError } from '../errors';
import { DateUtils } from '../utils';
import { unitCondition } from './access/AccessPolicy';

export interface CostPlan {
  id: number;
  departmentId: number;
  startDate: string;
  endDate: string;
  targetAmount: number;
  setByUserId: number;
  createdAt: string;
  updatedAt: string;
}

export interface CostPlanInput {
  departmentId: number;
  startDate: string;
  endDate: string;
  targetAmount: number;
  setByUserId: number;
}

const mapRow = (row: RowDataPacket): CostPlan => ({
  id: row.id as number,
  departmentId: row.department_id as number,
  // DATE columns go through the shared reader, never `toISOString()`: mysql2
  // hands a DATE back at LOCAL midnight, so the UTC rendering is the previous
  // day on any server running east of UTC — a plan for August would have been
  // reported as starting on 31 July.
  startDate: DateUtils.toDateString(row.start_date as string | Date),
  endDate: DateUtils.toDateString(row.end_date as string | Date),
  targetAmount: Number(row.target_amount),
  setByUserId: row.set_by_user_id as number,
  createdAt: (row.created_at as Date).toISOString(),
  updatedAt: (row.updated_at as Date).toISOString(),
});

export class CostPlanService {
  constructor(private readonly pool: Pool) {}

  /** `orgUnitIds` is the caller's scope (AccessPolicy.scopeFilter); absent = unrestricted. */
  async list(departmentId?: number, orgUnitIds?: number[]): Promise<CostPlan[]> {
    const conditions: string[] = [];
    const params: number[] = [];
    if (departmentId !== undefined) {
      conditions.push('department_id = ?');
      params.push(departmentId);
    }
    const scope = unitCondition('org_unit_id', orgUnitIds);
    if (scope) {
      conditions.push(`department_id IN (SELECT id FROM departments WHERE ${scope.sql})`);
      params.push(...scope.params);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT * FROM cost_plans${where} ORDER BY start_date DESC, department_id ASC`,
      params
    );
    return rows.map(mapRow);
  }

  async getById(id: number): Promise<CostPlan> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT * FROM cost_plans WHERE id = ?',
      [id]
    );
    if (rows.length === 0) throw new NotFoundError('Cost plan not found');
    return mapRow(rows[0]);
  }

  async create(input: CostPlanInput): Promise<CostPlan> {
    if (input.endDate < input.startDate) {
      throw new ConflictError('endDate must not be before startDate');
    }
    try {
      const [result] = await this.pool.execute(
        `INSERT INTO cost_plans (department_id, start_date, end_date, target_amount, set_by_user_id)
         VALUES (?, ?, ?, ?, ?)`,
        [input.departmentId, input.startDate, input.endDate, input.targetAmount, input.setByUserId]
      );
      const insertId = (result as { insertId: number }).insertId;
      return this.getById(insertId);
    } catch (err) {
      if ((err as { code?: string }).code === 'ER_DUP_ENTRY') {
        throw new ConflictError(
          'A cost plan already exists for this department and period; update it instead'
        );
      }
      throw err;
    }
  }

  async update(id: number, targetAmount: number): Promise<CostPlan> {
    const [result] = await this.pool.execute(
      'UPDATE cost_plans SET target_amount = ? WHERE id = ?',
      [targetAmount, id]
    );
    if ((result as { affectedRows: number }).affectedRows === 0) {
      throw new NotFoundError('Cost plan not found');
    }
    return this.getById(id);
  }

  async remove(id: number): Promise<void> {
    const [result] = await this.pool.execute('DELETE FROM cost_plans WHERE id = ?', [id]);
    if ((result as { affectedRows: number }).affectedRows === 0) {
      throw new NotFoundError('Cost plan not found');
    }
  }
}
